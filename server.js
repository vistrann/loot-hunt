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
  // ОБЫЧНЫЕ (всего 50%)
  { name: "Мишка", value: 1, chance: 15, icon: "🧸", rarity: "common" },
  { name: "Красное сердце", value: 1, chance: 15, icon: "❤️", rarity: "common" },
  { name: "Какашка", value: 1, chance: 10, icon: "💩", rarity: "common" },
  { name: "Пиво", value: 2, chance: 10, icon: "🍺", rarity: "common" },

  // РЕДКИЕ (всего 30%)
  { name: "Алмаз", value: 5, chance: 8, icon: "💎", rarity: "rare" },
  { name: "Розовое сердце", value: 5, chance: 8, icon: "💗", rarity: "rare" },
  { name: "Лотос", value: 5, chance: 7, icon: "🪷", rarity: "rare" },
  { name: "Ловец снов", value: 5, chance: 7, icon: "🪶", rarity: "rare" },

  // ЭПИЧЕСКИЕ (всего 15%)
  { name: "Шар гаданий", value: 15, chance: 3, icon: "🔮", rarity: "epic" },
  { name: "Роза", value: 15, chance: 2, icon: "🌹", rarity: "epic" },
  { name: "Звезда", value: 15, chance: 2, icon: "⭐", rarity: "epic" },
  { name: "Огонёк", value: 15, chance: 2, icon: "🔥", rarity: "epic" },
  { name: "Суши", value: 15, chance: 2, icon: "🍣", rarity: "epic" },
  { name: "Зелёное сердце", value: 15, chance: 2, icon: "💚", rarity: "epic" },
  { name: "Голубое сердце", value: 15, chance: 2, icon: "🩵", rarity: "epic" },

  // ЛЕГЕНДАРНЫЕ (всего 5%)
  { name: "Корона", value: 50, chance: 1.5, icon: "👑", rarity: "legendary" },
  { name: "Снежинка", value: 50, chance: 1.5, icon: "❄️", rarity: "legendary" },
  { name: "Синее сердце", value: 50, chance: 1, icon: "💙", rarity: "legendary" },
  { name: "Радуга", value: 50, chance: 0.5, icon: "🌈", rarity: "legendary" },
  { name: "Манго", value: 50, chance: 0.25, icon: "🥭", rarity: "legendary" },
  { name: "Диско шар", value: 50, chance: 0.25, icon: "🪩", rarity: "legendary" }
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

