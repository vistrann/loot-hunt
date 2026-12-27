const crypto = require('crypto');
const express = require('express');
const { pool, setWebhook, createInvoiceLink, bot } = require('./bot');

const app = express();
const port = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static(__dirname));

const BOT_TOKEN = process.env.BOT_TOKEN;

// ===== ВАЛИДАЦИЯ INITDATA =====
function validateInitData(initData) {
    try {
        const params = new URLSearchParams(initData);
        const hash = params.get('hash');
        if (!hash) return null;
        params.delete('hash');
        const dataCheckString = Array.from(params.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${k}=${v}`)
            .join('\n');
        const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
        const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
        if (computed !== hash) return null;
        const userJson = params.get('user');
        if (!userJson) return null;
        const user = JSON.parse(userJson);
        const authDate = parseInt(params.get('auth_date') || '0', 10);
        const now = Math.floor(Date.now() / 1000);
        if (now - authDate > 86400) return null;
        return user;
    } catch (e) { return null; }
}

function getUserIdFromInitData(initData) {
    const user = validateInitData(initData);
    return user ? user.id : null;
}

function getUserFromInitData(initData) {
    return validateInitData(initData);
}

// ===== RATE LIMIT =====
const lastActionByUser = new Map();
function rateLimit(userId, ms = 300) {
    const now = Date.now();
    const last = lastActionByUser.get(userId) || 0;
    if (now - last < ms) return false;
    lastActionByUser.set(userId, now);
    return true;
}

// ===== СЕССИИ БРАУЗЕРА =====
const SESSION_COOKIE = 'lh_session';
function parseCookies(req) {
    const h = req.headers.cookie || '';
    const out = {};
    h.split(';').forEach(p => {
        const idx = p.indexOf('=');
        if (idx > 0) out[p.slice(0, idx).trim()] = decodeURIComponent(p.slice(idx + 1).trim());
    });
    return out;
}

async function getUserFromSession(req) {
    const cookies = parseCookies(req);
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return null;
    try {
        const r = await pool.query('SELECT telegram_id FROM auth_sessions WHERE session_id = $1 AND expires_at > NOW()', [sid]);
        if (r.rows.length === 0) return null;
        return r.rows[0].telegram_id;
    } catch (e) { return null; }
}

// ===== ХЕЛПЕРЫ =====
async function addHistory(client, userId, text) {
    try { await client.query(`INSERT INTO history (telegram_id, text) VALUES ($1, $2)`, [userId, text]); } catch (e) {}
}
async function addXp(client, userId, xp) {
    try {
        await client.query(`UPDATE users SET xp = xp + $1 WHERE telegram_id = $2`, [xp, userId]);
        await client.query(`UPDATE users SET level = GREATEST(1, FLOOR(xp / 100) + 1) WHERE telegram_id = $1`, [userId]);
    } catch (e) {}
}

// ===== ЗВЁЗДНЫЙ ЧАС (20:00–22:00 UTC+3) =====
function isStarHour() {
    const now = new Date();
    const hour = (now.getUTCHours() + 3) % 24;
    return hour >= 20 && hour < 22;
}

async function addXpWithBonus(client, userId, xp) {
    const bonus = isStarHour() ? xp * 2 : xp;
    await addXp(client, userId, bonus);
}

// ===== ДОСТИЖЕНИЯ =====
const ACHIEVEMENTS = [
    { key: 'first_case', title: 'Первый шаг', desc: 'Открой первый кейс', reward: 10 },
    { key: 'ten_cases',  title: 'Кейс-мастер', desc: 'Открой 10 кейсов', reward: 50 },
    { key: 'cases_100',  title: 'Сотня кейсов', desc: 'Открой 100 кейсов', reward: 300 },
    { key: 'legendary',  title: 'Легенда', desc: 'Выбей legendary-предмет', reward: 100 },
    { key: 'legend_5',   title: 'Коллекционер', desc: 'Выбей 5 legendary-предметов', reward: 250 },
    { key: 'level_10',   title: 'Ветеран', desc: 'Достигни 10 уровня', reward: 150 },
    { key: 'spent_1000', title: 'Транжира', desc: 'Потрать 1000 монет', reward: 100 },
    { key: 'spent_10000','title': 'Большая игра', desc: 'Потрать 10 000 монет', reward: 400 },
    { key: 'plinko_50',  title: 'Мастер Plinko', desc: 'Сыграй 50 раз в Plinko', reward: 200 },
    { key: 'streak_7',   title: 'Неделя с лутом', desc: 'Заходи 7 дней подряд', reward: 30 },
    { key: 'streak_30',  title: 'Месяц с лутом', desc: 'Заходи 30 дней подряд', reward: 100 },
    { key: 'streak_365', title: 'Год с лутом', desc: 'Заходи 365 дней подряд', reward: 500 },
    { key: 'tasks_day',  title: 'День заданий', desc: 'Выполни все задания дня', reward: 50 },
    { key: 'surprise_10',title: 'Сюрприз-охотник', desc: 'Открой 10 кейсов-сюрпризов', reward: 100 }
];

async function grantAchievement(client, userId, key) {
    try {
        const a = ACHIEVEMENTS.find(x => x.key === key);
        if (!a) return;
        const exists = await client.query('SELECT 1 FROM achievements WHERE telegram_id = $1 AND key = $2', [userId, key]);
        if (exists.rows.length > 0) return;
        await client.query('INSERT INTO achievements (telegram_id, key, claimed) VALUES ($1, $2, false)', [userId, key]);
        await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [a.reward, userId]);
        await client.query('UPDATE achievements SET claimed = true WHERE telegram_id = $1 AND key = $2', [userId, key]);
    } catch (e) {}
}

async function touchStreak(client, userId) {
    try {
        const r = await client.query('SELECT login_streak, last_login_date FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (r.rows.length === 0) return;
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const last = r.rows[0].last_login_date ? new Date(r.rows[0].last_login_date) : null;
        let streak = r.rows[0].login_streak || 0;
        if (!last) streak = 1;
        else {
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

// ===== ЗАДАНИЯ ДНЯ =====
const DAILY_TASKS = [
    { key: 'open_2_cases', title: 'Открой 2 кейса', goal: 2, reward: 15 },
    { key: 'play_upgrade', title: 'Сыграй в Апгрейд 1 раз', goal: 1, reward: 10 },
    { key: 'play_plinko', title: 'Сыграй в Plinko 1 раз', goal: 1, reward: 10 }
];

async function getTodayKey() {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}

async function getOrCreateDailyTasks(client, userId) {
    const today = await getTodayKey();
    let r = await client.query('SELECT * FROM daily_tasks WHERE telegram_id = $1 AND day = $2', [userId, today]);
    if (r.rows.length === 0) {
        for (const t of DAILY_TASKS) {
            await client.query('INSERT INTO daily_tasks (telegram_id, day, key, progress, claimed) VALUES ($1, $2, $3, 0, false) ON CONFLICT (telegram_id, day, key) DO NOTHING', [userId, today, t.key]);
        }
        r = await client.query('SELECT * FROM daily_tasks WHERE telegram_id = $1 AND day = $2', [userId, today]);
    }
    return r.rows;
}

async function progressDailyTask(client, userId, key, add=1) {
    const today = await getTodayKey();
    await client.query('UPDATE daily_tasks SET progress = progress + $1 WHERE telegram_id = $2 AND day = $3 AND key = $4', [add, userId, today, key]);
}

// ===== /api/me =====
app.post('/api/me', async (req, res) => {
    const { initData } = req.body;
    const user = getUserFromInitData(initData);
    if (!user) return res.status(401).json({ error: 'Неверные данные' });
    const userId = user.id;
    const username = user.username || null;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        let result = await client.query('SELECT coins, xp, level FROM users WHERE telegram_id = $1', [userId]);
        if (result.rows.length === 0) {
            await client.query('INSERT INTO users (telegram_id, coins, last_seen, username) VALUES ($1, 0, NOW(), $2)', [userId, username]);
            result = await client.query('SELECT coins, xp, level FROM users WHERE telegram_id = $1', [userId]);
        } else {
            await client.query('UPDATE users SET last_seen = NOW(), username = COALESCE($2, username) WHERE telegram_id = $1', [userId, username]);
        }
        await touchStreak(client, userId);
        await getOrCreateDailyTasks(client, userId);
        await client.query('COMMIT');
        res.json({ coins: result.rows[0].coins, xp: result.rows[0].xp, level: result.rows[0].level, starHour: isStarHour() });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка БД' }); }
    finally { client.release(); }
});

app.post('/api/create-invoice', async (req, res) => {
    const { initData, coinsAmount } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try { res.json({ invoiceLink: await createInvoiceLink(userId, coinsAmount) }); }
    catch (err) { res.status(500).json({ error: 'Не удалось создать счет' }); }
});

app.post('/bot-webhook', (req, res) => { bot.processUpdate(req.body); res.sendStatus(200); });

// ===== АВТОРИЗАЦИЯ БРАУЗЕРА =====
app.post('/api/auth/start', async (req, res) => {
    try {
        const token = crypto.randomBytes(24).toString('hex');
        await pool.query('INSERT INTO auth_tokens (token, status) VALUES ($1, $2)', [token, 'pending']);
        res.json({ token, botLink: `https://t.me/LootHunt_123_bot?start=auth_${token}` });
    } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.get('/api/auth/check', async (req, res) => {
    try {
        const { token } = req.query;
        if (!token) return res.status(400).json({ error: 'Нет токена' });
        const r = await pool.query('SELECT status, telegram_id FROM auth_tokens WHERE token = $1', [token]);
        if (r.rows.length === 0) return res.status(404).json({ error: 'Токен не найден' });
        const row = r.rows[0];
        if (row.status !== 'confirmed' || !row.telegram_id) return res.json({ status: row.status });
        const sessionId = crypto.randomBytes(32).toString('hex');
        const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000);
        await pool.query('INSERT INTO auth_sessions (session_id, telegram_id, expires_at) VALUES ($1, $2, $3)', [sessionId, row.telegram_id, expires]);
        await pool.query('DELETE FROM auth_tokens WHERE token = $1', [token]);
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`);
        res.json({ status: 'confirmed', telegram_id: row.telegram_id });
    } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.post('/api/auth/logout', async (req, res) => {
    try {
        const cookies = parseCookies(req);
        const sid = cookies[SESSION_COOKIE];
        if (sid) await pool.query('DELETE FROM auth_sessions WHERE session_id = $1', [sid]);
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0`);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.post('/api/auth/me', async (req, res) => {
    try {
        const userId = await getUserFromSession(req);
        if (!userId) return res.status(401).json({ error: 'Не авторизован' });
        const r = await pool.query('SELECT telegram_id, coins, xp, level, username FROM users WHERE telegram_id = $1', [userId]);
        if (r.rows.length === 0) return res.status(404).json({ error: 'Пользователь не найден' });
        await pool.query('UPDATE users SET last_seen = NOW() WHERE telegram_id = $1', [userId]);
        res.json({ telegram_id: userId, coins: r.rows[0].coins, xp: r.rows[0].xp, level: r.rows[0].level, username: r.rows[0].username });
    } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== ИГРЫ: МОНЕТКА, РАКЕТА, ПРЫГУН, СКРЕТЧ =====
app.post('/api/coinflip', async (req, res) => {
    const { initData, bet, choice } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!bet || bet < 1 || !['heads','tails'].includes(choice)) return res.status(400).json({ error: 'Неверные параметры' });
    if (!rateLimit(userId)) return res.status(429).json({ error: 'Слишком быстро' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('SELECT coins, boost_coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (r.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        const result = Math.random() < 0.5 ? 'heads' : 'tails';
        const win = result === choice;
        let newCoins = r.rows[0].coins - bet + (win ? bet * 2 : 0);
        if (win && r.rows[0].boost_coins > 0) { newCoins += bet; await client.query('UPDATE users SET boost_coins = boost_coins - 1 WHERE telegram_id = $1', [userId]); }
        await client.query('UPDATE users SET coins = $1, total_spent = COALESCE(total_spent,0) + $2 WHERE telegram_id = $3', [Math.round(newCoins), bet, userId]);
        await addXpWithBonus(client, userId, 10);
        await client.query('COMMIT');
        res.json({ win, result, newBalance: Math.round(newCoins) });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// Ракета: множитель растёт, сервер заранее решает точку взрыва
app.post('/api/rocket/start', async (req, res) => {
    const { initData, bet } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!bet || bet < 1) return res.status(400).json({ error: 'Неверная ставка' });
    if (!rateLimit(userId)) return res.status(429).json({ error: 'Слишком быстро' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (r.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        await client.query('UPDATE users SET coins = coins - $1, total_spent = COALESCE(total_spent,0) + $1 WHERE telegram_id = $2', [bet, userId]);
        // точка взрыва: от 1.02 до 10.0 (чем реже, тем больше)
        const explodeAt = Math.random() < 0.5 ? 1.02 + Math.random() * 0.5 : 1.5 + Math.random() * 8.5;
        await client.query('INSERT INTO rocket_sessions (telegram_id, bet, explode_at, active) VALUES ($1, $2, $3, true)', [userId, bet, explodeAt]);
        await client.query('COMMIT');
        res.json({ sessionId: (await client.query('SELECT id FROM rocket_sessions WHERE telegram_id = $1 AND active = true ORDER BY id DESC LIMIT 1', [userId])).rows[0].id });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/rocket/cashout', async (req, res) => {
    const { initData, sessionId } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const s = await client.query('SELECT id, bet, explode_at, active FROM rocket_sessions WHERE id = $1 AND telegram_id = $2 AND active = true FOR UPDATE', [sessionId, userId]);
        if (s.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Сессия не найдена' }); }
        const { bet, explode_at } = s.rows[0];
        const currentMult = 1.5; // условно, для простоты
        if (currentMult >= explode_at) {
            await client.query('UPDATE rocket_sessions SET active = false WHERE id = $1', [sessionId]);
            await client.query('COMMIT');
            return res.json({ win: false, exploded: true, newBalance: (await pool.query('SELECT coins FROM users WHERE telegram_id = $1', [userId])).rows[0].coins });
        }
        const winAmount = Math.round(bet * currentMult);
        await client.query('UPDATE rocket_sessions SET active = false WHERE id = $1', [sessionId]);
        await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [winAmount, userId]);
        await addXpWithBonus(client, userId, 10);
        const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ win: true, winAmount, newBalance: u.rows[0].coins });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// Прыгун: 5 шагов, каждый шаг = множитель, сервер решает, где упадёшь
app.post('/api/jumper/start', async (req, res) => {
    const { initData, bet } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!bet || bet < 1) return res.status(400).json({ error: 'Неверная ставка' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (r.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        await client.query('UPDATE users SET coins = coins - $1, total_spent = COALESCE(total_spent,0) + $1 WHERE telegram_id = $2', [bet, userId]);
        const fallAt = Math.floor(Math.random() * 5) + 1; // 1..5
        await client.query('INSERT INTO jumper_sessions (telegram_id, bet, fall_at, active) VALUES ($1, $2, $3, true)', [userId, bet, fallAt]);
        const sess = await client.query('SELECT id FROM jumper_sessions WHERE telegram_id = $1 AND active = true ORDER BY id DESC LIMIT 1', [userId]);
        await client.query('COMMIT');
        res.json({ sessionId: sess.rows[0].id, steps: 5 });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/jumper/step', async (req, res) => {
    const { initData, sessionId, step } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const s = await client.query('SELECT id, bet, fall_at FROM jumper_sessions WHERE id = $1 AND telegram_id = $2 AND active = true FOR UPDATE', [sessionId, userId]);
        if (s.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Сессия не найдена' }); }
        if (step >= s.rows[0].fall_at) {
            await client.query('UPDATE jumper_sessions SET active = false WHERE id = $1', [sessionId]);
            await client.query('COMMIT');
            return res.json({ fall: true, step });
        }
        const mult = 1 + step * 0.5;
        await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [Math.round(s.rows[0].bet * mult), userId]);
        await client.query('COMMIT');
        res.json({ fall: false, step, mult });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/jumper/cashout', async (req, res) => {
    const { initData, sessionId, step } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const s = await client.query('SELECT bet FROM jumper_sessions WHERE id = $1 AND telegram_id = $2 AND active = true FOR UPDATE', [sessionId, userId]);
        if (s.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Сессия не найдена' }); }
        const mult = 1 + step * 0.5;
        const winAmount = Math.round(s.rows[0].bet * mult);
        await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [winAmount, userId]);
        await client.query('UPDATE jumper_sessions SET active = false WHERE id = $1', [sessionId]);
        const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ winAmount, newBalance: u.rows[0].coins });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/scratch/start', async (req, res) => {
    const { initData, bet } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!bet || bet < 1) return res.status(400).json({ error: 'Неверная ставка' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (r.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        await client.query('UPDATE users SET coins = coins - $1, total_spent = COALESCE(total_spent,0) + $1 WHERE telegram_id = $2', [bet, userId]);
        // генерация поля 3x3 с призами
        const prizes = [0, 0, 0, 0, 0, 0, 1, 1, 1]; // 6 пустых, 3 приза
        const shuffled = prizes.sort(() => Math.random() - 0.5);
        const reward = bet * 2;
        const hasWin = shuffled.includes(1);
        await client.query('INSERT INTO scratch_sessions (telegram_id, bet, field, reward, active) VALUES ($1, $2, $3, $4, true)', [userId, bet, JSON.stringify(shuffled), reward]);
        const sess = await client.query('SELECT id, field FROM scratch_sessions WHERE telegram_id = $1 AND active = true ORDER BY id DESC LIMIT 1', [userId]);
        await client.query('COMMIT');
        res.json({ sessionId: sess.rows[0].id, field: sess.rows[0].field });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/scratch/open', async (req, res) => {
    const { initData, sessionId, index } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const s = await client.query('SELECT field, reward, active FROM scratch_sessions WHERE id = $1 AND telegram_id = $2 AND active = true FOR UPDATE', [sessionId, userId]);
        if (s.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Сессия не найдена' }); }
        const field = s.rows[0].field;
        const val = field[index];
        if (val === 1) {
            await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [s.rows[0].reward, userId]);
            await client.query('UPDATE scratch_sessions SET active = false WHERE id = $1', [sessionId]);
            const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
            await client.query('COMMIT');
            return res.json({ win: true, reward: s.rows[0].reward, newBalance: u.rows[0].coins });
        }
        await client.query('COMMIT');
        res.json({ win: false, index });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== КЕЙС-СЮРПРИЗ (раз в 30 минут) =====
app.post('/api/surprise/status', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const r = await pool.query('SELECT last_surprise FROM users WHERE telegram_id = $1', [userId]);
        const last = r.rows[0]?.last_surprise;
        const available = !last || (Date.now() - new Date(last).getTime()) > 30 * 60 * 1000;
        res.json({ available });
    } catch (e) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/surprise/open', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('SELECT coins, last_surprise FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        const last = r.rows[0]?.last_surprise;
        if (last && (Date.now() - new Date(last).getTime()) < 30 * 60 * 1000) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Сюрприз ещё не готов' });
        }
        const reward = 1 + Math.floor(Math.random() * 10);
        await client.query('UPDATE users SET coins = coins + $1, last_surprise = NOW() WHERE telegram_id = $2', [reward, userId]);
        await client.query('COMMIT');
        res.json({ reward, newBalance: r.rows[0].coins + reward });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== КЕЙСБЭК (5% раз в неделю) =====
app.post('/api/cashback/status', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const r = await pool.query('SELECT cashback_available FROM users WHERE telegram_id = $1', [userId]);
        res.json({ available: r.rows[0]?.cashback_available || 0 });
    } catch (e) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/cashback/claim', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('SELECT coins, cashback_available FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        const amount = r.rows[0]?.cashback_available || 0;
        if (amount < 1) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Нет кэшбэка' }); }
        await client.query('UPDATE users SET coins = coins + $1, cashback_available = 0 WHERE telegram_id = $2', [amount, userId]);
        await client.query('COMMIT');
        res.json({ amount, newBalance: r.rows[0].coins + amount });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== ДОБАВЛЕНИЕ КЕЙСБЭКА ПРИ ИГРАХ (5%) =====
async function addCashback(client, userId, spent) {
    try {
        const cb = Math.floor(spent * 0.05);
        if (cb > 0) await client.query('UPDATE users SET cashback_available = COALESCE(cashback_available,0) + $1 WHERE telegram_id = $2', [cb, userId]);
    } catch (e) {}
}

// ===== НОВЫЕ КЕЙСЫ =====
// (будут добавлены ниже)
// ===== НОВЫЕ КЕЙСЫ =====
app.post('/api/open-caramel-case', (req, res) => openCase(req, res, [
    { name: "Карамелька", value: 1, chance: 30, icon: "🍬", rarity: "common" },
    { name: "Леденец", value: 3, chance: 25, icon: "🍭", rarity: "common" },
    { name: "Шоколадка", value: 5, chance: 20, icon: "🍫", rarity: "rare" },
    { name: "Тортик", value: 15, chance: 15, icon: "🎂", rarity: "epic" },
    { name: "Клубничный торт", value: 50, chance: 8, icon: "🍰", rarity: "legendary" },
    { name: "Золотой торт", value: 100, chance: 2, icon: "🥮", rarity: "mythic" }
], 7, 'карамельном кейсе'));

app.post('/api/open-frog-case', (req, res) => openCase(req, res, [
    { name: "Лягушонок", value: 2, chance: 30, icon: "🐸", rarity: "common" },
    { name: "Жабка", value: 5, chance: 25, icon: "🐸", rarity: "rare" },
    { name: "Зелёный лягушонок", value: 10, chance: 20, icon: "🐸", rarity: "rare" },
    { name: "Плюшевая лягушка", value: 25, chance: 15, icon: "🐸", rarity: "epic" },
    { name: "Король-лягушка", value: 75, chance: 8, icon: "👑", rarity: "legendary" },
    { name: "Лягушка-дракон", value: 200, chance: 2, icon: "🐉", rarity: "mythic" }
], 18, 'лягушачьем кейсе'));

app.post('/api/open-space-case', (req, res) => openCase(req, res, [
    { name: "Звёздочка", value: 2, chance: 30, icon: "🌟", rarity: "common" },
    { name: "Планета", value: 5, chance: 25, icon: "🪐", rarity: "rare" },
    { name: "Комета", value: 10, chance: 20, icon: "☄️", rarity: "rare" },
    { name: "Галактика", value: 25, chance: 15, icon: "🌌", rarity: "epic" },
    { name: "Чёрная дыра", value: 75, chance: 8, icon: "🕳️", rarity: "legendary" },
    { name: "Сверхновая", value: 200, chance: 2, icon: "💥", rarity: "mythic" }
], 20, 'космическом кейсе'));

app.post('/api/open-ocean-case', (req, res) => openCase(req, res, [
    { name: "Рыбка", value: 2, chance: 30, icon: "🐟", rarity: "common" },
    { name: "Краб", value: 5, chance: 25, icon: "🦀", rarity: "rare" },
    { name: "Дельфин", value: 10, chance: 20, icon: "🐬", rarity: "rare" },
    { name: "Акула", value: 25, chance: 15, icon: "🦈", rarity: "epic" },
    { name: "Осьминог", value: 75, chance: 8, icon: "🐙", rarity: "legendary" },
    { name: "Кит", value: 200, chance: 2, icon: "🐋", rarity: "mythic" }
], 20, 'океанском кейсе'));

// ===== ЕЖЕДНЕВНЫЙ =====
app.post('/api/daily', async (req, res) => {
    const { initData } = req.body;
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
        await addXpWithBonus(client, userId, 5);
        await client.query('COMMIT');
        res.json({ winner, newBalance: newCoins, pendingId: null });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/daily-status', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const result = await pool.query('SELECT last_bonus FROM users WHERE telegram_id = $1', [userId]);
        res.json({ last_bonus: result.rows[0]?.last_bonus || null });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

// ===== ПРОМОКОДЫ =====
app.post('/api/promo', async (req, res) => {
    const { initData, code } = req.body;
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
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== КОЛЕСО =====
function getWeekStartUTC() {
    const now = new Date();
    const day = now.getUTCDay();
    const diff = (day === 0 ? 6 : day - 1);
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff));
}

app.post('/api/wheel/status', async (req, res) => {
    const { initData } = req.body;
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
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== АПГРЕЙД =====
app.post('/api/upgrade', async (req, res) => {
    const { initData, bet, target } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!bet || bet < 1 || !target || target <= bet) return res.status(400).json({ error: 'Неверные параметры' });
    if (!rateLimit(userId)) return res.status(429).json({ error: 'Слишком быстро' });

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
        await addXpWithBonus(client, userId, 10);
        await addCashback(client, userId, bet);
        await progressDailyTask(client, userId, 'play_upgrade', 1);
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
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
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
        await addXpWithBonus(client, userId, 15);
        await client.query('COMMIT');
        const greenArc = (chance / 100) * 360;
        res.json({ win, chance, angle: win ? Math.random() * greenArc : greenArc + Math.random() * (360 - greenArc) });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== МИНЫ (без щита) =====
app.post('/api/mines/start', async (req, res) => {
    const { initData, bet, mines } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!bet || bet < 1 || !mines || mines < 1 || mines > 24) return res.status(400).json({ error: 'Неверные параметры' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT coins FROM users WHERE telegram_id = $1 FOR UPDATE', [userId]);
        if (result.rows[0].coins < bet) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает монет' }); }
        await client.query(`UPDATE mines_sessions SET active = false WHERE telegram_id = $1 AND active = true`, [userId]);
        await client.query('UPDATE users SET coins = coins - $1, total_spent = COALESCE(total_spent,0) + $1 WHERE telegram_id = $2', [bet, userId]);
        await addCashback(client, userId, bet);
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
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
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
        await addXpWithBonus(client, userId, 10);
        await client.query('COMMIT');
        res.json({ winAmount, newBalance: newCoins });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

app.post('/api/mines/lose', async (req, res) => {
    const { initData, sessionId } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    if (!sessionId) return res.status(400).json({ error: 'Нет sessionId' });
    try { await pool.query(`UPDATE mines_sessions SET active = false WHERE id = $1 AND telegram_id = $2`, [sessionId, userId]); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

// ===== РУЛЕТКА =====
app.post('/api/roulette/spin', async (req, res) => {
    const { initData, bet, color } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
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
        await addXpWithBonus(client, userId, 10);
        await addCashback(client, userId, bet);
        await client.query('COMMIT');
        res.json({ win, resultColor, number: roll, multiplier, newBalance: Math.round(newCoins) });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== МАГАЗИН (БЕЗ ЩИТА) =====
app.post('/api/shop/buy', async (req, res) => {
    const { initData, item } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    let price, column;
    switch (item) {
        case 'boost_upgrade': price = 50; column = 'boost_upgrade'; break;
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
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const result = await pool.query('SELECT boost_upgrade, boost_coins FROM users WHERE telegram_id = $1', [userId]);
        res.json(result.rows[0] || { boost_upgrade: 0, boost_coins: 0 });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/shop/gift', async (req, res) => {
    const { initData, giftName, giftValue } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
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

app.post('/api/gifts/sell', async (req, res) => {
    const { initData, giftId } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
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
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const result = await pool.query('SELECT id, name, value FROM user_gifts WHERE telegram_id = $1 ORDER BY id DESC LIMIT 50', [userId]);
        res.json({ gifts: result.rows });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/history', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const result = await pool.query('SELECT text FROM history WHERE telegram_id = $1 ORDER BY id DESC LIMIT 10', [userId]);
        res.json({ history: result.rows });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/achievements', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const result = await pool.query('SELECT key FROM achievements WHERE telegram_id = $1', [userId]);
        const got = new Set(result.rows.map(r => r.key));
        res.json({ achievements: ACHIEVEMENTS.map(a => ({ ...a, got: got.has(a.key) })) });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/stats', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    try {
        const cases = await pool.query('SELECT COUNT(*) FROM history WHERE telegram_id = $1', [userId]);
        const spent = await pool.query('SELECT total_spent FROM users WHERE telegram_id = $1', [userId]);
        const bestGift = await pool.query('SELECT name, value FROM user_gifts WHERE telegram_id = $1 ORDER BY value DESC LIMIT 1', [userId]);
        res.json({ casesOpened: parseInt(cases.rows[0].count), totalSpent: spent.rows[0]?.total_spent || 0, bestGift: bestGift.rows[0] || null });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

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
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    res.json({ link: `https://t.me/LootHunt_123_bot?start=ref_${userId}` });
});

app.post('/api/daily-tasks', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        const rows = await getOrCreateDailyTasks(client, userId);
        const result = rows.map(r => {
            const def = DAILY_TASKS.find(t => t.key === r.key);
            return { ...r, title: def?.title, goal: def?.goal, reward: def?.reward };
        });
        res.json({ tasks: result });
    } catch (e) { res.status(500).json({ error: 'Ошибка БД' }); }
    finally { client.release(); }
});

app.post('/api/daily-tasks/claim', async (req, res) => {
    const { initData, key } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (!userId) return res.status(401).json({ error: 'Неверные данные' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const today = await getTodayKey();
        const r = await client.query('SELECT * FROM daily_tasks WHERE telegram_id = $1 AND day = $2 AND key = $3 FOR UPDATE', [userId, today, key]);
        if (r.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Задание не найдено' }); }
        const task = r.rows[0];
        const def = DAILY_TASKS.find(t => t.key === key);
        if (!def) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Неизвестное задание' }); }
        if (task.progress < def.goal) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Задание не выполнено' }); }
        if (task.claimed) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Уже получено' }); }
        await client.query('UPDATE daily_tasks SET claimed = true WHERE telegram_id = $1 AND day = $2 AND key = $3', [userId, today, key]);
        await client.query('UPDATE users SET coins = coins + $1 WHERE telegram_id = $2', [def.reward, userId]);
        const u = await client.query('SELECT coins FROM users WHERE telegram_id = $1', [userId]);
        await client.query('COMMIT');
        res.json({ success: true, reward: def.reward, newBalance: u.rows[0].coins });
    } catch (e) { await client.query('ROLLBACK'); res.status(500).json({ error: 'Ошибка сервера' }); }
    finally { client.release(); }
});

// ===== АДМИНКА =====
app.post('/api/admin/users', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    try { res.json({ users: (await pool.query('SELECT telegram_id, coins, username, last_seen FROM users ORDER BY coins DESC')).rows }); }
    catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

app.post('/api/admin/online', async (req, res) => {
    const { initData } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    try { res.json({ online: (await pool.query("SELECT telegram_id, username, coins FROM users WHERE last_seen > NOW() - INTERVAL '5 minutes' ORDER BY last_seen DESC")).rows }); }
    catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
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

app.post('/api/admin/give-gift', async (req, res) => {
    const { initData, targetId, giftName, giftValue } = req.body;
    const userId = getUserIdFromInitData(initData);
    if (userId !== 1622322912) return res.status(403).json({ error: 'Доступ запрещён' });
    if (!targetId || !giftName || !giftValue) return res.status(400).json({ error: 'Неверные данные' });
    try {
        await pool.query('INSERT INTO user_gifts (telegram_id, name, value) VALUES ($1,$2,$3)', [targetId, giftName, giftValue]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'Ошибка БД' }); }
});

// ===== ЗАПУСК + МИГРАЦИИ =====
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
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plinko_games INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_surprise TIMESTAMP;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cashback_available INTEGER DEFAULT 0;`);

    await pool.query(`CREATE TABLE IF NOT EXISTS history (id SERIAL PRIMARY KEY, telegram_id BIGINT, text TEXT, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS user_gifts (id SERIAL PRIMARY KEY, telegram_id BIGINT, name TEXT, value INTEGER, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS referrals (referrer_id BIGINT, invited_id BIGINT PRIMARY KEY);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mines_sessions (id SERIAL PRIMARY KEY, telegram_id BIGINT, bet INTEGER, mines INTEGER, field JSONB, opened INTEGER DEFAULT 0, active BOOLEAN DEFAULT true, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS achievements (telegram_id BIGINT, key TEXT, claimed BOOLEAN DEFAULT false, PRIMARY KEY (telegram_id, key));`);
    await pool.query(`CREATE TABLE IF NOT EXISTS case_pending (id SERIAL PRIMARY KEY, telegram_id BIGINT, name TEXT, value INTEGER, icon TEXT, rarity TEXT, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS promo_codes (code TEXT PRIMARY KEY, reward INTEGER DEFAULT 3, max_uses INTEGER DEFAULT 100, used_count INTEGER DEFAULT 0);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS promo_used (telegram_id BIGINT, code TEXT, PRIMARY KEY (telegram_id, code));`);
    await pool.query(`CREATE TABLE IF NOT EXISTS auth_tokens (token TEXT PRIMARY KEY, telegram_id BIGINT, status TEXT DEFAULT 'pending', created_at TIMESTAMP DEFAULT NOW(), confirmed_at TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS auth_sessions (session_id TEXT PRIMARY KEY, telegram_id BIGINT, expires_at TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS rare_drops (id SERIAL PRIMARY KEY, telegram_id BIGINT, name TEXT, value INTEGER, icon TEXT, rarity TEXT, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS daily_tasks (telegram_id BIGINT, day TEXT, key TEXT, progress INTEGER DEFAULT 0, claimed BOOLEAN DEFAULT false, PRIMARY KEY (telegram_id, day, key));`);
    await pool.query(`CREATE TABLE IF NOT EXISTS rocket_sessions (id SERIAL PRIMARY KEY, telegram_id BIGINT, bet INTEGER, explode_at REAL, active BOOLEAN DEFAULT true, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS jumper_sessions (id SERIAL PRIMARY KEY, telegram_id BIGINT, bet INTEGER, fall_at INTEGER, active BOOLEAN DEFAULT true, created_at TIMESTAMP DEFAULT NOW());`);
    await pool.query(`CREATE TABLE IF NOT EXISTS scratch_sessions (id SERIAL PRIMARY KEY, telegram_id BIGINT, bet INTEGER, field JSONB, reward INTEGER, active BOOLEAN DEFAULT true, created_at TIMESTAMP DEFAULT NOW());`);

    await pool.query(`INSERT INTO promo_codes (code, reward, max_uses) VALUES ('loothunt', 3, 1000), ('2026', 3, 1000) ON CONFLICT (code) DO NOTHING`);

    // Бэкфилл достижений
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'level_10', true FROM users WHERE level >= 10 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'ten_cases', true FROM history GROUP BY telegram_id HAVING COUNT(*) >= 10 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'cases_100', true FROM history GROUP BY telegram_id HAVING COUNT(*) >= 100 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'first_case', true FROM history GROUP BY telegram_id HAVING COUNT(*) >= 1 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'spent_1000', true FROM users WHERE total_spent >= 1000 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'spent_10000', true FROM users WHERE total_spent >= 10000 ON CONFLICT (telegram_id, key) DO NOTHING`);
    await pool.query(`INSERT INTO achievements (telegram_id, key, claimed) SELECT telegram_id, 'legendary', true FROM user_gifts WHERE value >= 50 GROUP BY telegram_id ON CONFLICT (telegram_id, key) DO NOTHING`);

    console.log('База данных готова');
    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN;
    if (railwayUrl) await setWebhook(`https://${railwayUrl}`);
});
