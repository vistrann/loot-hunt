const express = require('express');
const { pool, setWebhook, createInvoiceLink, bot } = require('./bot');

const app = express();
const port = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static(__dirname));

// Вспомогательная функция для получения ID
function getUserIdFromInitData(initData) {
    try {
        const urlParams = new URLSearchParams(initData);
        const userJson = urlParams.get('user');
        if (!userJson) return null;
        return JSON.parse(userJson).id;
    } catch (e) {
        console.error('Ошибка парсинга initData:', e);
        return null;
    }
}

// Получить баланс
app.post('/api/me', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные Telegram' });

    try {
        let result = await pool.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        if (result.rows.length === 0) {
            await pool.query('INSERT INTO users (telegram_id, coins) VALUES ($1, 100)', [userId]);
            return res.json({ coins: 100 });
        }
        res.json({ coins: result.rows[0].coins });
    } catch (err) {
        console.error('Ошибка в /api/me:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

// Создать счет на оплату
app.post('/api/create-invoice', async (req, res) => {
    const { initData, coinsAmount } = req.body;
    
    console.log("!!! Пришел запрос на создание счета. Сумма:", coinsAmount); // ВОТ НАШ ЛОГ

    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные Telegram' });

    try {
        const invoiceLink = await createInvoiceLink(userId, coinsAmount);
        res.json({ invoiceLink });
    } catch (err) {
        console.error('Ошибка в /api/create-invoice:', err);
        res.status(500).json({ error: 'Не удалось создать счет' });
    }
});

// Вебхук бота
app.post('/bot-webhook', (req, res) => {
    bot.processUpdate(req.body);
    res.sendStatus(200);
});

// Открытие кейса
app.post('/api/open-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные Telegram' });

    const COST = 5;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        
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
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');

        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally {
        client.release();
    }
});

// ========== АДМИН-API ==========

// Список всех пользователей (только для админа)
app.post('/api/admin/users', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    // ⚠️ ЗАМЕНИТЕ НА ВАШ ID
    const ADMIN_ID = 1622322912;
    if (userId !== ADMIN_ID) return res.status(403).json({ error: 'Доступ запрещён' });

    try {
        const result = await pool.query('SELECT telegram_id, coins FROM users ORDER BY coins DESC');
        res.json({ users: result.rows });
    } catch (err) {
        console.error('Ошибка в /api/admin/users:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

// Выдать/списать монеты
app.post('/api/admin/give', async (req, res) => {
    const { initData, targetId, amount } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const ADMIN_ID = 1622322912; // ⚠️ ЗАМЕНИТЕ НА ВАШ ID
    if (userId !== ADMIN_ID) return res.status(403).json({ error: 'Доступ запрещён' });

    if (!targetId || isNaN(amount)) {
        return res.status(400).json({ error: 'Неверные данные' });
    }

    try {
        await pool.query(
            `INSERT INTO users (telegram_id, coins) VALUES ($1, $2)
             ON CONFLICT (telegram_id) 
             DO UPDATE SET coins = users.coins + $2`,
            [targetId, amount]
        );
        res.json({ success: true });
    } catch (err) {
        console.error('Ошибка в /api/admin/give:', err);
        res.status(500).json({ error: 'Ошибка БД' });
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
