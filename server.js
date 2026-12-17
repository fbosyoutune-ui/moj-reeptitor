
const express = require("express");
const session = require("express-session");
const pgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const rateLimit = require("express-rate-limit");

const app = express();

app.set("trust proxy", 1);

if (!process.env.DATABASE_URL || !process.env.SESSION_SECRET) {
  throw new Error("Не настроены DATABASE_URL или SESSION_SECRET");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: false }
    : undefined
});

app.use(express.json({ limit: "50kb" }));

app.use(session({
  store: new pgSession({
    pool,
    createTableIfMissing: true
  }),
  name: "moj-repetitor.sid",
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: "auto",
    sameSite: "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

app.use(express.static(__dirname));

async function setupDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(30) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_usage (
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
      requests INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, usage_date)
    )
  `);
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false
});

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save(err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function requireAuth(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({
      error: "Сначала войди в аккаунт."
    });
  }
  next();
}

app.post("/api/register", loginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || "")
      .trim().toLowerCase();
    const password = String(req.body.password || "");

    if (!/^[a-z0-9_]{3,30}$/.test(username)) {
      return res.status(400).json({
        error: "Логин: 3–30 символов, латинские буквы, цифры и _."
      });
    }

    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({
        error: "Пароль должен содержать от 8 до 72 символов."
      });
    }

    const hash = await bcrypt.hash(password, 12);

    const result = await pool.query(
      `INSERT INTO users (username, password_hash)
       VALUES ($1, $2)
       RETURNING id, username`,
      [username, hash]
    );

    req.session.userId = result.rows[0].id;
    req.session.username = result.rows[0].username;

    await saveSession(req);

    res.json({
      success: true,
      username: result.rows[0].username
    });

  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        error: "Такой логин уже занят."
      });
    }

    console.error("Registration error:", error);
    res.status(500).json({ error: "Ошибка регистрации." });
  }
});

app.post("/api/login", loginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || "")
      .trim().toLowerCase();
    const password = String(req.body.password || "");

    const result = await pool.query(
      "SELECT id, username, password_hash FROM users WHERE username = $1",
      [username]
    );

    if (!result.rows.length ||
        !(await bcrypt.compare(password, result.rows[0].password_hash))) {
      return res.status(401).json({
        error: "Неверный логин или пароль."
      });
    }

    await new Promise((resolve, reject) => {
      req.session.regenerate(err => {
        if (err) reject(err);
        else resolve();
      });
    });

    req.session.userId = result.rows[0].id;
    req.session.username = result.rows[0].username;

    await saveSession(req);

    res.json({
      success: true,
      username: result.rows[0].username
    });

  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Ошибка входа." });
  }
});

app.get("/api/me", (req, res) => {
  if (!req.session.userId) {
    return res.json({ authenticated: false });
  }

  res.json({
    authenticated: true,
    username: req.session.username
  });
});

app.post("/api/logout", requireAuth, (req, res) => {
  req.session.destroy(err => {
    if (err) {
      return res.status(500).json({
        error: "Не удалось выйти."
      });
    }

    res.clearCookie("moj-repetitor.sid");
    res.json({ success: true });
  });
});

app.post("/api/chat", requireAuth, async (req, res) => {
  try {
    const message = String(req.body.message || "").trim();

    if (!message || message.length > 4000) {
      return res.status(400).json({
        error: "Сообщение пустое или слишком длинное."
      });
    }

    if (!process.env.GROQ_API_KEY) {
      return res.status(503).json({
        error: "Не настроен Groq API."
      });
    }

    const usage = await pool.query(`
      INSERT INTO daily_usage (user_id, usage_date, requests)
      VALUES ($1, CURRENT_DATE, 1)
      ON CONFLICT (user_id, usage_date)
      DO UPDATE SET requests = daily_usage.requests + 1
      WHERE daily_usage.requests < 20
      RETURNING requests
    `, [req.session.userId]);

    if (!usage.rows.length) {
      return res.status(429).json({
        error: "Ты использовал 20 сообщений за сегодня. Попробуй завтра."
      });
    }

    const history = Array.isArray(req.body.history)
      ? req.body.history
          .filter(item =>
            item &&
            ["user", "assistant"].includes(item.role) &&
            typeof item.content === "string"
          )
          .slice(-12)
          .map(item => ({
            role: item.role,
            content: item.content.slice(0, 4000)
          }))
      : [];

    const messages = history.length ? history.slice(0, -1) : [];

    messages.push({
      role: "user",
      content: message
    });

    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${process.env.GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "openai/gpt-oss-120b",
          messages: [
            {
              role: "system",
              content: "Ты Мой репетитор — дружелюбный школьный ИИ-помощник для ученика 6 класса. Объясняй простыми словами на русском языке. Используй Markdown для заголовков и списков."
            },
            ...messages
          ],
          max_tokens: 1200,
          temperature: 0.6
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Groq error:", data);
      return res.status(502).json({
        error: response.status === 429
          ? "Лимит Groq временно исчерпан."
          : "Ошибка Groq API."
      });
    }

    const reply = data.choices?.[0]?.message?.content;

    if (!reply) {
      return res.status(502).json({
        error: "ИИ не вернул ответ."
      });
    }

    res.json({
      reply,
      remainingToday: 20 - usage.rows[0].requests
    });

  } catch (error) {
    console.error("Chat error:", error);
    res.status(500).json({ error: "Ошибка сервера." });
  }
});

const PORT = process.env.PORT || 3000;

setupDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log("Мой репетитор запущен!");
    });
  })
  .catch(error => {
    console.error("Database startup error:", error);
    process.exit(1);
  });
