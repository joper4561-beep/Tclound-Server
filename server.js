
import express from 'express';
import pg from 'pg';
import crypto from 'node:crypto';

const app = express();
const { Pool } = pg;

const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;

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
  `);

  console.log('Database tables are ready');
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
        title: `${amount} T-clound`,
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

// Проверка работы сервера
app.get('/', (req, res) => {
  res.send('Tclound payment server is running');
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

// Создание счёта Telegram Stars
app.post('/api/invoice', auth, async (req, res) => {
  try {
    const sku = String(req.body?.sku || '');
    const product = getProduct(sku);

    if (!product) {
      return res.status(400).json({
        error: 'Unknown product'
      });
    }

    const userId = req.telegramUser.id;
    const payload = `tclound_${crypto.randomUUID()}`;

    await pool.query(
      `INSERT INTO invoices
       (payload, user_id, sku, amount)
       VALUES ($1, $2, $3, $4)`,
      [payload, userId, sku, product.amount]
    );

    const url = await telegram('createInvoiceLink', {
      title: product.title,
      description: 'Покупка игрового предмета T-clound',
      payload,
      provider_token: '',
      currency: 'XTR',
      prices: [
        {
          label: product.title,
          amount: product.amount
        }
      ]
    });

    console.log('INVOICE CREATED:', sku, 'User:', userId);

    res.json({ url });

  } catch (error) {
    console.error('Invoice error:', error.message);

    res.status(500).json({
      error: 'Could not create invoice'
    });
  }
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

    if (message && command === '/paysupport') {
      await telegram('sendMessage', {
        chat_id: message.chat.id,
        text:
          'Поддержка платежей Cloud T-clound\n\n' +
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
                  url: 'https://joper4561-beep.github.io/Tclound/'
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

    // Проверка оплаты перед подтверждением
    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;

      const result = await pool.query(
        `SELECT user_id, amount
         FROM invoices
         WHERE payload = $1`,
        [q.invoice_payload]
      );

      const invoice = result.rows[0];

      const valid =
        invoice &&
        String(invoice.user_id) === String(q.from.id) &&
        q.currency === 'XTR' &&
        Number(q.total_amount) === Number(invoice.amount);

      await telegram('answerPreCheckoutQuery', {
        pre_checkout_query_id: q.id,
        ok: Boolean(valid),
        ...(valid
          ? {}
          : {
              error_message: 'Счёт недействителен. Создайте новый.'
            })
      });

      console.log('PRE CHECKOUT:', valid ? 'approved' : 'rejected');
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
      console.log(`Tclound server listening on ${port}`);
    });

  } catch (error) {
    console.error('Server startup error:', error);
    process.exit(1);
  }
}

startServer();
