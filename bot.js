const TelegramBot = require('node-telegram-bot-api');
const { Pool } = require('pg');

const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token);

// Подключение к базе нужно и тут, чтобы начислять монеты
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Обработчик готовности принять оплату
bot.on('pre_checkout_query', async (query) => {
    try {
        await bot.answerPreCheckoutQuery(query.id, true);
    } catch (error) {
        console.error('Ошибка pre_checkout:', error);
        await bot.answerPreCheckoutQuery(query.id, false, { error_message: 'Ошибка' });
    }
});

// Обработчик успешной оплаты
bot.on('message', async (msg) => {
    if (msg.successful_payment) {
        const payment = msg.successful_payment;
        const payload = payment.invoice_payload; // В payload мы зашифруем количество монет
        const userId = msg.from.id;
        const coinsToAdd = parseInt(payload, 10); // Достаем число монет

        console.log(`Оплата получена! Юзер: ${userId}, Монет: ${coinsToAdd}`);

        try {
            // Начисляем монеты в базу данных
            await pool.query(
                `INSERT INTO users (telegram_id, coins) VALUES ($1, $2)
                 ON CONFLICT (telegram_id) 
                 DO UPDATE SET coins = users.coins + $2`,
                [userId, coinsToAdd]
            );
            console.log(`Монеты успешно начислены пользователю ${userId}`);
            
            // Отправляем сообщение в чат об успехе
            await bot.sendMessage(userId, `✅ Успешно пополнено на ${coinsToAdd} монет!`);
            
        } catch (err) {
            console.error('Ошибка при начислении монет:', err);
        }
    }
});

// Функция создания ссылки на оплату
async function createInvoiceLink(userId, coinsAmount) {
    // Цена в Stars = количеству монет (1 к 1)
    const starsPrice = coinsAmount; 

    try {
        const link = await bot.createInvoiceLink(
            `Покупка ${coinsAmount} монет`, 
            'Пополнение баланса для игры Охота за лутом', 
            String(coinsAmount), // payload (что придет в successful_payment)
            undefined, // provider_token (для Stars оставляем пустым)
            'XTR', // Валюта: Stars
            [{ label: `${coinsAmount} монет`, amount: starsPrice }] // amount в Stars
        );
        return link;
    } catch (err) {
        console.error('Ошибка создания счета:', err);
        throw err;
    }
}

async function setWebhook(url) {
    try {
        await bot.setWebHook(`${url}/bot-webhook`);
        console.log(`Вебхук установлен на: ${url}/bot-webhook`);
    } catch (error) {
        console.error('Ошибка установки вебхука:', error);
    }
}

// Экспортируем bot, pool и функцию для использования в server.js
// Команда для выдачи монет (только для админа)
bot.onText(/\/give (\d+) (\d+)/, async (msg, match) => {
    const ADMIN_ID = 123456789; // ⚠️ ЗАМЕНИТЕ НА ВАШ TELEGRAM ID!
    
    // Проверка: только админ может выдавать монеты
    if (msg.from.id !== 1622322912) {
        return bot.sendMessage(msg.chat.id, '❌ У вас нет прав для этой команды.');
    }

    const targetId = parseInt(match[1]); // Кому выдать (ID пользователя)
    const amount = parseInt(match[2]);   // Сколько монет

    if (isNaN(targetId) || isNaN(amount) || amount <= 0) {
        return bot.sendMessage(msg.chat.id, '❌ Неверный формат. Используйте: /give ID СУММА');
    }

    try {
        await pool.query(
            `INSERT INTO users (telegram_id, coins) VALUES ($1, $2)
             ON CONFLICT (telegram_id) 
             DO UPDATE SET coins = users.coins + $2`,
            [targetId, amount]
        );
        
        bot.sendMessage(msg.chat.id, `✅ Успешно начислено ${amount} монет пользователю с ID ${targetId}`);
    } catch (err) {
        console.error('Ошибка при выдаче монет:', err);
        bot.sendMessage(msg.chat.id, '❌ Ошибка базы данных. Попробуйте позже.');
    }
});
// Обработчик команды /start
bot.onText(/\/start(.*)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const firstName = msg.from.first_name || 'Игрок';
    const payload = match[1] ? match[1].trim() : '';

    // Если пришли по кнопке задания TikTok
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

    // Обычное приветствие
    const text = `
🎁 <b>Добро пожаловать в «Охоту за лутом»!</b>

Привет, <b>${firstName}</b>! 👋

Здесь ты можешь открывать кейсы и выбивать редкие подарки:
🧸 Обычные · 💎 Редкие · 🔮 Эпические · 👑 Легендарные

Нажми кнопку ниже, чтобы начать игру!
    `;

    const options = {
        parse_mode: 'HTML',
        reply_markup: {
            inline_keyboard: [
                [
                    {
                        text: '🎮 Играть',
                        web_app: { url: 'https://loot-hunt-production.up.railway.app/' }
                    }
                ]
            ]
        }
    };

    try {
        await bot.sendMessage(chatId, text, options);
    } catch (err) {
        console.error('Ошибка отправки приветствия:', err);
    }
});

    // Обычное приветствие
    const text = `
🎁 <b>Добро пожаловать в «Охоту за лутом»!</b>

Привет, <b>${firstName}</b>! 👋

Здесь ты можешь открывать кейсы и выбивать редкие подарки:
🧸 Обычные · 💎 Редкие · 🔮 Эпические · 👑 Легендарные

Нажми кнопку ниже, чтобы начать игру!
    `;

    const options = {
        parse_mode: 'HTML',
        reply_markup: {
            inline_keyboard: [
                [
                    {
                        text: '🎮 Играть',
                        web_app: { url: 'https://loot-hunt-production.up.railway.app/' }
                    }
                ]
            ]
        }
    };

    try {
        await bot.sendMessage(chatId, text, options);
    } catch (err) {
        console.error('Ошибка отправки приветствия:', err);
    }
});
    
