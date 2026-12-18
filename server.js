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
        return null;
    }
}

async function addHistory(client, userId, text) {
    try {
        await client.query(`INSERT INTO history (telegram_id, text) VALUES ($1, $2)`, [userId, text]);
    } catch (e) {}
}

async function addXp(client, userId, xp) {
    try {
        await client.query(`UPDATE users SET xp = xp + $1 WHERE telegram_id = $2`, [xp, userId]);
        await client.query(`UPDATE users SET level = GREATEST(1, FLOOR(xp / 100) + 1) WHERE telegram_id = $1`, [userId]);
    } catch (e) {}
}

async function giveGift(client, userId, giftName, giftValue) {
    try {
        await client.query(`INSERT INTO user_gifts (telegram_id, name, value) VALUES ($1, $2, $3)`, [userId, giftName, giftValue]);
    } catch (e) {}
}

app.post('/api/me', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    try {
        let result = await pool.query('SELECT coins, xp, level FROM users WHERE telegram_id = $1', [userId]);
        if (result.rows.length === 0) {
            await pool.query('INSERT INTO users (telegram_id, coins, last_seen) VALUES ($1, 0, NOW())', [userId]);
            return res.json({ coins: 0, xp: 0, level: 1 });
        }
        await pool.query('UPDATE users SET last_seen = NOW() WHERE telegram_id = $1', [userId]);
        res.json({ coins: result.rows[0].coins, xp: result.rows[0].xp, level: result.rows[0].level });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/create-invoice', async (req, res) => {
    const { initData, coinsAmount } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    try {
        const invoiceLink = await createInvoiceLink(userId, coinsAmount);
        res.json({ invoiceLink });
    } catch (err) {
        res.status(500).json({ error: 'Не удалось создать счет' });
    }
});

app.post('/bot-webhook', (req, res) => {
    bot.processUpdate(req.body);
    res.sendStatus(200);
});

async function openCase(req, res, rewards, cost, caseName) {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < cost) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        const roll = Math.random() * 100;
        let total = 0, winner = rewards[0];
        for (const r of rewards) {
            total += r.chance;
            if (roll < total) { winner = r; break; }
        }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - cost + rewardValue;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await addXp(client, userId, 10);
        await addHistory(client, userId, `${winner.icon} ${winner.name} (+${winner.value})`);
        if (winner.value >= 15) await giveGift(client, userId, winner.name, winner.value);

        if (winner.chance <= 1) {
            const u = await client.query('SELECT username FROM users WHERE telegram_id = $1', [userId]);
            const name = u.rows[0]?.username || 'Игрок';
            broadcast(`🎁 <b>${name}</b> выбивает <b>${winner.name}</b> с шансом ${winner.chance}% в ${caseName}`);
        }

        await client.query('COMMIT');
        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
}

app.post('/api/open-case', (req, res) => openCase(req, res, [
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
], 5, 'синем кейсе'));

app.post('/api/open-red-case', (req, res) => openCase(req, res, [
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
], 15, 'красном кейсе'));

app.post('/api/open-green-case', (req, res) => openCase(req, res, [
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
], 10, 'зелёном кейсе'));

app.post('/api/open-risk-case', (req, res) => openCase(req, res, [
    { name: "Какашка", value: 0, chance: 99.9, icon: "💩", rarity: "common" },
    { name: "Сияющая звезда", value: 500, chance: 0.1, icon: "🌟", rarity: "mythic" }
], 10, 'кейсе риска'));

app.post('/api/open-elemental-case', (req, res) => openCase(req, res, [
    { name: "Воздух", value: 1, chance: 40, icon: "💨", rarity: "common" },
    { name: "Вода", value: 5, chance: 25, icon: "💧", rarity: "rare" },
    { name: "Трёхлистный клевер", value: 5, chance: 15, icon: "🍀", rarity: "rare" },
    { name: "Огонёк", value: 15, chance: 8, icon: "🔥", rarity: "epic" },
    { name: "Звезда", value: 15, chance: 5, icon: "⭐", rarity: "epic" },
    { name: "Радуга", value: 50, chance: 3, icon: "🌈", rarity: "legendary" },
    { name: "Снежинка", value: 50, chance: 2, icon: "❄️", rarity: "legendary" },
    { name: "Четырёхлистный клевер", value: 100, chance: 1, icon: "🍀", rarity: "mythic" }
], 12, 'элементальном кейсе'));

