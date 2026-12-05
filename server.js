
import express from 'express';
import pg from 'pg';
import crypto from 'node:crypto';

const app = express();
const { Pool } = pg;

const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;

const ADMIN_IDS = new Set(
  String(process.env.ADMIN_IDS || '8696305670')
    .split(',')
    .map(id => id.trim())
    .filter(id => /^\d+$/.test(id))
);
const adminCreditSessions = new Map();
const isAdmin = userId => ADMIN_IDS.has(String(userId));

if (!BOT_TOKEN || !WEBHOOK_SECRET || !DATABASE_URL) {
  throw new Error(
    'Missing DATABASE_URL, BOT_TOKEN or WEBHOOK_SECRET in environment variables'
  );
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Запросы с Telegram Mini App
app.use((req, res, next) => {
  console.log('REQUEST:', req.method, req.path);
  next();
});

// CORS
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, X-Init-Data'
  );

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});

app.use(express.json({ limit: '1mb' }));

// Создание таблиц базы данных
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invoices (
      payload TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      sku TEXT NOT NULL,
      amount INTEGER NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS payments (
      charge_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      user_id BIGINT NOT NULL,
      sku TEXT NOT NULL,
      amount INTEGER NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS grants (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      sku TEXT NOT NULL,
      delivered_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS developer_credits (
      user_id BIGINT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS developer_server_credits (
      user_id BIGINT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS promo_redemptions (
      user_id BIGINT NOT NULL,
      code TEXT NOT NULL,
      redeemed_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, code)
    );

    CREATE TABLE IF NOT EXISTS users (
      user_id BIGINT PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      last_name TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS admin_actions (
      id BIGSERIAL PRIMARY KEY,
      admin_id BIGINT NOT NULL,
      target_user_id BIGINT NOT NULL,
      action TEXT NOT NULL,
      amount INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  console.log('Database tables are ready');
}

// Запоминаем пользователей, которые открывали бота или Mini App.
async function rememberUser(user) {
  if (!user?.id) return;

  await pool.query(
    "INSERT INTO users (user_id, username, first_name, last_name) " +
    "VALUES ($1, $2, $3, $4) " +
    "ON CONFLICT (user_id) DO UPDATE SET " +
    "username = EXCLUDED.username, first_name = EXCLUDED.first_name, " +
    "last_name = EXCLUDED.last_name, last_seen_at = NOW()",
    [user.id, user.username || null, user.first_name || null, user.last_name || null]
  );
}

// Проверка подлинности данных Telegram
function verifyInitData(initData) {
  if (!initData) {
    throw new Error('Missing Telegram initData');
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');

  if (!hash) {
    throw new Error('Missing Telegram hash');
  }

  params.delete('hash');

  const authDate = Number(params.get('auth_date'));

  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    throw new Error('Expired Telegram data');
  }

  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(BOT_TOKEN)
    .digest();

  const expected = crypto
    .createHmac('sha256', secretKey)
    .update(checkString)
    .digest('hex');

  const receivedBuffer = Buffer.from(hash, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');

  if (
    receivedBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  ) {
    throw new Error('Invalid Telegram data');
  }

  const user = JSON.parse(params.get('user') || '{}');

  if (!user.id) {
    throw new Error('Telegram user not found');
  }

  return user;
}

// Авторизация пользователя
function auth(req, res, next) {
  try {
    req.telegramUser = verifyInitData(req.get('X-Init-Data'));
    next();
  } catch (error) {
    console.error('AUTH ERROR:', error.message);

    res.status(401).json({
      error: 'Telegram authorization failed'
    });
  }
}

// Список товаров и цены в Telegram Stars
function getProduct(sku) {
  if (sku === 'p1') {
    return { title: 'Пакет Старт', amount: 50 };
  }

  if (sku === 'p2') {
    return { title: 'Пакет Профи', amount: 250 };
  }

  if (sku === 'x2') {
    return { title: 'Ускорение ×2', amount: 100 };
  }

  if (sku === 'sv3') {
    return {
      title: 'Сервер 4 vCPU / 6 GB',
      amount: 400
    };
  }

  if (sku === 'fs') {
    return { title: 'Первый сервер', amount: 200 };
  }

  if (sku === 'dc') {
    return { title: 'Дешифратор', amount: 200 };
  }

  // Пользовательское пополнение: rs1 — rs1000
  const custom = /^rs([1-9]\d{0,3})$/.exec(sku);

  if (custom) {
    const amount = Number(custom[1]);

    if (amount <= 1000) {
      return {
        title: `${amount} Ton`,
        amount: amount * 25
      };
    }
  }

  return null;
}

// Запросы к Telegram Bot API
async function telegram(method, body) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    }
  );

  const data = await response.json();

  if (!data.ok) {
    throw new Error(data.description || 'Telegram API error');
  }

  return data.result;
}

function adminKeyboard() {
  return {
    keyboard: [
      [
        { text: '📊 Статистика' },
        { text: '👥 Пользователи' }
      ],
      [
        { text: '💳 Платежи' },
        { text: '🎁 Начисления' }
      ],
      [
        { text: '➕ Начислить Ton' }
      ],
      [
        { text: '🔄 Обновить меню' }
      ]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

async function sendAdminPanel(chatId, messageId = null, text = '🔐 Админ-панель Ton\nВыбери раздел:') {
  await telegram('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: adminKeyboard()
  });
}

async function adminStatsText() {
  const result = await pool.query(
    "SELECT " +
    "(SELECT COUNT(*) FROM users) AS users, " +
    "(SELECT COUNT(*) FROM payments) AS payments, " +
    "(SELECT COALESCE(SUM(amount), 0) FROM payments) AS stars, " +
    "(SELECT COUNT(*) FROM payments WHERE created_at >= date_trunc('day', NOW())) AS today_payments, " +
    "(SELECT COUNT(*) FROM grants WHERE delivered_at IS NULL) AS pending_grants"
  );
  const row = result.rows[0];
  return [
    '📊 Статистика Ton',
    '',
    'Пользователей в базе: ' + row.users,
    'Всего успешных платежей: ' + row.payments,
    'Получено Stars: ' + row.stars,
    'Платежей сегодня: ' + row.today_payments,
    'Ожидают выдачи в Mini App: ' + row.pending_grants
  ].join('\n');
}

async function adminUsersText() {
  const result = await pool.query(
    'SELECT user_id, username, first_name, last_name, last_seen_at ' +
    'FROM users ORDER BY last_seen_at DESC LIMIT 10'
  );
  if (!result.rows.length) {
    return '👥 Пользователи пока не появились в базе.\n\n' +
      'Они будут учитываться после запуска бота или синхронизации Mini App.';
  }

  return '👥 Последние активные пользователи:\n\n' + result.rows.map((u, i) => {
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Без имени';
    const username = u.username ? ' (@' + u.username + ')' : '';
    return (i + 1) + '. ' + name + username +
      '\nID: ' + u.user_id +
      '\nПоследняя активность: ' + new Date(u.last_seen_at).toLocaleString('ru-RU');
  }).join('\n\n');
}

async function adminPaymentsText() {
  const result = await pool.query(
    'SELECT user_id, sku, amount, created_at FROM payments ' +
    'ORDER BY created_at DESC LIMIT 10'
  );
  if (!result.rows.length) return '💳 Успешных платежей пока нет.';

  return '💳 Последние 10 успешных платежей:\n\n' + result.rows.map((p, i) =>
    (i + 1) + '. ' + p.sku + ' — ' + p.amount + ' ⭐' +
    '\nПользователь: ' + p.user_id +
    '\n' + new Date(p.created_at).toLocaleString('ru-RU')
  ).join('\n\n');
}

async function adminGrantsText() {
  const result = await pool.query(
    'SELECT user_id, sku, delivered_at, id FROM grants ORDER BY id DESC LIMIT 10'
  );
  if (!result.rows.length) return '🎁 Начислений пока нет.';

  return '🎁 Последние начисления:\n\n' + result.rows.map((g, i) =>
    (i + 1) + '. ' + g.sku +
    '\nПользователь: ' + g.user_id +
    '\nСтатус: ' + (g.delivered_at ? 'выдано в Mini App' : 'ожидает синхронизации')
  ).join('\n\n');
}

async function handleAdminMenuMessage(message) {
  const text = String(message.text || '').trim();
  const chatId = message.chat.id;

  const actions = {
    '📊 Статистика': adminStatsText,
    '👥 Пользователи': adminUsersText,
    '💳 Платежи': adminPaymentsText,
    '🎁 Начисления': adminGrantsText
  };

  if (text === '➕ Начислить Ton') {
    adminCreditSessions.set(String(chatId), true);
    await telegram('sendMessage', {
      chat_id: chatId,
      text:
        '➕ Начисление Ton\\n\\n' +
        'Отправь одним сообщением Telegram ID пользователя и целое число Ton через пробел.\\n' +
        'Пример: 123456789 50\\n\\n' +
        'Можно начислить от 1 до 1000 Ton. Для отмены отправь /cancel.',
      reply_markup: adminKeyboard()
    });
    return true;
  }

  if (text === '🔄 Обновить меню') {
    adminCreditSessions.delete(String(chatId));
    await sendAdminPanel(chatId);
    return true;
  }

  const action = actions[text];
  if (!action) return false;

  adminCreditSessions.delete(String(chatId));
  try {
    const report = await action();
    await telegram('sendMessage', {
      chat_id: chatId,
      text: report,
      reply_markup: adminKeyboard()
    });
  } catch (error) {
    console.error('Admin menu action error:', error.message);
    await telegram('sendMessage', {
      chat_id: chatId,
      text: 'Не удалось загрузить раздел. Нажми «🔄 Обновить меню» и попробуй ещё раз.',
      reply_markup: adminKeyboard()
    });
  }

  return true;
}

async function handleAdminCallback(query) {
  const adminId = query.from?.id;
  if (!isAdmin(adminId)) {
    await telegram('answerCallbackQuery', {
      callback_query_id: query.id,
      text: 'Нет доступа к админ-панели',
      show_alert: true
    });
    return;
  }

  const action = String(query.data || '').slice(4);
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  if (!chatId || !messageId) return;
  if (action === 'home') adminCreditSessions.delete(String(chatId));

  await telegram('answerCallbackQuery', { callback_query_id: query.id });

  if (action === 'credit') {
    adminCreditSessions.set(String(chatId), true);
    await telegram('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text:
        '➕ Начисление Ton\n\n' +
        'Отправь одним сообщением Telegram ID пользователя и целое число Ton через пробел.\n' +
        'Пример: 123456789 50\n\n' +
        'Можно начислить от 1 до 1000 Ton. Для отмены отправь /cancel.',
      reply_markup: {
        inline_keyboard: [[{ text: '↩️ В админ-панель', callback_data: 'adm:home' }]]
      }
    });
    return;
  }

  let text;
  try {
    if (action === 'stats') text = await adminStatsText();
    else if (action === 'users') text = await adminUsersText();
    else if (action === 'payments') text = await adminPaymentsText();
    else if (action === 'grants') text = await adminGrantsText();
    else text = '🔐 Админ-панель Ton\nВыбери раздел:';

    await telegram('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      reply_markup: adminKeyboard()
    });
  } catch (error) {
    console.error('Admin panel error:', error.message);
    await telegram('sendMessage', {
      chat_id: chatId,
      text: 'Не удалось загрузить раздел админ-панели. Попробуй ещё раз.',
      reply_markup: adminKeyboard()
    });
  }
}

async function handleAdminCreditMessage(message) {
  const chatId = String(message.chat.id);
  if (!adminCreditSessions.has(chatId)) return false;

  const input = String(message.text || '').trim();
  if (input === '/cancel') {
    adminCreditSessions.delete(chatId);
    await telegram('sendMessage', {
      chat_id: message.chat.id,
      text: 'Начисление отменено.',
      reply_markup: adminKeyboard()
    });
    return true;
  }

  const match = /^(\d{5,20})[\s,;]+(\d{1,4})$/.exec(input);
  if (!match) {
    await telegram('sendMessage', {
      chat_id: message.chat.id,
      text: 'Формат неверный. Отправь: TELEGRAM_ID СУММА (например: 123456789 50) или /cancel.'
    });
    return true;
  }

  const targetId = match[1];
  const amount = Number(match[2]);
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000) {
    await telegram('sendMessage', {
      chat_id: message.chat.id,
      text: 'Сумма должна быть целым числом от 1 до 1000 Ton.'
    });
    return true;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO grants (user_id, sku) VALUES ($1, $2)',
      [targetId, 'rs' + amount]
    );
    await client.query(
      "INSERT INTO admin_actions (admin_id, target_user_id, action, amount) " +
      "VALUES ($1, $2, 'credit', $3)",
      [message.from.id, targetId, amount]
    );
    await client.query('COMMIT');

    adminCreditSessions.delete(chatId);
    await telegram('sendMessage', {
      chat_id: message.chat.id,
      text:
        '✅ Начисление создано.\n\n' +
        'Пользователь: ' + targetId + '\n' +
        'Сумма: +' + amount + ' Ton\n\n' +
        'Баланс появится у пользователя после следующей синхронизации Mini App.',
      reply_markup: adminKeyboard()
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Admin credit error:', error.message);
    await telegram('sendMessage', {
      chat_id: message.chat.id,
      text: 'Не удалось создать начисление. Попробуй ещё раз или отправь /cancel.'
    });
  } finally {
    client.release();
  }

  return true;
}

// Проверка работы сервера
app.get('/', (req, res) => {
  res.send('Ton payment server is running');
});

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected' });
  } catch (error) {
    console.error('Health check error:', error.message);
    res.status(500).json({ ok: false });
  }
});

