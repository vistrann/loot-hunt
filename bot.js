const TelegramBot = require('node-telegram-bot-api');

// Railway сам подставит сюда твой BOT_TOKEN
const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token);

// Этот обработчик нужен, чтобы Telegram понял: мы готовы принять оплату
bot.on('pre_checkout_query', async (query) => {
    try {
        await bot.answerPreCheckoutQuery(query.id, true);
        console.log('Оплата подтверждена для:', query.from.id);
    } catch (error) {
        console.error('Ошибка pre_checkout:', error);
        await bot.answerPreCheckoutQuery(query.id, false, { error_message: 'Ошибка' });
    }
});

// Этот обработчик ловит успешную оплату и начисляет монеты
bot.on('message', async (msg) => {
    if (msg.successful_payment) {
        const payment = msg.successful_payment;
        const payload = payment.invoice_payload; // Тут зашифровано, сколько монет дать
        const userId = msg.from.id;
        
        console.log(`Пользователь ${userId} оплатил. Payload: ${payload}`);

        // Здесь мы потом напишем код, который начислит монеты в базу.
        // Пока просто выводим в логи Railway, что оплата прошла.
    }
});

// Функция, чтобы сервер мог установить вебхук при запуске
async function setWebhook(url) {
    try {
        await bot.setWebHook(`${url}/bot-webhook`);
        console.log(`Вебхук установлен на: ${url}/bot-webhook`);
    } catch (error) {
        console.error('Ошибка установки вебхука:', error);
    }
}

module.exports = { bot, setWebhook };
