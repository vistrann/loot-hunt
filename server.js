const express = require('express');
const { pool, setWebhook, createInvoiceLink, bot } = require('./bot');

const app = express();
const port = process.env.PORT || 8080;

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
    try { await client.query(`INSERT INTO history (telegram_id, text) VALUES ($1, $2)`, [userId, text]); } catch (e) {}
}

async function addXp(client, userId, xp) {
    try {
        await client.query(`UPDATE users SET xp = xp + $1 WHERE telegram_id = $2`, [xp, userId]);
        await client.query(`UPDATE users SET level = GREATEST(1, FLOOR(xp / 100) + 1) WHERE telegram_id = $1`, [userId]);
    } catch (e) {}
}

// ===== ДОСТИЖЕНИЯ =====
const ACHIEVEMENTS = [
    { key: 'first_case', title: 'Первый шаг', desc: 'Открой первый кейс', reward: 10 },
    { key: 'ten_cases',  title: 'Кейс-мастер', desc: 'Открой 10 кейсов', reward: 50 },
    { key: 'legendary',  title: 'Легенда', desc: 'Выбей legendary-предмет', reward: 100 },
    { key: 'level_10',   title: 'Ветеран', desc: 'Достигни 10 уровня', reward: 150 },
    { key: 'spent_1000', title: 'Транжира', desc: 'Потрать 1000 монет', reward: 100 },
    { key: 'streak_7',   title: 'Неделя с лутом', desc: 'Заходи 7 дней подряд', reward: 30 },
    { key: 'streak_30',  title: 'Месяц с лутом', desc: 'Заходи 30 дней подряд', reward: 100 },
    { key: 'streak_365', title: 'Год с лутом', desc: 'Заходи 365 дней подряд', reward: 500 }
];

async function grantAchievement(client, userId, key) {
    try {
        const a = ACHIEVEMENTS.find(x => x.key === key);
        if (!a) return;
        const exists = await client.query('SELECT 1 FROM achievements WHERE telegram_id = $1 AND key = $2', [userId, key]);
        if (exists.rows.length > 0) return;
        await client.query('INSERT INTO achievements (telegram_id, key, claimed) VALUES ($1, $2, false)', [userId, key]);
        const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        if (u.rows.length) {
            await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [a.reward, userId]);
            await client.query('UPDATE achievements SET claimed = true WHERE telegram_id = $1 AND key = $2', [userId, key]);
        }
    } catch (e) {}
}

async function touchStreak(client, userId) {
    try {
        const r = await client.query('SELECT login_streak, last_login_date FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (r.rows.length === 0) return;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const last = r.rows[0].last_login_date ? new Date(r.rows[0].last_login_date) : null;
        let streak = r.rows[0].login_streak || 0;
        if (!last) {
            streak = 1;
        } else {
            const diff = Math.floor((today - last) / 86400000);
            if (diff === 1) streak += 1;
            else if (diff > 1) streak = 1;
        }
        await client.query('UPDATE users SET login_streak = $1, last_login_date = $2 WHERE telegram_id = $3', [streak, today, userId]);
        if (streak >= 7) await grantAchievement(client, userId, 'streak_7');
        if (streak >= 30) await grantAchievement(client, userId, 'streak_30');
        if (streak >= 365) await grantAchievement(client, userId, 'streak_365');
    } catch (e) {}
}

app.post('/api/me', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        let result = await client.query('SELECT coins, xp, level FROM users WHERE telegram_id = $1', [userId]);
        if (result.rows.length === 0) {
            await client.query('INSERT INTO users (telegram_id, coins, last_seen) VALUES ($1, 0, NOW())', [userId]);
            result = await client.query('SELECT coins, xp, level FROM users WHERE telegram_id = $1', [userId]);
        }
        await client.query('UPDATE users SET last_seen = NOW() WHERE telegram_id = $1', [userId]);
        await touchStreak(client, userId);
        await client.query('COMMIT');
        res.json({ coins: result.rows[0].coins, xp: result.rows[0].xp, level: result.rows[0].level });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка БД' });
    } finally { client.release(); }
});

