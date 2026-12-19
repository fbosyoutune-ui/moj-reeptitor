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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chats (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title VARCHAR(100) NOT NULL DEFAULT 'Новый чат',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id BIGSERIAL PRIMARY KEY,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role VARCHAR(20) NOT NULL
        CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_messages_chat_id_id_idx
    ON chat_messages(chat_id, id)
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

async function ownedChat(chatId, userId) {
  const result = await pool.query(
    "SELECT id, title FROM chats WHERE id = $1 AND user_id = $2",
    [chatId, userId]
  );

  return result.rows[0] || null;
}

/* РЕГИСТРАЦИЯ */

app.post("/api/register", loginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || "")
      .trim()
      .toLowerCase();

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

    res.status(500).json({
      error: "Ошибка регистрации."
    });
  }
});

/* ВХОД */

app.post("/api/login", loginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || "")
      .trim()
      .toLowerCase();

    const password = String(req.body.password || "");

    const result = await pool.query(
      `SELECT id, username, password_hash
       FROM users
       WHERE username = $1`,
      [username]
    );

    if (
      !result.rows.length ||
      !(await bcrypt.compare(
        password,
        result.rows[0].password_hash
      ))
    ) {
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

    res.status(500).json({
      error: "Ошибка входа."
    });
  }
});

/* ПРОВЕРКА АККАУНТА */

app.get("/api/me", (req, res) => {
  if (!req.session.userId) {
    return res.json({ authenticated: false });
  }

  res.json({
    authenticated: true,
    username: req.session.username
  });
});

/* ВЫХОД */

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

/* ИСТОРИЯ ЧАТОВ */

app.get("/api/chats", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
        c.id,
        c.title,
        c.created_at,
        c.updated_at,
        (
          SELECT content
          FROM chat_messages
          WHERE chat_id = c.id
          ORDER BY id DESC
          LIMIT 1
        ) AS last_message
       FROM chats c
       WHERE c.user_id = $1
       ORDER BY c.updated_at DESC, c.id DESC`,
      [req.session.userId]
    );

    res.json({
      chats: result.rows
    });

  } catch (error) {
    console.error("List chats error:", error);

    res.status(500).json({
      error: "Не удалось загрузить историю."
    });
  }
});

/* СОЗДАНИЕ ЧАТА */

app.post("/api/chats", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `INSERT INTO chats (user_id, title)
       VALUES ($1, 'Новый чат')
       RETURNING id, title, created_at, updated_at`,
      [req.session.userId]
    );

    res.json({
      chat: result.rows[0]
    });

  } catch (error) {
    console.error("Create chat error:", error);

    res.status(500).json({
      error: "Не удалось создать чат."
    });
  }
});

/* ЗАГРУЗКА СООБЩЕНИЙ */

app.get("/api/chats/:id/messages", requireAuth, async (req, res) => {
  try {
    const chatId = Number(req.params.id);

    if (!Number.isSafeInteger(chatId) || chatId <= 0) {
      return res.status(400).json({
        error: "Неверный номер чата."
      });
    }

    const chat = await ownedChat(
      chatId,
      req.session.userId
    );

    if (!chat) {
      return res.status(404).json({
        error: "Чат не найден."
      });
    }

    const result = await pool.query(
      `SELECT role, content, created_at
       FROM chat_messages
       WHERE chat_id = $1
       ORDER BY id ASC`,
      [chatId]
    );

    res.json({
      chat,
      messages: result.rows
    });

  } catch (error) {
    console.error("Load messages error:", error);

    res.status(500).json({
      error: "Не удалось загрузить сообщения."
    });
  }
});

/* ПЕРЕИМЕНОВАНИЕ */

app.patch("/api/chats/:id", requireAuth, async (req, res) => {
  try {
    const chatId = Number(req.params.id);

    const title = String(req.body.title || "")
      .trim()
      .slice(0, 100);

    if (
      !Number.isSafeInteger(chatId) ||
      chatId <= 0 ||
      !title
    ) {
      return res.status(400).json({
        error: "Укажи название чата."
      });
    }

    const result = await pool.query(
      `UPDATE chats
       SET title = $1, updated_at = NOW()
       WHERE id = $2 AND user_id = $3
       RETURNING id, title`,
      [title, chatId, req.session.userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        error: "Чат не найден."
      });
    }

    res.json({
      chat: result.rows[0]
    });

  } catch (error) {
    console.error("Rename chat error:", error);

    res.status(500).json({
      error: "Не удалось переименовать чат."
    });
  }
});

/* УДАЛЕНИЕ ЧАТА */

app.delete("/api/chats/:id", requireAuth, async (req, res) => {
  try {
    const chatId = Number(req.params.id);

    if (!Number.isSafeInteger(chatId) || chatId <= 0) {
      return res.status(400).json({
        error: "Неверный номер чата."
      });
    }

    const result = await pool.query(
      `DELETE FROM chats
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
      [chatId, req.session.userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        error: "Чат не найден."
      });
    }

    res.json({ success: true });

  } catch (error) {
    console.error("Delete chat error:", error);

    res.status(500).json({
      error: "Не удалось удалить чат."
    });
  }
});

