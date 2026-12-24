const TelegramBot = require('node-telegram-bot-api');
const { Pool } = require('pg');

const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token);

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const lastTopicByChat = new Map();
function getThreadOpts(chatId) {
    const t = lastTopicByChat.get(chatId);
    return t ? { message_thread_id: t } : {};
}

bot.on('pre_checkout_query', async (query) => {
    try { await bot.answerPreCheckoutQuery(query.id, true); }
    catch (error) {
        console.error('Ошибка pre_checkout:', error);
        await bot.answerPreCheckoutQuery(query.id, false, { error_message: 'Ошибка' });
    }
});

bot.on('message', async (msg) => {
    if (msg.message_thread_id) lastTopicByChat.set(msg.chat.id, msg.message_thread_id);

    if (msg.successful_payment) {
        const payment = msg.successful_payment;
        const payload = payment.invoice_payload;
        const userId = msg.from.id;
        const coinsToAdd = parseInt(payload, 10);
        try {
            await pool.query(
                `INSERT INTO users (telegram_id, coins, username) VALUES ($1, $2, $3)
                 ON CONFLICT (telegram_id) DO UPDATE SET coins = users.coins + $2, username = COALESCE($3, users.username)`,
                [userId, coinsToAdd, msg.from.username || null]
            );
            await bot.sendMessage(userId, `✅ Успешно пополнено на ${coinsToAdd} монет!`, getThreadOpts(userId));
        } catch (err) { console.error('Ошибка при начислении монет:', err); }
        return;
    }

    if (msg.from && msg.from.id === 1622322912) {
        let text = null, photo = null;
        if (msg.photo && msg.photo.length) {
            photo = msg.photo[msg.photo.length - 1].file_id;
            text = msg.caption || '';
        } else if (msg.text && msg.text.startsWith('/broadcast')) {
            text = msg.text.replace(/^\/broadcast\s*/, '');
        } else if (msg.text && !msg.text.startsWith('/')) {
            text = msg.text;
        } else { return; }
        if (!text && !photo) return;

        try {
            const result = await pool.query('SELECT telegram_id FROM users');
            for (const row of result.rows) {
                try {
                    if (photo) await bot.sendPhoto(row.telegram_id, photo, { caption: text, parse_mode: 'HTML' });
                    else await bot.sendMessage(row.telegram_id, text, { parse_mode: 'HTML' });
                } catch (e) {}
            }
            bot.sendMessage(msg.chat.id, `✅ Отправлено ${result.rows.length} пользователям`);
        } catch (err) {
            console.error('Ошибка рассылки:', err);
            bot.sendMessage(msg.chat.id, '❌ Ошибка рассылки');
        }
    }
});

async function createInvoiceLink(userId, coinsAmount) {
    const starsPrice = coinsAmount;
    try {
        return await bot.createInvoiceLink(
            `Покупка ${coinsAmount} монет`,
            'Пополнение баланса для игры Охота за лутом',
            String(coinsAmount),
            undefined,
            'XTR',
            [{ label: `${coinsAmount} монет`, amount: starsPrice }]
        );
    } catch (err) { console.error('Ошибка создания счета:', err); throw err; }
}

async function setWebhook(url) {
    try {
        await bot.setWebHook(`${url}/bot-webhook`);
        console.log(`Вебхук установлен на: ${url}/bot-webhook`);
    } catch (error) { console.error('Ошибка установки вебхука:', error); }
}

// ===== /newcode =====
bot.onText(/\/newcode(?:\s+(\S+))?(?:\s+(\d+))?(?:\s+(\d+))?/, async (msg, match) => {
    if (msg.from.id !== 1622322912) return;
    const code = match[1];
    const limit = match[2] ? parseInt(match[2]) : 100;
    const reward = match[3] ? parseInt(match[3]) : 3;
    if (!code) return bot.sendMessage(msg.chat.id, '❌ Формат: /newcode КОД ЛИМИТ НАГРАДА');
    if (isNaN(limit) || limit < 1) return bot.sendMessage(msg.chat.id, '❌ Лимит должен быть > 0');
    if (isNaN(reward) || reward < 1) return bot.sendMessage(msg.chat.id, '❌ Награда должна быть > 0');
    try {
        await pool.query(
            `INSERT INTO promo_codes (code, reward, max_uses, used_count) VALUES ($1, $2, $3, 0)
             ON CONFLICT (code) DO UPDATE SET reward = $2, max_uses = $3, used_count = 0`,
            [code, reward, limit]
        );
        await pool.query('DELETE FROM promo_used WHERE code = $1', [code]);
        bot.sendMessage(msg.chat.id, `✅ Код <code>${code}</code> создан!\n👥 Лимит: ${limit} игроков\n🪙 Награда: ${reward} монет`, { parse_mode: 'HTML' });
    } catch (err) { bot.sendMessage(msg.chat.id, '❌ Ошибка БД'); }
});