app.post('/api/create-invoice', async (req, res) => {
    const { initData, coinsAmount } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const invoiceLink = await createInvoiceLink(userId, coinsAmount);
        res.json({ invoiceLink });
    } catch (err) { res.status(500).json({ error: 'Не удалось создать счет' }); }
});

app.post('/bot-webhook', (req, res) => { bot.processUpdate(req.body); res.sendStatus(200); });

// ===== КЕЙСЫ (с окном выбора: предметы в case_pending) =====
async function openCase(req, res, rewards, cost, caseName) {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins, total_spent FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows.length === 0) throw new Error('Юзер не найден');
        const currentCoins = result.rows[0].coins;
        if (currentCoins < cost) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }

        const roll = Math.random() * 100;
        let total = 0, winner = rewards[0];
        for (const r of rewards) { total += r.chance; if (roll < total) { winner = r; break; } }

        let rewardValue = winner.value;
        if (result.rows[0].boost_coins > 0) {
            rewardValue *= 2;
            await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]);
        }

        const newCoins = currentCoins - cost;
        const newSpent = (result.rows[0].total_spent || 0) + cost;
        await client.query('UPDATE users SET coins = $1, total_spent = $2 WHERE telegram_id = $3', [newCoins, newSpent, userId]);
        await addXp(client, userId, 10);
        await addHistory(client, userId, `${winner.icon} ${winner.name} (+${rewardValue})`);

        // Достижения (до выбора)
        const caseCount = await client.query(`SELECT COUNT(*) FROM history WHERE telegram_id = $1`, [userId]);
        if (parseInt(caseCount.rows[0].count) >= 1) await grantAchievement(client, userId, 'first_case');
        if (parseInt(caseCount.rows[0].count) >= 10) await grantAchievement(client, userId, 'ten_cases');
        if (winner.rarity === 'legendary' || winner.rarity === 'mythic') await grantAchievement(client, userId, 'legendary');
        if (newSpent >= 1000) await grantAchievement(client, userId, 'spent_1000');

        let pendingId = null;
        if (rewardValue > 0) {
            const p = await client.query(
                `INSERT INTO case_pending (telegram_id, name, value, icon, rarity) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
                [userId, winner.name, rewardValue, winner.icon, winner.rarity]
            );
            pendingId = p.rows[0].id;
        }

        await client.query('COMMIT');
        res.json({ winner: { ...winner, value: rewardValue }, newBalance: newCoins, pendingId });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
}

app.post('/api/case/choose', async (req, res) => {
    const { initData, pendingId, action } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!pendingId || !['sell', 'keep'].includes(action)) return res.status(400).json({ error: 'Неверные параметры' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const p = await client.query('SELECT id, name, value, icon FROM case_pending WHERE id = $1 AND telegram_id = $2 FOR UPDATE', [pendingId, userId]);
        if (p.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Предмет не найден' }); }
        const item = p.rows[0];

        if (action === 'sell') {
            await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [item.value, userId]);
        } else {
            await client.query('INSERT INTO user_gifts (telegram_id, name, value) VALUES ($1,$2,$3)', [userId, item.name, item.value]);
        }
        await client.query('DELETE FROM case_pending WHERE id = $1', [pendingId]);
        const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ success: true, action, newBalance: u.rows[0].coins });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

// Все кейсы (пример синего — остальные аналогично, массивы как раньше)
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

app.post('/api/open-legacy-case', (req, res) => openCase(req, res, [
    { name: "Монета", value: 2, chance: 55, icon: "🪙", rarity: "common" },
    { name: "Алмаз", value: 10, chance: 30, icon: "💎", rarity: "rare" },
    { name: "Шар гаданий", value: 30, chance: 12, icon: "🔮", rarity: "epic" },
    { name: "Корона", value: 100, chance: 3, icon: "👑", rarity: "legendary" }
], 25, 'legacy кейсе'));

// ===== ЕЖЕДНЕВНЫЙ =====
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
        if (lastBonus && ((now - new Date(lastBonus)) / 3600000) < 24) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Кейс еще не готов' });
        }
        const dailyRewards = [
            { name: "1 монета", value: 1, chance: 40, icon: "🪙", rarity: "common" },
            { name: "5 монет", value: 5, chance: 35, icon: "💰", rarity: "common" },
            { name: "10 монет", value: 10, chance: 20, icon: "💵", rarity: "rare" },
            { name: "Гриб", value: 50, chance: 5, icon: "🍄", rarity: "epic" }
        ];
        const roll = Math.random() * 100;
        let total = 0, winner = dailyRewards[0];
        for (const r of dailyRewards) { total += r.chance; if (roll < total) { winner = r; break; } }
        const newCoins = result.rows[0].coins + winner.value;
        await client.query('UPDATE users SET coins = $1, last_bonus = $2 WHERE telegram_id = $3', [newCoins, now, userId]);
        await addXp(client, userId, 5);
        await client.query('COMMIT');
        res.json({ winner, newBalance: newCoins, pendingId: null });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

app.post('/api/daily-status', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    try {
        const result = await pool.query('SELECT last_bonus FROM users WHERE telegram_id = $1', [userId]);
        res.json({ last_bonus: result.rows[0]?.last_bonus || null });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

// ===== ПРОМОКОДЫ =====
app.post('/api/promo', async (req, res) => {
    const { initData, code } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!code) return res.status(400).json({ error: 'Введите код' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const p = await client.query('SELECT code, reward, max_uses, used_count FROM promo_codes WHERE code = $1 FOR UPDATE', [code.trim()]);
        if (p.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Код не найден' }); }
        if (p.rows[0].used_count >= p.rows[0].max_uses) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Лимит использований исчерпан' }); }
        const used = await client.query('SELECT 1 FROM promo_used WHERE telegram_id = $1 AND code = $2', [userId, code.trim()]);
        if (used.rows.length > 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Ты уже использовал этот код' }); }
        await client.query('UPDATE promo_codes SET used_count = used_count + 1 WHERE code = $1', [code.trim()]);
        await client.query('INSERT INTO promo_used (telegram_id, code) VALUES ($1, $2)', [userId, code.trim()]);
        await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [p.rows[0].reward, userId]);
        const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ success: true, reward: p.rows[0].reward, newBalance: u.rows[0].coins });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});

// ===== КОЛЕСО ФОРТУНЫ (раз в неделю, понедельник 00:00 UTC) =====
function getWeekStartUTC() {
    const now = new Date();
    const day = now.getUTCDay();
    const diff = (day === 0 ? 6 : day - 1);
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff));
    return start;
}

app.post('/api/wheel/status', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const r = await pool.query('SELECT last_wheel FROM users WHERE telegram_id = $1', [userId]);
        const last = r.rows[0]?.last_wheel;
        const weekStart = getWeekStartUTC();
        const available = !last || new Date(last) < weekStart;
        res.json({ available, nextWeek: weekStart.getTime() + 7 * 86400000 });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/wheel/spin', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('SELECT coins, last_wheel FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (r.rows.length === 0) throw new Error('Юзер не найден');
        const weekStart = getWeekStartUTC();
        if (r.rows[0].last_wheel && new Date(r.rows[0].last_wheel) >= weekStart) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Колесо уже крутилось на этой неделе' });
        }
        const prizes = [1, 5, 10, 25, 50];
        const chances = [30, 30, 20, 15, 5];
        const roll = Math.random() * 100;
        let total = 0, reward = 1;
        for (let i = 0; i < prizes.length; i++) { total += chances[i]; if (roll < total) { reward = prizes[i]; break; } }
        const newCoins = r.rows[0].coins + reward;
        await client.query('UPDATE users SET coins = $1, last_wheel = NOW() WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('COMMIT');
        res.json({ reward, newBalance: newCoins });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Ошибка сервера' });
    } finally { client.release(); }
});
app.post('/api/upgrade', async (req, res) => {
    const { initData, bet, target } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!bet || bet < 1 || !target || target <= bet) return res.status(400).json({ error: 'Неверные параметры' });

    let chance = Math.floor((bet / target) * 100 * 0.95);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins, boost_upgrade FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        if (result.rows[0].boost_upgrade > 0) { chance += 5; await client.query('UPDATE users SET boost_upgrade = boost_upgrade - 1 WHERE telegram_id = $1', [userId]); }
        if (chance < 1) chance = 1; if (chance > 95) chance = 95;
        const win = Math.random() * 100 < chance;
        let newCoins = result.rows[0].coins - bet;
        if (win) {
            let winAmount = target;
            if (result.rows[0].boost_coins > 0) { winAmount *= 2; await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]); }
            newCoins += winAmount;
        }
        await client.query('UPDATE users SET coins = $1, total_spent = COALESCE(total_spent,0) + $2 WHERE telegram_id = $3', [Math.round(newCoins), bet, userId]);
        await addXp(client, userId, 10);
        const lv = await client.query('SELECT level FROM users WHERE telegram_id = $1', [userId]);
        if (lv.rows[0]?.level >= 10) await grantAchievement(client, userId, 'level_10');
        await client.query('COMMIT');
        const greenArc = (chance / 100) * 360;
        const angle = win ? Math.random() * greenArc : greenArc + Math.random() * (360 - greenArc);
        res.json({ win, roll: 0, chance, newBalance: Math.round(newCoins), angle, target });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/upgrade-gift', async (req, res) => {
    const { initData, giftId, targetValue } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!giftId || !targetValue) return res.status(400).json({ error: 'Неверные параметры' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const giftRes = await client.query('SELECT id, name, value FROM user_gifts WHERE id = $1 AND telegram_id = $2 FOR UPDATE', [giftId, userId]);
        if (giftRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Подарок не найден' }); }
        const gift = giftRes.rows[0];
        if (targetValue <= gift.value) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Цель должна быть больше' }); }
        let chance = Math.floor((gift.value / targetValue) * 100 * 0.95);
        if (chance < 1) chance = 1; if (chance > 95) chance = 95;
        const win = Math.random() * 100 < chance;
        await client.query('DELETE FROM user_gifts WHERE id = $1', [giftId]);
        if (win) await client.query('INSERT INTO user_gifts (telegram_id, name, value) VALUES ($1,$2,$3)', [userId, `✨ ${gift.name}`, targetValue]);
        await addXp(client, userId, 15);
        await client.query('COMMIT');
        const greenArc = (chance / 100) * 360;
        res.json({ win, chance, angle: win ? Math.random() * greenArc : greenArc + Math.random() * (360 - greenArc) });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/mines/start', async (req, res) => {
    const { initData, bet, mines } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!bet || bet < 1 || !mines || mines < 1 || mines > 24) return res.status(400).json({ error: 'Неверные параметры' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        await client.query(`UPDATE mines_sessions SET active = false WHERE telegram_id = $1 AND active = true`, [userId]);
        await client.query('UPDATE users SET coins = coins - $1, total_spent = COALESCE(total_spent,0) + $1 WHERE telegram_id = $2', [bet, userId]);
        const field = Array(25).fill(false);
        let placed = 0;
        while (placed < mines) { const idx = Math.floor(Math.random() * 25); if (!field[idx]) { field[idx] = true; placed++; } }
        const sessionRes = await client.query(`INSERT INTO mines_sessions (telegram_id, bet, mines, field, opened, active) VALUES ($1,$2,$3,$4,0,true) RETURNING id`, [userId, bet, mines, JSON.stringify(field)]);
        await client.query('COMMIT');
        res.json({ field, mines, bet, sessionId: sessionRes.rows[0].id });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/mines/cashout', async (req, res) => {
    const { initData, sessionId, opened } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!sessionId || !opened || opened < 1) return res.status(400).json({ error: 'Неверные параметры' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const sessionRes = await client.query(`SELECT id, bet, mines, active FROM mines_sessions WHERE id = $1 AND telegram_id = $2 FOR UPDATE`, [sessionId, userId]);
        if (sessionRes.rows.length === 0 || !sessionRes.rows[0].active) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Игра не активна' }); }
        const { bet, mines } = sessionRes.rows[0];
        const totalSafe = 25 - mines;
        let winAmount = Math.round(bet * ((totalSafe / (totalSafe - opened)) * 0.95));
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].boost_coins > 0) { winAmount *= 2; await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]); }
        const newCoins = result.rows[0].coins + winAmount;
        await client.query('UPDATE users SET coins = $1 WHERE telegram_id = $2', [newCoins, userId]);
        await client.query('UPDATE mines_sessions SET active = false, opened = $1 WHERE id = $2', [opened, sessionId]);
        await addXp(client, userId, 10);
        await client.query('COMMIT');
        res.json({ winAmount, newBalance: newCoins });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/mines/lose', async (req, res) => {
    const { initData, sessionId } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!sessionId) return res.status(400).json({ error: 'Нет sessionId' });
    try { await pool.query(`UPDATE mines_sessions SET active = false WHERE id = $1 AND telegram_id = $2`, [sessionId, userId]); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/mines/use-shield', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT shield_mines FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].shield_mines < 1) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Нет щитов' }); }
        await client.query('UPDATE users SET shield_mines = shield_mines - 1 WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/roulette/spin', async (req, res) => {
    const { initData, bet, color } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!bet || bet < 1 || !['red', 'black', 'green'].includes(color)) return res.status(400).json({ error: 'Неверные параметры' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        const roll = Math.floor(Math.random() * 37);
        const resultColor = roll === 0 ? 'green' : (roll % 2 === 0 ? 'red' : 'black');
        const win = color === resultColor;
        let multiplier = 0;
        if (win) multiplier = resultColor === 'green' ? 14 : 2;
        let newCoins = result.rows[0].coins - bet + (win ? Math.round(bet * multiplier) : 0);
        if (win && result.rows[0].boost_coins > 0) { newCoins += Math.round(bet * multiplier); await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]); }
        await client.query('UPDATE users SET coins = $1, total_spent = COALESCE(total_spent,0) + $2 WHERE telegram_id = $3', [Math.round(newCoins), bet, userId]);
        await addXp(client, userId, 10);
        await client.query('COMMIT');
        res.json({ win, resultColor, number: roll, multiplier, newBalance: Math.round(newCoins) });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/shop/buy', async (req, res) => {
    const { initData, item } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    let price, column;
    switch (item) {
        case 'boost_upgrade': price = 50; column = 'boost_upgrade'; break;
        case 'shield_mines': price = 100; column = 'shield_mines'; break;
        case 'boost_coins': price = 200; column = 'boost_coins'; break;
        default: return res.status(400).json({ error: 'Неизвестный товар' });
    }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].coins < price) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        await client.query(`UPDATE users SET coins = coins - $1, ${column} = ${column} + 1, total_spent = COALESCE(total_spent,0) + $1 WHERE telegram_id = $2`, [price, userId]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/shop/inventory', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    try {
        const result = await pool.query('SELECT boost_upgrade, shield_mines, boost_coins FROM users WHERE telegram_id = $1', [userId]);
        res.json(result.rows[0] || { boost_upgrade: 0, shield_mines: 0, boost_coins: 0 });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/shop/gift', async (req, res) => {
    const { initData, giftName, giftValue } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!giftName || !giftValue || giftValue < 1) return res.status(400).json({ error: 'Неверные параметры' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].coins < giftValue) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        await client.query('UPDATE users SET coins = coins - $1, total_spent = COALESCE(total_spent,0) + $1 WHERE telegram_id = $2', [giftValue, userId]);
        await client.query('INSERT INTO user_gifts (telegram_id, name, value) VALUES ($1,$2,$3)', [userId, giftName, giftValue]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== ПРОДАЖА ПОДАРКОВ ИЗ ИНВЕНТАРЯ (полная стоимость) =====
app.post('/api/gifts/sell', async (req, res) => {
    const { initData, giftId } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    if (!giftId) return res.status(400).json({ error: 'Неверные параметры' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const g = await client.query('SELECT id, name, value FROM user_gifts WHERE id = $1 AND telegram_id = $2 FOR UPDATE', [giftId, userId]);
        if (g.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Подарок не найден' }); }
        await client.query('DELETE FROM user_gifts WHERE id = $1', [giftId]);
        await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [g.rows[0].value, userId]);
        const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ success: true, soldFor: g.rows[0].value, newBalance: u.rows[0].coins });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/gifts', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    try {
        const result = await pool.query('SELECT id, name, value FROM user_gifts WHERE telegram_id = $1 ORDER BY id DESC LIMIT 50', [userId]);
        res.json({ gifts: result.rows });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/history', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    try {
        const result = await pool.query('SELECT text FROM history WHERE telegram_id = $1 ORDER BY id DESC LIMIT 10', [userId]);
        res.json({ history: result.rows });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/achievements', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    try {
        const result = await pool.query('SELECT key FROM achievements WHERE telegram_id = $1', [userId]);
        const got = new Set(result.rows.map(r => r.key));
        res.json({ achievements: ACHIEVEMENTS.map(a => ({ ...a, got: got.has(a.key) })) });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

// ===== СТАТИСТИКА ПРОФИЛЯ =====
app.post('/api/stats', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    try {
        const cases = await pool.query('SELECT COUNT(*) FROM history WHERE telegram_id = $1', [userId]);
        const spent = await pool.query('SELECT total_spent FROM users WHERE telegram_id = $1', [userId]);
        const bestGift = await pool.query(
            `SELECT name, value FROM user_gifts WHERE telegram_id = $1 ORDER BY value DESC LIMIT 1`,
            [userId]
        );
        res.json({
            casesOpened: parseInt(cases.rows[0].count),
            totalSpent: spent.rows[0]?.total_spent || 0,
            bestGift: bestGift.rows[0] || null
        });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

// ===== ОНЛАЙН =====
app.get('/api/online', async (req, res) => {
    try {
        const r = await pool.query("SELECT COUNT(*) FROM users WHERE last_seen > NOW() - INTERVAL '5 minutes'");
        res.json({ online: parseInt(r.rows[0].count) });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/top', async (req, res) => {
    try {
        const result = await pool.query('SELECT telegram_id, username, coins, level FROM users ORDER BY coins DESC LIMIT 10');
        res.json({ top: result.rows });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/ref', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(401).json({ error: 'Нет данных' });
    const userId = getUserIdFromInitData(initData);
    res.json({ link: `https://t.me/LootHunt_123_bot?start=ref_${userId}` });
});

