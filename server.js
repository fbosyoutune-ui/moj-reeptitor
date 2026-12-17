
const express = require("express");
const path = require("path");

const app = express();

app.use(express.json({ limit: "50kb" }));
app.use(express.static(__dirname));

app.get("/api/status", (req, res) => {
  res.json({
    status: "online",
    ai: Boolean(process.env.GROQ_API_KEY)
  });
});

app.post("/api/chat", async (req, res) => {
  try {
    const message = String(req.body.message || "").trim();

    if (!message) {
      return res.status(400).json({
        error: "Напиши вопрос."
      });
    }

    if (message.length > 4000) {
      return res.status(400).json({
        error: "Сообщение слишком длинное."
      });
    }

    if (!process.env.GROQ_API_KEY) {
      return res.status(503).json({
        error: "Не настроен ключ Groq."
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

    // Не дублируем последнее сообщение пользователя.
    const messages = history.length
      ? history.slice(0, -1)
      : [];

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
              content: "Ты Мой репетитор — дружелюбный школьный ИИ-помощник для ученика 6 класса. Объясняй простыми словами на русском языке. Разбивай длинные ответы на абзацы. Используй Markdown для заголовков, списков и выделения важных слов. Не перегружай ответ."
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

      return res.status(response.status === 429 ? 429 : 502).json({
        error:
          response.status === 429
            ? "Превышен лимит запросов Groq. Попробуй позже."
            : data.error?.message || "Ошибка Groq API."
      });
    }

    const reply = data.choices?.[0]?.message?.content;

    if (!reply) {
      return res.status(502).json({
        error: "ИИ не вернул ответ."
      });
    }

    res.json({ reply });

  } catch (error) {
    console.error("Server error:", error);

    res.status(500).json({
      error: "Внутренняя ошибка сервера."
    });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("Мой репетитор запущен!");
});

