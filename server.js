const express = require('express');
const { pool, setWebhook, createInvoiceLink, bot } = require('./bot');

const app = express();
const port = process.env.PORT || 8080;

async function broadcast(text) {
    try {
        const res = await pool.query('SELECT telegram_id FROM users');
        for (const r of res.rows) {
            try { await bot.sendMessage(r.telegram_id, text, { parse_mode: 'HTML' }); } catch (e) {}
        }
    } catch (e) {}
}

app.use(express.json());
app.use(express.static(__dirname));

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

app.post('/api/me', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные Telegram' });

    try {
        let result = await pool.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        if (result.rows.length === 0) {
            await pool.query('INSERT INTO users (telegram_id, coins, last_seen) VALUES ($1, 0, NOW())', [userId]);
            return res.json({ coins: 0 });
        }
        await pool.query('UPDATE users SET last_seen = NOW() WHERE telegram_id = $1', [userId]);
        res.json({ coins: result.rows[0].coins });
    } catch (err) {
        console.error('Ошибка в /api/me:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/create-invoice', async (req, res) => {
    const { initData, coinsAmount } = req.body;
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

app.post('/bot-webhook', (req, res) => {
    bot.processUpdate(req.body);
    res.sendStatus(200);
});

app.post('/api/open-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные Telegram' });

    const COST = 5;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < COST) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const rewards = [
            { name: "Мишка", value: 1, chance: 15, icon: "🧸", rarity: "common" },
            { name: "Красное сердце", value: 1, chance: 15, icon: "❤️", rarity: "common" },
            { name: "Какашка", value: 1, chance: 10, icon: "💩", rarity: "common" },
            { name: "Пиво", value: 2, chance: 10, icon: "🍺", rarity: "common" },
            { name: "Алмаз", value: 5, chance: 8, icon: "💎", rarity: "rare" },
            { name: "Розовое сердце", value: 5, chance: 8, icon: "💗", rarity: "rare" },
            { name: "Лотос", value: 5, chance: 7, icon: "🪷", rarity: "rare" },
            { name: "Ловец снов", value: 5, chance: 7, icon: "🪶", rarity: "rare" },
            { name: "Шар гаданий", value: 15, chance: 3, icon: "🔮", rarity: "epic" },
            { name: "Роза", value: 15, chance: 2, icon: "🌹", rarity: "epic" },
            { name: "Звезда", value: 15, chance: 2, icon: "⭐", rarity: "epic" },
            { name: "Огонёк", value: 15, chance: 2, icon: "🔥", rarity: "epic" },
            { name: "Суши", value: 15, chance: 2, icon: "🍣", rarity: "epic" },
            { name: "Зелёное сердце", value: 15, chance: 2, icon: "💚", rarity: "epic" },
            { name: "Голубое сердце", value: 15, chance: 2, icon: "🩵", rarity: "epic" },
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

        if (winner.chance <= 1) {
    const u = await client.query('SELECT username FROM users WHERE telegram_id = $1', [userId]);
    const name = u.rows[0]?.username || 'Игрок';
    broadcast(`🎁 <b>${name}</b> выбивает <b>${winner.name}</b> с шансом ${winner.chance}% в синем кейсе`);
        }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - COST + rewardValue;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');

        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/open-red-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const COST = 15;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < COST) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const rewards = [
            { name: "Хлопушка", value: 5, chance: 15, icon: "🎉", rarity: "rare" },
            { name: "Алмаз", value: 5, chance: 10, icon: "💎", rarity: "rare" },
            { name: "Лотос", value: 5, chance: 10, icon: "🪷", rarity: "rare" },
            { name: "Розовое сердце", value: 5, chance: 10, icon: "💗", rarity: "rare" },
            { name: "Цыпа", value: 5, chance: 8, icon: "🐤", rarity: "rare" },
            { name: "Трехлистный клевер", value: 5, chance: 7, icon: "🍀", rarity: "rare" },
            { name: "Шар гаданий", value: 15, chance: 6, icon: "🔮", rarity: "epic" },
            { name: "Огонёк", value: 15, chance: 5, icon: "🔥", rarity: "epic" },
            { name: "Фиолетовое сердце", value: 15, chance: 5, icon: "💜", rarity: "epic" },
            { name: "Перец", value: 15, chance: 5, icon: "🌶️", rarity: "epic" },
            { name: "Роза", value: 15, chance: 5, icon: "🌹", rarity: "epic" },
            { name: "Помидор", value: 15, chance: 4, icon: "🍅", rarity: "epic" },
            { name: "Снежинка", value: 50, chance: 3, icon: "❄️", rarity: "legendary" },
            { name: "Синее сердце", value: 50, chance: 2, icon: "💙", rarity: "legendary" },
            { name: "Огненное сердце", value: 50, chance: 1.5, icon: "❤️‍🔥", rarity: "legendary" },
            { name: "Персик", value: 50, chance: 0.5, icon: "🍑", rarity: "legendary" },
            { name: "Комета", value: 50, chance: 1, icon: "☄️", rarity: "legendary" },
            { name: "Четырёхлистный клевер", value: 100, chance: 1, icon: "🍀", rarity: "mythic" },
            { name: "Клубника", value: 100, chance: 1, icon: "🍓", rarity: "mythic" }
        ];

        const roll = Math.random() * 100;
        let total = 0;
        let winner = rewards[0];
        for (const r of rewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        if (winner.chance <= 1) {
    const u = await client.query('SELECT username FROM users WHERE telegram_id = $1', [userId]);
    const name = u.rows[0]?.username || 'Игрок';
    broadcast(`🎁 <b>${name}</b> выбивает <b>${winner.name}</b> с шансом ${winner.chance}% в красном кейсе`);
        }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - COST + rewardValue;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');
        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-red-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/open-green-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const COST = 10;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < COST) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const rewards = [
            { name: "Подсолнух", value: 1, chance: 20, icon: "🌻", rarity: "common" },
            { name: "Лист", value: 1, chance: 20, icon: "🍃", rarity: "common" },
            { name: "Лотос", value: 5, chance: 10, icon: "🪷", rarity: "rare" },
            { name: "Лайм", value: 5, chance: 10, icon: "🍋‍🟩", rarity: "rare" },
            { name: "Яблоко", value: 5, chance: 10, icon: "🍎", rarity: "rare" },
            { name: "Зелёное сердце", value: 15, chance: 4, icon: "💚", rarity: "epic" },
            { name: "Роза", value: 15, chance: 4, icon: "🌹", rarity: "epic" },
            { name: "Гриб", value: 15, chance: 4, icon: "🍄", rarity: "epic" },
            { name: "Кактус", value: 15, chance: 3, icon: "🌵", rarity: "epic" },
            { name: "Перец", value: 15, chance: 3, icon: "🌶️", rarity: "epic" },
            { name: "Манго", value: 50, chance: 1, icon: "🥭", rarity: "legendary" },
            { name: "Персик", value: 50, chance: 0.5, icon: "🍑", rarity: "legendary" },
            { name: "Помидор", value: 50, chance: 0.5, icon: "🍅", rarity: "legendary" },
            { name: "Лягушка", value: 100, chance: 0.25, icon: "🐸", rarity: "mythic" },
            { name: "Ананас", value: 100, chance: 0.25, icon: "🍍", rarity: "mythic" }
        ];

        const roll = Math.random() * 100;
        let total = 0;
        let winner = rewards[0];
        for (const r of rewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        if (winner.chance <= 1) {
    const u = await client.query('SELECT username FROM users WHERE telegram_id = $1', [userId]);
    const name = u.rows[0]?.username || 'Игрок';
    broadcast(`🎁 <b>${name}</b> выбивает <b>${winner.name}</b> с шансом ${winner.chance}% в зелёном кейсе`);
        }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - COST + rewardValue;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');

        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-green-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/open-risk-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const COST = 10;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < COST) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const rewards = [
            { name: "Какашка", value: 0, chance: 99, icon: "💩", rarity: "common" },
            { name: "Сияющая звезда", value: 500, chance: 1, icon: "🌟", rarity: "mythic" }
        ];

        const roll = Math.random() * 100;
        let total = 0;
        let winner = rewards[0];
        for (const r of rewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - COST + rewardValue;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');

        if (winner.value >= 100) {
    const u = await client.query('SELECT username FROM users WHERE telegram_id = $1', [userId]);
    const name = u.rows[0]?.username || userId;
    broadcast(`🌟 <b>${name}</b> выбивает <b>${winner.name}</b> с шансом ${winner.chance}% в кейсе риска`);
}

        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-risk-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

// Элементальный кейс
app.post('/api/open-elemental-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const COST = 12;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < COST) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const rewards = [
            { name: "Воздух", value: 1, chance: 40, icon: "💨", rarity: "common" },
            { name: "Вода", value: 5, chance: 25, icon: "💧", rarity: "rare" },
            { name: "Трёхлистный клевер", value: 5, chance: 15, icon: "🍀", rarity: "rare" },
            { name: "Огонёк", value: 15, chance: 8, icon: "🔥", rarity: "epic" },
            { name: "Звезда", value: 15, chance: 5, icon: "⭐", rarity: "epic" },
            { name: "Радуга", value: 50, chance: 3, icon: "🌈", rarity: "legendary" },
            { name: "Снежинка", value: 50, chance: 2, icon: "❄️", rarity: "legendary" },
            { name: "Четырёхлистный клевер", value: 100, chance: 1, icon: "🍀", rarity: "mythic" }
        ];

        const roll = Math.random() * 100;
        let total = 0;
        let winner = rewards[0];
        for (const r of rewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        if (winner.chance <= 1) {
    const u = await client.query('SELECT username FROM users WHERE telegram_id = $1', [userId]);
    const name = u.rows[0]?.username || 'Игрок';
    broadcast(`🎁 <b>${name}</b> выбивает <b>${winner.name}</b> с шансом ${winner.chance}% в элементальном кейсе`);
        }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - COST + rewardValue;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');

        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-elemental-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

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
            await client.query('INSERT INTO users (telegram_id, coins, last_seen) VALUES ($1, 0, NOW())', [userId]);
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

        const dailyRewards = [
            { name: "1 монета", value: 1, chance: 40, icon: "🪙", rarity: "common" },
            { name: "5 монет", value: 5, chance: 35, icon: "💰", rarity: "common" },
            { name: "10 монет", value: 10, chance: 20, icon: "💵", rarity: "rare" },
            { name: "Гриб", value: 50, chance: 5, icon: "🍄", rarity: "epic" }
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

app.post('/api/upgrade', async (req, res) => {
    const { initData, bet, target } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    if (!bet || bet < 1 || !target || target <= bet) {
        return res.status(400).json({ error: 'Неверные параметры' });
    }

    const chance = Math.floor((bet / target) * 100 * 0.95);

    if (chance < 1 || chance > 95) {
        return res.status(400).json({ error: 'Недопустимый шанс' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        const currentCoins = result.rows[0].coins;
        if (currentCoins < bet) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const roll = Math.random() * 100;
        const win = roll < chance;
        let newCoins;

        if (win) {
            let winAmount = target;
            if (result.rows[0].boost_coins > 0) {
                winAmount *= 2;
                await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
            }
            newCoins = currentCoins - bet + winAmount;
        } else {
            newCoins = currentCoins - bet;
        }

        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [Math.round(newCoins), userId]);
        await client.query('COMMIT');

        let angle;
        if (win) {
            angle = Math.random() * (chance / 100) * 360;
        } else {
            angle = (chance / 100) * 360 + Math.random() * ((100 - chance) / 100) * 360;
        }

        res.json({ win, roll, chance, newBalance: Math.round(newCoins), angle, target });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в /api/upgrade:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/mines/start', async (req, res) => {
    const { initData, bet, mines } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    if (!bet || bet < 1 || !mines || mines < 1 || mines > 24) {
        return res.status(400).json({ error: 'Неверные параметры' });
    }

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

        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [currentCoins - bet, userId]);
        await client.query('COMMIT');

        const field = Array(25).fill(false);
        let placed = 0;
        while (placed < mines) {
            const idx = Math.floor(Math.random() * 25);
            if (!field[idx]) {
                field[idx] = true;
                placed++;
            }
        }

        res.json({ field, mines, bet });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в /api/mines/start:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/mines/cashout', async (req, res) => {
    const { initData, bet, opened, mines } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    if (!bet || !opened || opened < 1 || !mines || mines < 1) {
        return res.status(400).json({ error: 'Неверные параметры' });
    }

    const totalSafe = 25 - mines;
    const multiplier = (totalSafe / (totalSafe - opened)) * 0.95;
    let winAmount = Math.round(bet * multiplier);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        if (result.rows[0].boost_coins > 0) {
            winAmount *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = result.rows[0].coins + winAmount;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');

        res.json({ winAmount, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в /api/mines/cashout:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/shop/buy', async (req, res) => {
    const { initData, item } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const prices = {
        boost_upgrade: 50,
        shield_mines: 100,
        boost_coins: 200
    };

    if (!prices[item]) {
        return res.status(400).json({ error: 'Неизвестный товар' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        const currentCoins = result.rows[0].coins;
        if (currentCoins < prices[item]) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        await client.query(
            `UPDATE users SET coins = coins - $1, ${item} = ${item} + 1 WHERE telegram_id = $2`,
            [prices[item], userId]
        );
        await client.query('COMMIT');

        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в /api/shop/buy:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/shop/inventory', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    try {
        const result = await pool.query(
            'SELECT boost_upgrade, shield_mines, boost_coins FROM users WHERE telegram_id = $1',
            [userId]
        );
        if (result.rows.length === 0) return res.json({ boost_upgrade: 0, shield_mines: 0, boost_coins: 0 });
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Ошибка в /api/shop/inventory:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/admin/users', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const ADMIN_ID = 1622322912;
    if (userId !== ADMIN_ID) return res.status(403).json({ error: 'Доступ запрещён' });

    try {
        const result = await pool.query('SELECT telegram_id, coins, username FROM users ORDER BY coins DESC');
        res.json({ users: result.rows });
    } catch (err) {
        console.error('Ошибка в /api/admin/users:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/admin/give', async (req, res) => {
    const { initData, targetId, amount } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const ADMIN_ID = 1622322912;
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

app.post('/api/admin/stats', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });

    try {
        const totalUsers = await pool.query('SELECT COUNT(*) FROM users');
        const totalCoins = await pool.query('SELECT COALESCE(SUM(coins), 0) FROM users');
        const online = await pool.query(
            "SELECT COUNT(*) FROM users WHERE last_seen > NOW() - INTERVAL '5 minutes'"
        );
        res.json({
            totalUsers: parseInt(totalUsers.rows[0].count),
            totalCoins: parseInt(totalCoins.rows[0].coalesce),
            online: parseInt(online.rows[0].count)
        });
    } catch (err) {
        console.error('Ошибка в /api/admin/stats:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/admin/reset-daily', async (req, res) => {
    const { initData, targetId } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });

    try {
        await pool.query('UPDATE users SET last_bonus = NULL WHERE telegram_id = $1', [targetId]);
        res.json({ success: true });
    } catch (err) {
        console.error('Ошибка в /api/admin/reset-daily:', err);
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

// Зоокейс
app.post('/api/open-zoo-case', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });

    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const COST = 12;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < COST) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const rewards = [
            { name: "Кошка", value: 1, chance: 20, icon: "🐱", rarity: "common" },
            { name: "Собака", value: 1, chance: 20, icon: "🐶", rarity: "common" },
            { name: "Хомяк", value: 1, chance: 10, icon: "🐹", rarity: "common" },
            { name: "Мышь", value: 5, chance: 8, icon: "🐭", rarity: "rare" },
            { name: "Лиса", value: 5, chance: 7, icon: "🦊", rarity: "rare" },
            { name: "Корова", value: 5, chance: 5, icon: "🐮", rarity: "rare" },
            { name: "Цыпа", value: 5, chance: 5, icon: "🐤", rarity: "rare" },
            { name: "Змея", value: 15, chance: 4, icon: "🐍", rarity: "epic" },
            { name: "Крокодил", value: 15, chance: 3, icon: "🐊", rarity: "epic" },
            { name: "Черепашка", value: 15, chance: 2, icon: "🐢", rarity: "epic" },
            { name: "Медведь", value: 15, chance: 2, icon: "🐻", rarity: "epic" },
            { name: "Попугай", value: 15, chance: 2, icon: "🦜", rarity: "epic" },
            { name: "Конь", value: 50, chance: 1, icon: "🐴", rarity: "legendary" },
            { name: "Кабан", value: 50, chance: 0.5, icon: "🐗", rarity: "legendary" },
            { name: "Коала", value: 50, chance: 0.3, icon: "🐨", rarity: "legendary" },
            { name: "Козёл", value: 50, chance: 0.2, icon: "🐐", rarity: "legendary" },
            { name: "Лягушка", value: 100, chance: 0.3, icon: "🐸", rarity: "mythic" },
            { name: "Единорог", value: 100, chance: 0.1, icon: "🦄", rarity: "mythic" },
            { name: "Дракон", value: 100, chance: 0.1, icon: "🐉", rarity: "mythic" }
        ];

        const roll = Math.random() * 100;
        let total = 0;
        let winner = rewards[0];
        for (const r of rewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        if (winner.chance <= 1) {
    const u = await client.query('SELECT username FROM users WHERE telegram_id = $1', [userId]);
    const name = u.rows[0]?.username || 'Игрок';
    broadcast(`🎁 <b>${name}</b> выбивает <b>${winner.name}</b> с шансом ${winner.chance}% в зоокейсе`);
        }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - COST + rewardValue;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');

        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка в open-zoo-case:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.listen(port, '0.0.0.0', async () => {
    console.log(`Сервер запущен на порту ${port}`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            telegram_id BIGINT PRIMARY KEY,
            coins INTEGER DEFAULT 0,
            last_bonus TIMESTAMP,
            last_seen TIMESTAMP
        );
    `);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_bonus TIMESTAMP;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen TIMESTAMP;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS boost_upgrade INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS shield_mines INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS boost_coins INTEGER DEFAULT 0;`);
    console.log('База данных готова');

    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN;
    if (railwayUrl) {
        await setWebhook(`https://${railwayUrl}`);
    }
});
