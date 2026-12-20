import "dotenv/config";

export const env = {
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
  telegramAllowedUserId: process.env.TELEGRAM_ALLOWED_USER_ID,
};