// ===== АДМИНКА =====
app.post('/api/admin/users', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    try {
        const r = await pool.query("SELECT telegram_id, coins, username, last_seen FROM users ORDER BY coins DESC");
        res.json({ users: r.rows });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/admin/online', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    try {
        const r = await pool.query("SELECT telegram_id, username, coins FROM users WHERE last_seen > NOW() - INTERVAL '5 minutes' ORDER BY last_seen DESC");
        res.json({ online: r.rows });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/admin/give', async (req, res) => {
    const { initData, targetId, amount } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    if (!targetId || isNaN(amount)) return res.status(400).json({ error: 'Неверные данные' });
    try {
        await pool.query(`INSERT INTO users (telegram_id, coins) VALUES ($1,$2) ON CONFLICT (telegram_id) DO UPDATE SET coins = users.coins + $2`, [targetId, amount]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/admin/stats', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    try {
        const totalUsers = await pool.query('SELECT COUNT(*) FROM users');
        const totalCoins = await pool.query('SELECT COALESCE(SUM(coins), 0) FROM users');
        const online = await pool.query("SELECT COUNT(*) FROM users WHERE last_seen > NOW() - INTERVAL '5 minutes'");
        res.json({ totalUsers: parseInt(totalUsers.rows[0].count), totalCoins: parseInt(totalCoins.rows[0].coalesce), online: parseInt(online.rows[0].count) });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/admin/reset-daily', async (req, res) => {
    const { initData, targetId } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    try { await pool.query('UPDATE users SET last_bonus = NULL WHERE telegram_id = $1', [targetId]); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.listen(port, '0.0.0.0', async () => {
    console.log(`Сервер запущен на порту ${port}`);
    await pool.query(`CREATE TABLE IF NOT EXISTS users (telegram_id BIGINT PRIMARY KEY, coins INTEGER DEFAULT 0, last_bonus TIMESTAMP, last_seen TIMESTAMP);`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_bonus TIMESTAMP;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen TIMESTAMP;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS boost_upgrade INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS shield_mines INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS boost_coins INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS xp INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS level INTEGER DEFAULT 1;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS total_spent INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS login_streak INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_date DATE;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_wheel TIMESTAMP;`);

    await pool.query(`CREATE TABLE IF NOT EXISTS history (id SERIAL PRIMARY KEY, telegram_id BIGINT, text TEXT, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS user_gifts (id SERIAL PRIMARY KEY, telegram_id BIGINT, name TEXT, value INTEGER, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS referrals (referrer_id BIGINT, invited_id BIGINT PRIMARY KEY);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mines_sessions (id SERIAL PRIMARY KEY, telegram_id BIGINT, bet INTEGER, mines INTEGER, field JSONB, opened INTEGER DEFAULT 0, active BOOLEAN DEFAULT true, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS achievements (telegram_id BIGINT, key TEXT, claimed BOOLEAN DEFAULT false, PRIMARY KEY (telegram_id, key));`);
    await pool.query(`CREATE TABLE IF NOT EXISTS case_pending (id SERIAL PRIMARY KEY, telegram_id BIGINT, name TEXT, value INTEGER, icon TEXT, rarity TEXT, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS promo_codes (code TEXT PRIMARY KEY, reward INTEGER DEFAULT 3, max_uses INTEGER DEFAULT 100, used_count INTEGER DEFAULT 0);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS promo_used (telegram_id BIGINT, code TEXT, PRIMARY KEY (telegram_id, code));`);

    // Стартовые промокоды
    await pool.query(`INSERT INTO promo_codes (code, reward, max_uses) VALUES ('loothunt', 3, 1000), ('2026', 3, 1000) ON CONFLICT (code) DO NOTHING`);

    // Бэкфилл достижений (без начисления монет, только claimed=true)
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'level_10', true FROM users WHERE level >= 10 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'ten_cases', true FROM history GROUP BY telegram_id HAVING COUNT(*) >= 10 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'first_case', true FROM history GROUP BY telegram_id HAVING COUNT(*) >= 1 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'spent_1000', true FROM users WHERE total_spent >= 1000 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'legendary', true FROM user_gifts WHERE value >= 50 GROUP BY telegram_id ON CONFLICT (telegram_id, key) DO NOTHING`);

    console.log('База данных готова');
    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN;
    if (railwayUrl) await setWebhook(`https://${railwayUrl}`);
});