// ===== /give =====
bot.onText(/\/give (\d+) (\d+)/, async (msg, match) => {
    if (msg.from.id !== 1622322912) return bot.sendMessage(msg.chat.id, '❌ Нет прав');
    const targetId = parseInt(match[1]);
    const amount = parseInt(match[2]);
    if (isNaN(targetId) || isNaN(amount) || amount <= 0) return bot.sendMessage(msg.chat.id, '❌ Формат: /give ID СУММА');
    try {
        await pool.query(
            `INSERT INTO users (telegram_id, coins) VALUES ($1, $2)
             ON CONFLICT (telegram_id) DO UPDATE SET coins = users.coins + $2`,
            [targetId, amount]
        );
        bot.sendMessage(msg.chat.id, `✅ Начислено ${amount} пользователю ${targetId}`);
    } catch (err) { bot.sendMessage(msg.chat.id, '❌ Ошибка БД'); }
});

// ===== /start =====
bot.onText(/\/start(.*)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const firstName = msg.from.first_name || 'Игрок';
    const payload = match[1] ? match[1].trim() : '';

    // 1) Вход через браузер: /start auth_<token>
    if (payload.startsWith('auth_')) {
        const authToken = payload.replace(/^auth_/, '');
        if (!authToken) return;
        // сохраняем запрос на подтверждение
        try {
            await pool.query(
                `INSERT INTO auth_tokens (token, telegram_id, status) VALUES ($1, $2, 'pending')
                 ON CONFLICT (token) DO UPDATE SET telegram_id = $2, status = 'pending'`,
                [authToken, msg.from.id]
            );
        } catch (e) {}

        await bot.sendMessage(chatId,
            `🔐 <b>Подтверждение входа</b>\n\nИгрок <b>${firstName}</b> пытается войти в аккаунт через браузер.\n\nПодтвердить вход?`,
            {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[
                        { text: '✅ Подтвердить', callback_data: `auth_ok:${authToken}` },
                        { text: '❌ Отклонить', callback_data: `auth_no:${authToken}` }
                    ]]
                }
            }
        );
        return;
    }

    // 2) Задание TikTok
    if (payload === 'task_tiktok') {
        await bot.sendMessage(chatId,
            '📱 <b>Задание: Реклама в TikTok</b>\n\n' +
            'Сними видео, выложи в TikTok, укажи @LootHunt_123_bot в описании и набери 100+ просмотров.\n\n' +
            '📸 <b>Пришли скриншот статистики прямо в этот чат</b>, и мы проверим его в течение 24 часов.\n\n' +
            '<i>После проверки тебе начислится 50 монет.</i>',
            { parse_mode: 'HTML' }
        );
        return;
    }

    // 3) Новая задача: сторис со ссылкой
    if (payload === 'task_story') {
        await bot.sendMessage(chatId,
            '📸 <b>Задание: Сторис в Telegram</b>\n\n' +
            'Выложи сторис со ссылкой на @LootHunt_123_bot и держи 24 часа.\n\n' +
            '📤 <b>Пришли скриншот сторис в этот чат</b>, мы проверим.\n\n' +
            '<i>Награда: 30 монет.</i>',
            { parse_mode: 'HTML' }
        );
        return;
    }

    // 4) Новая задача: отзыв/пост в канале
    if (payload === 'task_post') {
        await bot.sendMessage(chatId,
            '📝 <b>Задание: Пост о игре</b>\n\n' +
            'Опубликуй пост о «Охоте за лутом» в своём канале или чате (минимум 50 подписчиков).\n\n' +
            '📸 <b>Пришли скриншот поста в этот чат</b>.\n\n' +
            '<i>Награда: 40 монет.</i>',
            { parse_mode: 'HTML' }
        );
        return;
    }

    // 5) Реферальная ссылка
    const refMatch = payload.match(/^ref_(\d+)$/);
    if (refMatch) {
        const referrerId = parseInt(refMatch[1]);
        const invitedId = msg.from.id;
        if (referrerId && referrerId !== invitedId) {
            try {
                const check = await pool.query('SELECT 1 FROM referrals WHERE invited_id = $1', [invitedId]);
                if (check.rows.length === 0) {
                    await pool.query('INSERT INTO referrals (referrer_id, invited_id) VALUES ($1, $2)', [referrerId, invitedId]);
                    await pool.query(
                        `INSERT INTO users (telegram_id, coins) VALUES ($1, 50)
                         ON CONFLICT (telegram_id) DO UPDATE SET coins = users.coins + 50`,
                        [referrerId]
                    );
                    await pool.query(
                        `INSERT INTO users (telegram_id, coins) VALUES ($1, 50)
                         ON CONFLICT (telegram_id) DO UPDATE SET coins = users.coins + 50`,
                        [invitedId]
                    );
                    await bot.sendMessage(referrerId, '🎉 По вашей ссылке зашёл новый игрок! +50 монет.');
                    await bot.sendMessage(invitedId, '🎁 Бонус за вход по реферальной ссылке: +50 монет!');
                }
            } catch (e) {}
        }
    }

    const text = `🎁 <b>Добро пожаловать в «Охоту за лутом»!</b>\n\nПривет, <b>${firstName}</b>! 👋\n\nЗдесь ты можешь открывать кейсы и выбивать редкие подарки:\n🧸 Обычные · 💎 Редкие · 🔮 Эпические · 👑 Легендарные\n\nНажми кнопку ниже, чтобы начать игру!`;

    const options = {
        parse_mode: 'HTML',
        reply_markup: {
            inline_keyboard: [[{
                text: '🎮 Играть',
                web_app: { url: 'https://loot-hunt-production.up.railway.app/' }
            }]]
        }
    };

    try { await bot.sendMessage(chatId, text, options); } catch (err) {}
});