// Новые счета Telegram Stars отключены.
app.post('/api/invoice', auth, (req, res) => {
  res.status(410).json({ error: 'Payments are disabled' });
});

// Webhook Telegram: команды и обработка оплаты
app.post('/telegram/webhook', async (req, res) => {
  if (
    req.get('X-Telegram-Bot-Api-Secret-Token') !== WEBHOOK_SECRET
  ) {
    console.error('WEBHOOK ERROR: Invalid secret');
    return res.sendStatus(403);
  }

  res.sendStatus(200);

  try {
    const update = req.body;

    // Команда /start
    const message = update.message;
    const command = message?.text
      ?.trim()
      .split(/\s+/)[0]
      ?.split('@')[0];

    if (message?.from) await rememberUser(message.from);

    if (message && command === '/resetall') {
      if (!isAdmin(message.from.id)) {
        await telegram('sendMessage', {
          chat_id: message.chat.id,
          text: '⛔ Эта команда доступна только администрации.'
        });
        return;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const deletedGrants = await client.query('DELETE FROM grants');
        const deletedPromos = await client.query('DELETE FROM promo_redemptions');

        // Не позволяем одноразовому бонусу разработчика выдаться повторно после сброса.
        await client.query(
          'INSERT INTO developer_credits (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
          ['8696305670']
        );
        await client.query(
          'INSERT INTO developer_server_credits (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
          ['8696305670']
        );

        await client.query(
          "INSERT INTO admin_actions (admin_id, target_user_id, action, amount) VALUES ($1, 0, 'reset_all_progress', NULL)",
          [message.from.id]
        );

        await client.query('COMMIT');

        await telegram('sendMessage', {
          chat_id: message.chat.id,
          text:
            '✅ Сброс игрового прогресса выполнен для всех пользователей.\\n\\n' +
            'При следующем открытии игры у всех будет новый старт: 0 Ton и один бесплатный Shared-0.\\n' +
            'Баланс, серверы, модули, ключи, бонусы, промокоды и игровая история сброшены.\\n\\n' +
            'Список пользователей и история платежей сохранены.'
        });

        console.log(
          'ADMIN RESET ALL PROGRESS:',
          message.from.id,
          'grants deleted:',
          deletedGrants.rowCount,
          'promo redemptions deleted:',
          deletedPromos.rowCount
        );
      } catch (error) {
        await client.query('ROLLBACK');
        console.error('Admin reset error:', error.message);
        await telegram('sendMessage', {
          chat_id: message.chat.id,
          text: '❌ Не удалось выполнить сброс. Игровые данные не были частично очищены.'
        });
      } finally {
        client.release();
      }

      return;
    }

    if (update.callback_query && String(update.callback_query.data || '').startsWith('adm:')) {
      await handleAdminCallback(update.callback_query);
      return;
    }

    if (message && command === '/admin') {
      if (!isAdmin(message.from.id)) {
        await telegram('sendMessage', {
          chat_id: message.chat.id,
          text: '⛔ Эта команда доступна только администрации.'
        });
        return;
      }
      adminCreditSessions.delete(String(message.chat.id));
      await sendAdminPanel(message.chat.id);
      console.log('ADMIN PANEL OPENED:', message.from.id);
      return;
    }

    if (message && isAdmin(message.from?.id) && await handleAdminMenuMessage(message)) {
      return;
    }

    if (message && isAdmin(message.from?.id) && await handleAdminCreditMessage(message)) {
      return;
    }

    if (message && command === '/paysupport') {
      await telegram('sendMessage', {
        chat_id: message.chat.id,
        text:
          'Поддержка платежей Cloud Ton\n\n' +
          'Если Telegram Stars списались, а покупка не появилась, напишите @TCloundSupport. Укажите ваш Telegram ID: ' +
          message.from.id +
          ', название покупки, примерное время и приложите чек Telegram.\n\n' +
          'Не отправляйте пароль, коды входа, данные банковской карты или seed-фразу кошелька. Запрос будет проверен службой поддержки.',
        reply_markup: {
          inline_keyboard: [[
            {
              text: 'Написать в поддержку',
              url: 'https://t.me/TCloundSupport'
            }
          ]]
        }
      });

      console.log('PAYMENT SUPPORT REQUEST:', message.from?.id);
      return;
    }

    if (message && command === '/start') {
      await telegram('sendMessage', {
        chat_id: message.chat.id,
        text:
          'Добро пожаловать в @BotCloundBot\n\n' +
          'Чтобы начать игру, нажми Open',
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: 'Open',
                web_app: {
                  url: 'https://joper4561-beep.github.io/Tclound/?v=20261205-starter030'
                }
              }
            ],
            [
              {
                text: 'Канал @TClound',
                url: 'https://t.me/TClound'
              }
            ]
          ]
        }
      });

      console.log('START MESSAGE SENT:', message.from?.id);
      return;
    }

    // Запрещаем подтверждать новые платежи, включая ранее созданные ссылки на оплату.
    if (update.pre_checkout_query) {
      await telegram('answerPreCheckoutQuery', {
        pre_checkout_query_id: update.pre_checkout_query.id,
        ok: false,
        error_message: 'Оплата отключена.'
      });
      console.log('PRE CHECKOUT: rejected (payments disabled)');
      return;
    }

    // Успешная оплата
    if (update.message?.successful_payment) {
      const payment = update.message.successful_payment;
      const userId = update.message.from.id;

      const result = await pool.query(
        `SELECT user_id, sku, amount
         FROM invoices
         WHERE payload = $1`,
        [payment.invoice_payload]
      );

      const invoice = result.rows[0];

      if (
        !invoice ||
        String(invoice.user_id) !== String(userId) ||
        payment.currency !== 'XTR' ||
        Number(payment.total_amount) !== Number(invoice.amount)
      ) {
        console.error('Payment did not match invoice');
        return;
      }

      const client = await pool.connect();

      try {
        await client.query('BEGIN');

        const saved = await client.query(
          `INSERT INTO payments
           (charge_id, payload, user_id, sku, amount)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (charge_id) DO NOTHING
           RETURNING charge_id`,
          [
            payment.telegram_payment_charge_id,
            payment.invoice_payload,
            userId,
            invoice.sku,
            invoice.amount
          ]
        );

        if (saved.rowCount > 0) {
          await client.query(
            `INSERT INTO grants (user_id, sku)
             VALUES ($1, $2)`,
            [userId, invoice.sku]
          );
        }

        await client.query('COMMIT');

        console.log('PAYMENT SUCCESS:', invoice.sku, 'User:', userId);

      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }

  } catch (error) {
    console.error('Webhook processing error:', error.message);
  }
});