// Ежедневный кейс (рулетка)
app.post('/api/daily', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        let result = await client.query('SELECT coins, last_bonus FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) {
            await client.query('INSERT INTO users (telegram_id, coins) VALUES ($1, 100)', [userId]);
            result = await client.query('SELECT coins, last_bonus FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        }

        const lastBonus = result.rows[0].last_bonus;
        const now = new Date();
        if (lastBonus) {
            const diffHours = (now - new Date(lastBonus)) / (1000 * 60 * 60);
            if (diffHours < 24) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Кейс еще не готов', remainingHours: (24 - diffHours).toFixed(1) });
            }
        }

        // Награды ежедневного кейса (монеты + редкий гриб)
        const dailyRewards = [
            { name: "1 монета", value: 1, chance: 40, icon: "🪙", rarity: "common" },
            { name: "5 монет", value: 5, chance: 35, icon: "💰", rarity: "common" },
            { name: "10 монет", value: 10, chance: 20, icon: "💵", rarity: "rare" },
            { name: "Гриб", value: 50, chance: 5, icon: "🍄", rarity: "epic" } // Эпический приз
        ];

        const roll = Math.random() * 100;
        let total = 0, winner = dailyRewards[0];
        for (const r of dailyRewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        const newCoins = result.rows[0].coins + winner.value;
        await client.query('UPDATE users SET coins = $1, last_bonus = $2 WHERE telegram_id = $3', [newCoins, now, userId]);
        await client.query('COMMIT');
        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в /api/daily:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

// Открытие красного кейса
app.post('/api/open-red-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const COST = 15; // Стоимость красного кейса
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
            // РЕДКИЕ (всего 60%)
            { name: "Хлопушка", value: 5, chance: 15, icon: "🎉", rarity: "rare" },
            { name: "Алмаз", value: 5, chance: 10, icon: "💎", rarity: "rare" },
            { name: "Лотос", value: 5, chance: 10, icon: "🪷", rarity: "rare" },
            { name: "Розовое сердце", value: 5, chance: 10, icon: "💗", rarity: "rare" },
            { name: "Цыпа", value: 5, chance: 8, icon: "🐤", rarity: "rare" },
            { name: "Трехлистный клевер", value: 5, chance: 7, icon: "🍀", rarity: "rare" },

            // ЭПИЧЕСКИЕ (всего 30%)
            { name: "Шар гаданий", value: 15, chance: 6, icon: "🔮", rarity: "epic" },
            { name: "Огонёк", value: 15, chance: 5, icon: "🔥", rarity: "epic" },
            { name: "Фиолетовое сердце", value: 15, chance: 5, icon: "💜", rarity: "epic" },
            { name: "Перец", value: 15, chance: 5, icon: "🌶️", rarity: "epic" },
            { name: "Роза", value: 15, chance: 5, icon: "🌹", rarity: "epic" },
            { name: "Помидор", value: 15, chance: 4, icon: "🍅", rarity: "epic" },

            // ЛЕГЕНДАРНЫЕ (всего 8%)
            { name: "Снежинка", value: 50, chance: 3, icon: "❄️", rarity: "legendary" },
            { name: "Синее сердце", value: 50, chance: 2, icon: "💙", rarity: "legendary" },
            { name: "Огненное сердце", value: 50, chance: 1.5, icon: "❤️‍🔥", rarity: "legendary" },
            { name: "Персик", value: 50, chance: 0.5, icon: "🍑", rarity: "legendary" },
            { name: "Комета", value: 50, chance: 1, icon: "☄️", rarity: "legendary" },

            // МИФИЧЕСКИЕ (всего 2%)
            { name: "Четырёхлистный клевер", value: 100, chance: 1, icon: "🍀", rarity: "mythic" },
            { name: "Клубника", value: 100, chance: 1, icon: "🍓", rarity: "mythic" }
        ];

        const roll = Math.random() * 100;
        let total = 0, winner = rewards[0];
        for (const r of rewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        const newCoins = currentCoins - COST + winner.value;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');
        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-red-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

// Проверка времени последнего ежедневного кейса
app.post('/api/daily-status', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    try {
        const result = await pool.query('SELECT last_bonus FROM users WHERE telegram_id = $1', [userId]);
        const lastBonus = result.rows[0]?.last_bonus || null;
        res.json({ last_bonus: lastBonus });
    } catch (err) {
        console.error('Ошибка в /api/daily-status:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

// Мини-игра Апгрейд
app.post('/api/upgrade', async (req, res) => {
    const { initData, bet, chance } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    if (!bet || bet < 1 || !chance || chance < 1 || chance > 95) {
        return res.status(400).json({ error: 'Неверные параметры' });
    }

    // Множитель по формуле: (100 / chance) * 0.95 (маржа 5%)
    const multiplier = Math.floor((100 / chance) * 0.95 * 100) / 100;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        const currentCoins = result.rows[0].coins;
        if (currentCoins < bet) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        // Определяем выигрыш
        const roll = Math.random() * 100;
        const win = roll < chance;
       const newCoins = win 
    ? currentCoins - bet + Math.round(bet * multiplier) 
    : currentCoins - bet;

        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [Math.round(newCoins), userId]);
        await client.query('COMMIT');

        // Генерируем угол стрелки на сервере, чтобы он точно совпадал с результатом
let angle;
if (win) {
    // Выигрыш: угол внутри зелёной зоны (0..chance% от 360°)
    angle = Math.random() * (chance / 100) * 360;
} else {
    // Проигрыш: угол в серой зоне (chance%..100%)
    angle = (chance / 100) * 360 + Math.random() * ((100 - chance) / 100) * 360;
}

res.json({ win, roll, multiplier, newBalance: Math.round(newCoins), angle });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в /api/upgrade:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.listen(port, '0.0.0.0', async () => {
    console.log(`Сервер запущен на порту ${port}`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            telegram_id BIGINT PRIMARY KEY,
            coins INTEGER DEFAULT 100,
            last_bonus TIMESTAMP
        );
    `);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_bonus TIMESTAMP;`);
    console.log('База данных готова');

    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN;
    if (railwayUrl) {
        await setWebhook(`https://${railwayUrl}`);
    }
});
