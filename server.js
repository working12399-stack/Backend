require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();

// Restrict browser requests to your frontend origin (e.g. GitHub Pages or Render Static Site)
app.use(
  cors({
    origin: process.env.ALLOWED_ORIGIN || true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// --- In-memory demo store (replace with PostgreSQL/MySQL before real money) ---
const db = {
  users: {
    player_001: { balance: 1000, held: 0 },
  },
  orders: new Map(),   // order_id -> { userId, amount, status }
  payouts: new Map(),  // payout_id -> { userId, amount, destination, status }
  events: new Set(),   // processed event_ids for idempotency
};

// --- 1. Webhook route MUST come BEFORE express.json() to keep raw bytes ---
app.post(
  '/webhooks/novapay',
  express.raw({ type: 'application/json' }),
  (req, res) => {
    const signatureHeader = req.get('x-novapay-signature') || '';
    const timestampHeader = req.get('x-novapay-timestamp') || '';
    const rawBody = req.body; // Buffer

    if (!Buffer.isBuffer(rawBody) || !verifySignature(rawBody, timestampHeader, signatureHeader)) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }

    const eventId = event.event_id;
    if (!eventId) {
      return res.status(400).json({ error: 'Missing event_id' });
    }

    // Idempotency guard: ignore duplicate webhook deliveries
    if (db.events.has(eventId)) {
      return res.status(200).json({ ok: true, duplicate: true });
    }

    const data = event.data || {};
    if (event.type === 'payin.succeeded' && data.order_id) {
      const order = db.orders.get(data.order_id);
      if (order && order.status === 'PENDING') {
        order.status = 'SUCCESS';
        db.users[order.userId].balance += Number(order.amount);
      }
    } else if (event.type === 'payin.failed' && data.order_id) {
      const order = db.orders.get(data.order_id);
      if (order && order.status === 'PENDING') {
        order.status = 'FAILED';
      }
    } else if (event.type === 'payout.settled' && data.payout_id) {
      const payout = db.payouts.get(data.payout_id);
      if (payout && payout.status === 'PROCESSING') {
        payout.status = 'SETTLED';
        db.users[payout.userId].held -= Number(payout.amount);
      }
    } else if (event.type === 'payout.failed' && data.payout_id) {
      const payout = db.payouts.get(data.payout_id);
      if (payout && payout.status === 'PROCESSING') {
        payout.status = 'FAILED';
        db.users[payout.userId].held -= Number(payout.amount);
        db.users[payout.userId].balance += Number(payout.amount);
      }
    }

    db.events.add(eventId);
    return res.status(200).json({ ok: true });
  }
);

// --- JSON parser for standard API routes ---
app.use(express.json());

// Health check for Render
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});

// Read current wallet balance
app.get('/api/wallet', (req, res) => {
  res.json(db.users.player_001);
});

// Create Pay-in Order
app.post('/api/payin/create', async (req, res) => {
  const userId = 'player_001'; // replace with verified session/auth token in production
  const amount = Number(req.body?.amount);

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Invalid amount' });
  }

  const orderId = `ORD_${crypto.randomUUID()}`;
  db.orders.set(orderId, { userId, amount, status: 'PENDING' });

  try {
    const upstream = await fetch(`${process.env.NOVAPAY_BASE_URL}/api/v1/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.NOVAPAY_API_KEY}`,
      },
      body: JSON.stringify({
        order_id: orderId,
        amount,
        currency: 'INR',
        customer_id: userId,
      }),
    });

    const gatewayData = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      db.orders.get(orderId).status = 'FAILED';
      return res.status(502).json({ error: 'Gateway order creation failed', details: gatewayData });
    }

    return res.status(201).json({
      order_id: orderId,
      status: 'PENDING',
      checkout_url: gatewayData.payment_url || gatewayData.checkout_url || null,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Upstream request error', message: err.message });
  }
});

// Create Payout (with balance hold + refund on immediate rejection)
app.post('/api/payout/create', async (req, res) => {
  const userId = 'player_001'; // replace with verified session/auth token in production
  const amount = Number(req.body?.amount);
  const destination = req.body?.destination;

  if (!Number.isFinite(amount) || amount <= 0 || !destination) {
    return res.status(400).json({ error: 'Invalid payout amount or destination' });
  }

  const user = db.users[userId];
  if (user.balance < amount) {
    return res.status(400).json({ error: 'Insufficient balance' });
  }

  const payoutId = `PAY_${crypto.randomUUID()}`;
  user.balance -= amount;
  user.held += amount;
  db.payouts.set(payoutId, { userId, amount, destination, status: 'PROCESSING' });

  try {
    const upstream = await fetch(`${process.env.NOVAPAY_BASE_URL}/api/v1/payouts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.NOVAPAY_API_KEY}`,
      },
      body: JSON.stringify({
        payout_id: payoutId,
        amount,
        currency: 'INR',
        destination,
      }),
    });

    const gatewayData = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      const payout = db.payouts.get(payoutId);
      payout.status = 'FAILED';
      user.held -= amount;
      user.balance += amount;
      return res.status(502).json({ error: 'Gateway payout rejected', details: gatewayData });
    }

    return res.status(201).json({
      payout_id: payoutId,
      status: 'PROCESSING',
      balance: user.balance,
      held: user.held,
    });
  } catch (err) {
    const payout = db.payouts.get(payoutId);
    payout.status = 'FAILED';
    user.held -= amount;
    user.balance += amount;
    return res.status(500).json({ error: 'Upstream payout error', message: err.message });
  }
});

function verifySignature(rawBody, timestamp, signature) {
  const secret = process.env.NOVAPAY_WEBHOOK_SECRET || '';
  if (!secret || !signature) return false;

  if (timestamp) {
    const tsMs = Number(timestamp) * (String(timestamp).length <= 10 ? 1000 : 1);
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 5 * 60 * 1000) {
      return false;
    }
  }

  const signedPayload = timestamp ? `${timestamp}.${rawBody.toString('utf8')}` : rawBody;
  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  const normalizedSig = signature.replace(/^sha256=/i, '');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const actualBuf = Buffer.from(normalizedSig, 'utf8');

  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

const port = Number(process.env.PORT || 4000);
app.listen(port, () => {
  console.log(`NovaPay backend listening on port ${port}`);
});