// Активация промокода BONUSTON: один раз на пользователя, до конца 5 декабря 2026 года по времени Вены.
app.post('/api/promo', auth, async (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();

  if (code !== 'BONUSTON') {
    return res.status(404).json({ error: 'Promo code not found' });
  }

  // Полночь 6 декабря в Вене — окончание срока действия 5 декабря включительно.
  if (Date.now() >= new Date('2026-12-06T00:00:00+01:00').getTime()) {
    return res.status(410).json({ error: 'Promo code expired' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const redeemed = await client.query(
      `INSERT INTO promo_redemptions (user_id, code)
       VALUES ($1, $2)
       ON CONFLICT (user_id, code) DO NOTHING
       RETURNING user_id`,
      [req.telegramUser.id, code]
    );

    if (redeemed.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Promo code already used' });
    }

    await client.query(
      `INSERT INTO grants (user_id, sku)
       VALUES ($1, 'promo_bonuston')`,
      [req.telegramUser.id]
    );

    await client.query('COMMIT');
    return res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Promo redemption error:', error.message);
    return res.status(500).json({ error: 'Could not redeem promo code' });
  } finally {
    client.release();
  }
});

// Синхронизация покупок с приложением
app.post('/api/sync', auth, async (req, res) => {
  try {
    await rememberUser(req.telegramUser);
  } catch (error) {
    console.error('User tracking error:', error.message);
    return res.status(500).json({ error: 'Could not register user' });
  }
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Одноразовый бонус разработчику. Telegram ID проверяется по подписанным initData.
    if (String(req.telegramUser.id) === '8696305670') {
      const credit = await client.query(
        `INSERT INTO developer_credits (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id`,
        [req.telegramUser.id]
      );

      if (credit.rowCount > 0) {
        await client.query(
          `INSERT INTO grants (user_id, sku)
           VALUES ($1, 'dev1111')`,
          [req.telegramUser.id]
        );
      }

      // Одноразовая выдача первого сервера разработчику (эквивалент покупки за 200 Stars).
      const serverCredit = await client.query(
        `INSERT INTO developer_server_credits (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id`,
        [req.telegramUser.id]
      );

      if (serverCredit.rowCount > 0) {
        await client.query(
          `INSERT INTO grants (user_id, sku)
           VALUES ($1, 'fs')`,
          [req.telegramUser.id]
        );
      }
    }

    const result = await client.query(
      `SELECT id, sku
       FROM grants
       WHERE user_id = $1
         AND delivered_at IS NULL
       ORDER BY id
       FOR UPDATE`,
      [req.telegramUser.id]
    );

    const ids = result.rows.map(row => row.id);

    if (ids.length > 0) {
      await client.query(
        `UPDATE grants
         SET delivered_at = NOW()
         WHERE id = ANY($1::bigint[])`,
        [ids]
      );
    }

    await client.query('COMMIT');

    res.json({
      grants: result.rows.map(row => row.sku),
      friends: [],
      incoming: []
    });

  } catch (error) {
    await client.query('ROLLBACK');

    console.error('Sync error:', error.message);

    res.status(500).json({
      error: 'Sync failed'
    });

  } finally {
    client.release();
  }
});

// Запуск сервера
const port = process.env.PORT || 3000;

async function startServer() {
  try {
    await initDb();

    app.listen(port, () => {
      console.log(`Ton server listening on ${port}`);
    });

  } catch (error) {
    console.error('Server startup error:', error);
    process.exit(1);
  }
}

startServer();