// ===== Inline-кнопки (подтверждение входа) =====
bot.on('callback_query', async (q) => {
    try {
        const data = q.data || '';
        if (data.startsWith('auth_ok:') || data.startsWith('auth_no:')) {
            const [action, token] = data.split(':');
            const status = action === 'auth_ok' ? 'confirmed' : 'rejected';

            await pool.query(
                `UPDATE auth_tokens SET status = $1, confirmed_at = NOW() WHERE token = $2 AND telegram_id = $3`,
                [status, token, q.from.id]
            );

            await bot.answerCallbackQuery(q.id, { text: status === 'confirmed' ? '✅ Вход подтверждён' : '❌ Вход отклонён' });
            await bot.editMessageText(
                status === 'confirmed'
                    ? '✅ Вход подтверждён. Можете вернуться в браузер.'
                    : '❌ Вход отклонён.',
                { chat_id: q.message.chat.id, message_id: q.message.message_id }
            );
        }
    } catch (e) {
        try { await bot.answerCallbackQuery(q.id, { text: 'Ошибка' }); } catch (_) {}
    }
});

// ===== /top =====
bot.onText(/\/top/, async (msg) => {
    const chatId = msg.chat.id;
    try {
        const result = await pool.query('SELECT telegram_id, username, coins FROM users ORDER BY coins DESC LIMIT 10');
        if (result.rows.length === 0) return bot.sendMessage(chatId, '🏆 Пока нет игроков');
        let text = '🏆 <b>Топ-10 игроков</b>\n\n';
        const medals = ['🥇', '🥈', '🥉'];
        result.rows.forEach((user, index) => {
            const place = index < 3 ? medals[index] : `${index + 1}.`;
            const name = user.username ? `@${user.username}` : `<code>${user.telegram_id}</code>`;
            text += `${place} ${name} — 🪙 <b>${user.coins}</b>\n`;
        });
        await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
    } catch (err) { bot.sendMessage(chatId, '❌ Ошибка'); }
});

// ===== /task =====
bot.onText(/\/task/, async (msg) => {
    await bot.sendMessage(msg.chat.id,
        '📋 <b>Доступные задания:</b>\n\n' +
        '📱 <b>Реклама в TikTok</b> — /task_tiktok (50 монет)\n' +
        '📸 <b>Сторис в Telegram</b> — /task_story (30 монет)\n' +
        '📝 <b>Пост о игре</b> — /task_post (40 монет)\n\n' +
        'Открой задания в Mini App, чтобы отправить скриншот.',
        { parse_mode: 'HTML' }
    );
});

// ===== Приём скриншотов =====
bot.on('photo', async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const ADMIN_ID = 1622322912;
    if (userId === ADMIN_ID) return;
    try {
        await bot.forwardMessage(ADMIN_ID, chatId, msg.message_id);
        await bot.sendMessage(ADMIN_ID,
            `📥 <b>Новая заявка на задание</b>\n👤 От: <code>${userId}</code> (${msg.from.first_name || 'Игрок'}${msg.from.username ? ', @' + msg.from.username : ''})`,
            { parse_mode: 'HTML' }
        );
        await bot.sendMessage(chatId, '✅ Скриншот получен! Проверим в течение 24 часов.');
    } catch (err) { await bot.sendMessage(chatId, '❌ Ошибка отправки'); }
});

// ===== /resetdaily =====
bot.onText(/\/resetdaily (\d+)/, async (msg, match) => {
    if (msg.from.id !== 1622322912) return bot.sendMessage(msg.chat.id, '❌ Нет прав');
    const targetId = parseInt(match[1]);
    if (isNaN(targetId)) return bot.sendMessage(msg.chat.id, '❌ Формат: /resetdaily ID');
    try {
        await pool.query('UPDATE users SET last_bonus = NULL WHERE telegram_id = $1', [targetId]);
        bot.sendMessage(msg.chat.id, `✅ Таймер сброшен для ${targetId}`);
    } catch (err) { bot.sendMessage(msg.chat.id, '❌ Ошибка БД'); }
});

module.exports = { bot, pool, setWebhook, createInvoiceLink };