/* ОТПРАВКА СООБЩЕНИЯ И ИИ */

app.post("/api/chat", requireAuth, async (req, res) => {
  try {
    const message = String(req.body.message || "").trim();
    const chatId = Number(req.body.chatId);

    if (!message || message.length > 4000) {
      return res.status(400).json({
        error: "Сообщение пустое или слишком длинное."
      });
    }

    if (!Number.isSafeInteger(chatId) || chatId <= 0) {
      return res.status(400).json({
        error: "Сначала создай чат."
      });
    }

    if (!process.env.GROQ_API_KEY) {
      return res.status(503).json({
        error: "Не настроен Groq API."
      });
    }

    const chat = await ownedChat(
      chatId,
      req.session.userId
    );

    if (!chat) {
      return res.status(404).json({
        error: "Чат не найден."
      });
    }

    /* Лимит сообщений */

    const usage = await pool.query(`
      INSERT INTO daily_usage (user_id, usage_date, requests)
      VALUES ($1, CURRENT_DATE, 1)
      ON CONFLICT (user_id, usage_date)
      DO UPDATE SET
        requests = daily_usage.requests + 1
      WHERE daily_usage.requests < 20
      RETURNING requests
    `, [req.session.userId]);

    if (!usage.rows.length) {
      return res.status(429).json({
        error: "Ты использовал 20 сообщений за сегодня. Попробуй завтра."
      });
    }

    /* Сохраняем сообщение пользователя */

    await pool.query(
      `INSERT INTO chat_messages
       (chat_id, role, content)
       VALUES ($1, 'user', $2)`,
      [chatId, message]
    );

    /* Получаем историю */

    const historyResult = await pool.query(
      `SELECT role, content
       FROM chat_messages
       WHERE chat_id = $1
       ORDER BY id DESC
       LIMIT 12`,
      [chatId]
    );

    const messages = historyResult.rows
      .reverse()
      .map(row => ({
        role: row.role,
        content: row.content.slice(0, 4000)
      }));

    /* Запрос к Groq */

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
              content: `Ты — «Мой репетитор», дружелюбный школьный ИИ-помощник для ученика 6 класса.

ОБЩИЕ ПРАВИЛА:
- Отвечай на русском языке.
- Объясняй простыми словами, подходящими ученику 6 класса.
- Будь терпеливым и последовательным.
- Используй Markdown для заголовков, списков, выделения важного.
- Если ученик не понял, объясни иначе и приведи простой пример.
- Не выдумывай условия задач и не выдавай сомнительные сведения за факты.

ОБЯЗАТЕЛЬНЫЕ ПРАВИЛА МАТЕМАТИЧЕСКИХ ФОРМУЛ:
- Любую математическую формулу оформляй в LaTeX.
- Формулу отдельной строкой заключай строго в \\[ и \\].
- Формулу внутри предложения заключай строго в \\( и \\).
- Не используй квадратные скобки [ ] или круглые скобки ( ) как замену математическим разделителям.
- Дроби записывай командой \\frac{числитель}{знаменатель}.
- Степени записывай через ^, например x^{2}.
- Индексы записывай через _, например a_{1}.
- Корни записывай через \\sqrt{...}.
- Умножение записывай через \\cdot.
- Не оборачивай LaTeX-команды в обратные кавычки.
- Не показывай LaTeX-код как обычный текст.
- В формулах не используй Markdown-таблицы.
- После формулы можешь дать пояснение обычным текстом.

ПРАВИЛЬНЫЕ ПРИМЕРЫ:

Формула отдельной строкой:
\\[
\\log_a(bc)=\\log_a b+\\log_a c
\\]

Дробь:
\\[
\\frac{3}{4}+\\frac{1}{4}=1
\\]

Формула внутри предложения: \\(x^2+5=9\\).

Пример с логарифмом:
\\[
\\log_2(4\\cdot 8)=\\log_2 4+\\log_2 8=2+3=5
\\]

Всегда соблюдай эти правила во всех ответах, где встречаются математические выражения, включая примеры и решения задач.`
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

    /* Сохраняем ответ ИИ */

    await pool.query(
      `INSERT INTO chat_messages
       (chat_id, role, content)
       VALUES ($1, 'assistant', $2)`,
      [chatId, reply]
    );

    /* Обновляем название чата */

    await pool.query(
      `UPDATE chats
       SET
         updated_at = NOW(),
         title = CASE
           WHEN title = 'Новый чат'
           THEN LEFT($1, 60)
           ELSE title
         END
       WHERE id = $2 AND user_id = $3`,
      [message, chatId, req.session.userId]
    );

    res.json({
      reply,
      remainingToday: 20 - usage.rows[0].requests
    });

  } catch (error) {
    console.error("Chat error:", error);

    res.status(500).json({
      error: "Ошибка сервера."
    });
  }
});

/* ЗАПУСК СЕРВЕРА */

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