app.post('/api/open-zoo-case', (req, res) => openCase(req, res, [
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
], 12, 'зоокейсе'));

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
        await addXp(client, userId, 5);
        await client.query('COMMIT');
        res.json({ winner, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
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
        res.json({ last_bonus: result.rows[0]?.last_bonus || null });
    } catch (err) {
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

    let chance = Math.floor((bet / target) * 100 * 0.95);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins, boost_upgrade FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        const currentCoins = result.rows[0].coins;
        if (currentCoins < bet) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        if (result.rows[0].boost_upgrade > 0) {
            chance += 5;
            await client.query('UPDATE users SET boost_upgrade = boost_upgrade - 1 WHERE telegram_id = $1', [userId]);
        }

        if (chance < 1) chance = 1;
        if (chance > 95) chance = 95;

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
        await addXp(client, userId, 10);
        await client.query('COMMIT');

        // Угол: зелёная зона — сектор [0; chance*3.6), красная — [chance*3.6; 360).
        // При выигрыше стрелка гарантированно в зелёной зоне, при проигрыше — в красной.
        const greenArc = (chance / 100) * 360;
        let angle;
        if (win) {
            angle = Math.random() * greenArc;
        } else {
            angle = greenArc + Math.random() * (360 - greenArc);
        }

        res.json({ win, roll, chance, newBalance: Math.round(newCoins), angle, target });
    } catch (err) {
        await client.query('ROLLBACK');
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

        // Закрываем предыдущие активные сессии пользователя
        await client.query(
            `UPDATE mines_sessions SET active = false WHERE telegram_id = $1 AND active = true`,
            [userId]
        );

        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [currentCoins - bet, userId]);

        const field = Array(25).fill(false);
        let placed = 0;
        while (placed < mines) {
            const idx = Math.floor(Math.random() * 25);
            if (!field[idx]) { field[idx] = true; placed++; }
        }

        const sessionRes = await client.query(
            `INSERT INTO mines_sessions (telegram_id, bet, mines, field, opened, active)
             VALUES ($1, $2, $3, $4, 0, true) RETURNING id`,
            [userId, bet, mines, JSON.stringify(field)]
        );
        const sessionId = sessionRes.rows[0].id;

        await client.query('COMMIT');
        res.json({ field, mines, bet, sessionId });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/mines/cashout', async (req, res) => {
    const { initData, sessionId, opened } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    if (!sessionId || !opened || opened < 1) {
        return res.status(400).json({ error: 'Неверные параметры' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const sessionRes = await client.query(
            `SELECT id, bet, mines, active FROM mines_sessions WHERE id = $1 AND telegram_id = $2 FOR UPDATE`,
            [sessionId, userId]
        );
        if (sessionRes.rows.length === 0 || !sessionRes.rows[0].active) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Игра не активна' });
        }

        const { bet, mines } = sessionRes.rows[0];
        const totalSafe = 25 - mines;
        const multiplier = (totalSafe / (totalSafe - opened)) * 0.95;
        let winAmount = Math.round(bet * multiplier);

        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        if (result.rows[0].boost_coins > 0) {
            winAmount *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = result.rows[0].coins + winAmount;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('UPDATE mines_sessions SET active = false, opened = $1 WHERE id = $2', [opened, sessionId]);
        await addXp(client, userId, 10);
        await client.query('COMMIT');

        res.json({ winAmount, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

// Закрыть сессию при взрыве (вызывается с фронта, чтобы нельзя было кэшаутнуть после взрыва)
app.post('/api/mines/lose', async (req, res) => {
    const { initData, sessionId } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!sessionId) return res.status(400).json({ error: 'Нет sessionId' });

    try {
        await pool.query(
            `UPDATE mines_sessions SET active = false WHERE id = $1 AND telegram_id = $2`,
            [sessionId, userId]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/mines/use-shield', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT shield_mines FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        if (result.rows[0].shield_mines < 1) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Нет щитов' });
        }

        await client.query('UPDATE users SET shield_mines = shield_mines - 1 WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/roulette/spin', async (req, res) => {
    const { initData, bet, color } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    if (!bet || bet < 1 || !['red', 'black', 'green'].includes(color)) {
        return res.status(400).json({ error: 'Неверные параметры' });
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

        const roll = Math.floor(Math.random() * 37);
        let resultColor;
        if (roll === 0) resultColor = 'green';
        else if (roll % 2 === 0) resultColor = 'red';
        else resultColor = 'black';

        let win = false;
        let multiplier = 0;
        if (color === 'green' && resultColor === 'green') { win = true; multiplier = 14; }
        else if (color === 'red' && resultColor === 'red') { win = true; multiplier = 2; }
        else if (color === 'black' && resultColor === 'black') { win = true; multiplier = 2; }

        let newCoins;
        if (win) {
            let winAmount = Math.round(bet * multiplier);
            if (result.rows[0].boost_coins > 0) {
                winAmount *= 2;
                await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
            }
            newCoins = currentCoins - bet + winAmount;
        } else {
            newCoins = currentCoins - bet;
        }

        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [Math.round(newCoins), userId]);
        await addXp(client, userId, 10);
        await client.query('COMMIT');

        res.json({ win, resultColor, number: roll, multiplier, newBalance: Math.round(newCoins) });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/shop/buy', async (req, res) => {
    const { initData, item } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    // Явный whitelist + switch (без подстановки имени колонки в SQL)
    let price, column;
    switch (item) {
        case 'boost_upgrade': price = 50; column = 'boost_upgrade'; break;
        case 'shield_mines':  price = 100; column = 'shield_mines'; break;
        case 'boost_coins':   price = 200; column = 'boost_coins'; break;
        default: return res.status(400).json({ error: 'Неизвестный товар' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        const currentCoins = result.rows[0].coins;
        if (currentCoins < price) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        // Безопасно: имя колонки — из switch, а не из пользовательского ввода
        const sql = `UPDATE users SET coins = coins - $1, ${column} = ${column} + 1 WHERE telegram_id = $2`;
        await client.query(sql, [price, userId]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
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
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/shop/gift', async (req, res) => {
    const { initData, giftName, giftValue } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    if (!giftName || !giftValue || giftValue < 1) {
        return res.status(400).json({ error: 'Неверные параметры' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');

        const currentCoins = result.rows[0].coins;
        if (currentCoins < giftValue) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Не хватает монет' });
        }

        await client.query('UPDATE users SET coins = coins - $1 WHERE telegram_id = $2', [giftValue, userId]);
        await giveGift(client, userId, giftName, giftValue);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/gifts', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    try {
        const result = await pool.query(
            'SELECT name, value FROM user_gifts WHERE telegram_id = $1 ORDER BY id DESC LIMIT 20',
            [userId]
        );
        res.json({ gifts: result.rows });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/history', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    try {
        const result = await pool.query(
            'SELECT text FROM history WHERE telegram_id = $1 ORDER BY id DESC LIMIT 10',
            [userId]
        );
        res.json({ history: result.rows });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/top', async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT telegram_id, username, coins, level FROM users ORDER BY coins DESC LIMIT 10'
        );
        res.json({ top: result.rows });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/ref', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    res.json({ link: `https://t.me/LootHunt_123_bot?start=ref_${userId}` });
});

app.post('/api/admin/users', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });

    try {
        const result = await pool.query('SELECT telegram_id, coins, username FROM users ORDER BY coins DESC');
        res.json({ users: result.rows });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка БД' });
    }
});

app.post('/api/admin/give', async (req, res) => {
    const { initData, targetId, amount } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });

    if (!targetId || isNaN(amount)) return res.status(400).json({ error: 'Неверные данные' });

    try {
        await pool.query(
            `INSERT INTO users (telegram_id, coins) VALUES ($1, $2)
             ON CONFLICT (telegram_id) DO UPDATE SET coins = users.coins + $2`,
            [targetId, amount]
        );
        res.json({ success: true });
    } catch (err) {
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
        res.status(500).json({ error: 'Ошибка БД' });
    }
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
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS xp INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS level INTEGER DEFAULT 1;`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS history (
            id SERIAL PRIMARY KEY,
            telegram_id BIGINT,
            text TEXT,
            created_at TIMESTAMP DEFAULT NOW()
        );
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS user_gifts (
            id SERIAL PRIMARY KEY,
            telegram_id BIGINT,
            name TEXT,
            value INTEGER,
            created_at TIMESTAMP DEFAULT NOW()
        );
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS referrals (
            referrer_id BIGINT,
            invited_id BIGINT PRIMARY KEY
        );
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS mines_sessions (
            id SERIAL PRIMARY KEY,
            telegram_id BIGINT,
            bet INTEGER,
            mines INTEGER,
            field JSONB,
            opened INTEGER DEFAULT 0,
            active BOOLEAN DEFAULT true,
            created_at TIMESTAMP DEFAULT NOW()
        );
    `);
    console.log('База данных готова');

    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN;
    if (railwayUrl) {
        await setWebhook(`https://${railwayUrl}`);
    }
});
