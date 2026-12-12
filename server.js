const express = require('express');
const path = require('path');
const { Pool } = require('pg');
const { setWebhook } = require('./bot');

const app = express();
const port = process.env.PORT || 8080;

// Подключаемся к базе (DATABASE_URL Railway уже создал)
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false } // Нужно для Railway
});

// Создаём таблицу для баланса, если её ещё нет
async function initDb() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            telegram_id BIGINT PRIMARY KEY,
            coins INTEGER DEFAULT 100
        );
    `);
    console.log('База данных готова');
}

// Чтобы принимать JSON и отдавать твой сайт
app.use(express.json());
app.use(express.static(__dirname)); // Отдаёт index.html

// --- API ---

// 1. Получить баланс игрока (проверяем, что запрос из Telegram)
app.post('/api/me', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    // В реальном проекте тут нужно проверять подпись initData,
    // но для старта мы просто достаём ID (потом улучшим).
    // Пока что для теста просто вернём 100 монет.
    // На следующем шаге я добавлю проверку, чтобы нельзя было подделать.
    res.json({ coins: 100, message: 'Проверка API работает' });
});

// 2. Создать счёт на оплату (пока заглушка, напишем позже)
app.post('/api/create-invoice', async (req, res) => {
    res.json({ message: 'Тут будет ссылка на оплату' });
});

// Запуск сервера
app.listen(port, '0.0.0.0', async () => {
    console.log(`Сервер запущен на порту ${port}`);
    await initDb();
    
    // Устанавливаем вебхук для бота, если есть публичный URL
    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN;
    if (railwayUrl) {
        await setWebhook(`https://${railwayUrl}`);
    }
});
