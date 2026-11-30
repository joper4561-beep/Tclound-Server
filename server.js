
import express from 'express';
import pg from 'pg';
import crypto from 'node:crypto';

const app = express();
const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

if (!BOT_TOKEN || !WEBHOOK_SECRET || !process.env.DATABASE_URL) {
  throw new Error('Missing DATABASE_URL, BOT_TOKEN or WEBHOOK_SECRET');
}

// Разрешаем запросы Mini App к API с другого домена.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Init-Data');

  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json());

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
  `);
}

function verifyInitData(initData) {
  if (!initData) throw new Error('Missing Telegram initData');

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) throw new Error('Missing hash');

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

  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expected, 'hex');

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('Invalid Telegram data');
  }

  const user = JSON.parse(params.get('user') || '{}');
  if (!user.id) throw new Error('Telegram user not found');

  return user;
}

function auth(req, res, next) {
  try {
    req.telegramUser = verifyInitData(req.get('X-Init-Data'));
    next();
  } catch {
    res.status(401).json({ error: 'Telegram authorization failed' });
  }
}

function getProduct(sku) {
  if (sku === 'p1') return { title: 'Пакет Старт', amount: 50 };
  if (sku === 'p2') return { title: 'Пакет Профи', amount: 250 };
  if (sku === 'x2') return { title: 'Ускорение ×2', amount: 100 };
  if (sku === 'sv3') return { title: 'Сервер 4 vCPU / 6 GB', amount: 400 };
  if (sku === 'fs') return { title: 'Первый сервер', amount: 200 };
  if (sku === 'dc') return { title: 'Дешифратор', amount: 145 };

  const custom = /^rs([1-9]\d{0,3})$/.exec(sku);
  if (custom) {
    const n = Number(custom[1]);
    if (n <= 1000) return { title: `${n} T-clound`, amount: n * 10 };
  }

  return null;
}

async function telegram(method, body) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }
  );

  const data = await response.json();
  if (!data.ok) throw new Error(data.description || 'Telegram API error');
  return data.result;
}

app.get('/', (req, res) => {
  res.send('Tclound payment server is running');
});

app.post('/api/invoice', auth, async (req, res) => {
  try {
    const sku = String(req.body?.sku || '');
    const product = getProduct(sku);

    if (!product) {
      return res.status(400).json({ error: 'Unknown product' });
    }

    const userId = req.telegramUser.id;
    const payload = `tclound_${crypto.randomUUID()}`;

    await pool.query(
      `INSERT INTO invoices (payload, user_id, sku, amount)
       VALUES ($1, $2, $3, $4)`,
      [payload, userId, sku, product.amount]
    );

    const url = await telegram('createInvoiceLink', {
      title: product.title,
      description: 'Покупка игрового предмета T-clound',
      payload,
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: product.title, amount: product.amount }]
    });

    res.json({ url });
  } catch (error) {
    console.error('Invoice error:', error.message);
    res.status(500).json({ error: 'Could not create invoice' });
  }
});

app.post('/telegram/webhook', async (req, res) => {
  if (req.get('X-Telegram-Bot-Api-Secret-Token') !== WEBHOOK_SECRET) {
    return res.sendStatus(403);
  }

  res.sendStatus(200);

  try {
    const update = req.body;

    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;

      const result = await pool.query(
        `SELECT user_id, amount FROM invoices WHERE payload = $1`,
        [q.invoice_payload]
      );

      const invoice = result.rows[0];
      const valid = invoice &&
        String(invoice.user_id) === String(q.from.id) &&
        q.currency === 'XTR' &&
        Number(q.total_amount) === Number(invoice.amount);

      await telegram('answerPreCheckoutQuery', {
        pre_checkout_query_id: q.id,
        ok: Boolean(valid),
        ...(valid ? {} : {
          error_message: 'Счёт недействителен. Создайте новый.'
        })
      });
    }

    if (update.message?.successful_payment) {
      const payment = update.message.successful_payment;
      const userId = update.message.from.id;

      const result = await pool.query(
        `SELECT user_id, sku, amount FROM invoices WHERE payload = $1`,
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
          `INSERT INTO payments (charge_id, payload, user_id, sku, amount)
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
            `INSERT INTO grants (user_id, sku) VALUES ($1, $2)`,
            [userId, invoice.sku]
          );
        }

        await client.query('COMMIT');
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

app.post('/api/sync', auth, async (req, res) => {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const result = await client.query(
      `SELECT id, sku FROM grants
       WHERE user_id = $1 AND delivered_at IS NULL
       ORDER BY id
       FOR UPDATE`,
      [req.telegramUser.id]
    );

    const ids = result.rows.map(row => row.id);

    if (ids.length) {
      await client.query(
        `UPDATE grants SET delivered_at = NOW()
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
    res.status(500).json({ error: 'Sync failed' });
  } finally {
    client.release();
  }
});

const port = process.env.PORT || 3000;

initDb().then(() => {
  app.listen(port, () => {
    console.log(`Tclound server listening on ${port}`);
  });
}).catch(error => {
  console.error('Database startup error:', error);
  process.exit(1);
});