// Команда /top — топ-10 игроков по монетам
bot.onText(/\/top/, async (msg) => {
    const chatId = msg.chat.id;

    try {
        // Получаем топ-10 игроков, сортируем по убыванию монет
        const result = await pool.query(
            'SELECT telegram_id, coins FROM users ORDER BY coins DESC LIMIT 10'
        );

        if (result.rows.length === 0) {
            return bot.sendMessage(chatId, '🏆 Пока нет игроков в топе. Стань первым!');
        }

        // Формируем красивый список
        let text = '🏆 <b>Топ-10 игроков «Охоты за лутом»</b>\n\n';
        
        const medals = ['🥇', '🥈', '🥉'];
        
        result.rows.forEach((user, index) => {
            const place = index < 3 ? medals[index] : `${index + 1}.`;
            const name = user.telegram_id; // Показываем ID (можно заменить на имя, если хранить)
            text += `${place} ID: <code>${name}</code> — 🪙 <b>${user.coins}</b>\n`;
        });

        text += '\n💡 Крути кейсы и поднимайся в топ!';

        await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
    } catch (err) {
        console.error('Ошибка в /top:', err);
        bot.sendMessage(chatId, '❌ Не удалось загрузить топ. Попробуйте позже.');
    }
});

// Команда /task — приём скриншотов для задания TikTok
bot.onText(/\/task/, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;

    await bot.sendMessage(chatId, 
        '📱 <b>Задание: Реклама в TikTok</b>\n\n' +
        'Сними видео, выложи в TikTok, укажи @LootHunt_123_bot в описании и набери 100+ просмотров.\n\n' +
        '📸 <b>Пришли скриншот статистики прямо в этот чат</b>, и мы проверим его в течение 24 часов.\n\n' +
        '<i>После проверки тебе начислится 50 монет.</i>',
        { parse_mode: 'HTML' }
    );
});

// Приём фото (скриншотов) и пересылка админу
bot.on('photo', async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const ADMIN_ID = 1622322912; // ⚠️ Твой ID

    // Если фото прислал админ — игнорируем
    if (userId === ADMIN_ID) return;

    // Пересылаем фото админу с подписью
    try {
        await bot.forwardMessage(ADMIN_ID, chatId, msg.message_id);
        await bot.sendMessage(ADMIN_ID, 
            `📥 <b>Новая заявка на задание TikTok</b>\n` +
            `👤 От: <code>${userId}</code> (${msg.from.first_name || 'Игрок'})\n\n` +
            `Проверь скриншот и начисли 50 монет через админ-панель.`,
            { parse_mode: 'HTML' }
        );
        
        await bot.sendMessage(chatId, '✅ Скриншот получен! Мы проверим его и начислим монеты.');
    } catch (err) {
        console.error('Ошибка пересылки скриншота:', err);
        await bot.sendMessage(chatId, '❌ Ошибка отправки. Попробуйте позже.');
    }
});

module.exports = { bot, pool, setWebhook, createInvoiceLink };
