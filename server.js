const express = require('express');
const { pool, setWebhook, createInvoiceLink, bot } = require('./bot');

const app = express();
const port = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static(__dirname)); // Отдает index.html

// API: Получить баланс игрока
app.post('/api/me', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const urlParams = new URLSearchParams(initData);
    const userJson = urlParams.get('user');
    
    if (!userJson) return res.status(401).json({ error: 'Нет юзера' });
    const user = JSON.parse(userJson);

    try {
        let result = await pool.query('SELECT coins FROM users WHERE telegram_id = $1', [user.id]);
        
        if (result.rows.length === 0) {
            await pool.query('INSERT INTO users (telegram_id, coins) VALUES ($1, 100)', [user.id]);
            return res.json({ coins: 100 });
        }
        
        res.json({ coins: result.rows[0].coins });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

// API: Создать счет на оплату
app.post('/api/create-invoice', async (req, res) => {
    const { initData, coinsAmount } = req.body;
    console.log("Пришел запрос на создание счета.
                Сумма:", coinsAmount);
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const urlParams = new URLSearchParams(initData);
    const userJson = urlParams.get('user');
    if (!userJson) return res.status(401).json({ error: 'Нет юзера' });
    const user = JSON.parse(userJson);

    try {
        const invoiceLink = await createInvoiceLink(user.id, coinsAmount);
        res.json({ invoiceLink });
    } catch (err) {
        res.status(500).json({ error: 'Не удалось создать счет' });
    }
});

// Вебхук для бота
app.post('/bot-webhook', (req, res) => {
    bot.processUpdate(req.body);
    res.sendStatus(200);
});

// Обработка открытия кейса на сервере
app.post('/api/open-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const urlParams = new URLSearchParams(initData);
    const userJson = urlParams.get('user');
    if (!userJson) return res.status(401).json({ error: 'Нет юзера' });
    const user = JSON.parse(userJson);

    const COST = 10;
    const client = await pool.connect(); // Вот здесь объявляется client
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [user.id]);
        
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        
        const currentCoins = result.rows[0].coins;
        if (currentCoins < COST) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const rewards = [
            { name: "Обычная", value: 2, chance: 50, icon: "🪙", rarity: "common" },
            { name: "Редкая", value: 10, chance: 30, icon: "💎", rarity: "rare" },
            { name: "Эпическая", value: 25, chance: 15, icon: "🔮", rarity: "epic" },
            { name: "Легендарная", value: 100, chance: 5, icon: "👑", rarity: "legendary" }
        ];
        const roll = Math.random() * 100;
        let total = 0;
        let winner = rewards[0];
        for (const reward of rewards) {
            total += reward.chance;
            if (roll < total) { winner = reward; break; }
        }

        const newCoins = currentCoins - COST + winner.value;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, user.id]);
        await client.query('COMMIT'); // Вот здесь используется client

        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally {
        client.release();
    }
});

app.listen(port, '0.0.0.0', async () => {
    console.log(`Сервер запущен на порту ${port}`);
    await pool.query(`CREATE TABLE IF NOT EXISTS users (telegram_id BIGINT PRIMARY KEY, coins INTEGER DEFAULT 100);`);
    console.log('База данных готова');
    
    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN;
    if (railwayUrl) {
        await setWebhook(`https://${railwayUrl}`);
    }
});
