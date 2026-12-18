require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();

const allowedOrigins = (process.env.ALLOWED_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// --- In-memory demo store (replace with PostgreSQL/MySQL before real money) ---
const db = {
  users: {
    player_001: { balance: 1000, held: 0 },
  },
  orders: new Map(),
  payouts: new Map(),
  events: new Set(),
};

function isSandboxMockEnabled() {
  return String(process.env.SANDBOX_MOCK || '').toLowerCase() === 'true';
}

function getNovaPayBaseUrl() {
  return String(process.env.NOVAPAY_BASE_URL || '').replace(/\/+$/, '');
}

// --- 1. Webhook route MUST come BEFORE express.json() ---
app.post(
  '/webhooks/novapay',
  express.raw({ type: 'application/json' }),
  (req, res) => {
    const signatureHeader = req.get('x-novapay-signature') || '';
    const timestampHeader = req.get('x-novapay-timestamp') || '';
    const rawBody = req.body;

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

    if (db.events.has(eventId)) {
      return res.status(200).json({ ok: true, duplicate: true });
    }

    const data = event.data || {};
    if (event.type === 'payin.succeeded' && data.order_id) {
      const order = db.orders.get(data.order_id);
      if (order && order.status === 'PENDING') {
        order.status = 'SUCCESS';
        db.users[order.userId].balance = Number(
          (db.users[order.userId].balance + Number(order.amount)).toFixed(2)
        );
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
        db.users[payout.userId].held = Number(
          Math.max(0, db.users[payout.userId].held - Number(payout.amount)).toFixed(2)
        );
      }
    } else if (event.type === 'payout.failed' && data.payout_id) {
      const payout = db.payouts.get(data.payout_id);
      if (payout && payout.status === 'PROCESSING') {
        payout.status = 'FAILED';
        const amt = Number(payout.amount);
        db.users[payout.userId].held = Number(Math.max(0, db.users[payout.userId].held - amt).toFixed(2));
        db.users[payout.userId].balance = Number((db.users[payout.userId].balance + amt).toFixed(2));
      }
    }

    db.events.add(eventId);
    return res.status(200).json({ ok: true });
  }
);

app.use(express.json());

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, sandboxMock: isSandboxMockEnabled() });
});

app.get('/api/wallet', (req, res) => {
  res.json(db.users.player_001);
});

app.post('/api/game/settle', (req, res) => {
  const userId = 'player_001';
  const user = db.users[userId];
  const game = req.body?.game;
  const bet = Number(req.body?.bet);

  if (!Number.isFinite(bet) || bet <= 0 || bet > user.balance) {
    return res.status(400).json({ error: 'Invalid or insufficient balance' });
  }

  if (game === 'dice') {
    const pick = req.body?.pick === 'low' ? 'low' : 'high';
    const roll = Math.floor(Math.random() * 6) + 1;
    const won = (pick === 'high' && roll >= 4) || (pick === 'low' && roll <= 3);
    const delta = won ? Number((bet * 0.9).toFixed(2)) : -bet;
    user.balance = Number((user.balance + delta).toFixed(2));
    return res.json({ game, roll, pick, won, balance: user.balance, held: user.held });
  }

  if (game === 'spin') {
    const segments = [
      { label: '0x', mult: 0 },
      { label: '0.5x', mult: 0.5 },
      { label: '1.2x', mult: 1.2 },
      { label: '2x', mult: 2 },
      { label: '3x', mult: 3 },
    ];
    const hit = segments[Math.floor(Math.random() * segments.length)];
    user.balance = Number((user.balance - bet + bet * hit.mult).toFixed(2));
    return res.json({
      game,
      label: hit.label,
      mult: hit.mult,
      balance: user.balance,
      held: user.held,
    });
  }

  return res.status(400).json({ error: 'Unsupported game' });
});

app.post('/api/payin/create', async (req, res) => {
  const userId = 'player_001';
  const amount = Number(req.body?.amount);

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Invalid amount' });
  }

  const orderId = `ORD_${crypto.randomUUID()}`;
  db.orders.set(orderId, { userId, amount, status: 'PENDING' });

  if (isSandboxMockEnabled()) {
    const order = db.orders.get(orderId);
    order.status = 'SUCCESS';
    db.users[userId].balance = Number((db.users[userId].balance + amount).toFixed(2));
    return res.status(201).json({
      order_id: orderId,
      status: 'SUCCESS',
      mock: true,
      balance: db.users[userId].balance,
      held: db.users[userId].held,
      checkout_url: null,
    });
  }

  const baseUrl = getNovaPayBaseUrl();
  if (!baseUrl) {
    db.orders.get(orderId).status = 'FAILED';
    return res.status(502).json({
      error: 'Gateway order creation failed',
      upstreamStatus: null,
      upstreamUrl: null,
      details: { message: 'NOVAPAY_BASE_URL is not configured' },
    });
  }

  const upstreamUrl = `${baseUrl}/api/v1/orders`;

  try {
    const upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.NOVAPAY_API_KEY || ''}`,
        ...(process.env.NOVAPAY_MERCHANT_ID
          ? { 'X-Merchant-Id': process.env.NOVAPAY_MERCHANT_ID }
          : {}),
      },
      body: JSON.stringify({
        order_id: orderId,
        amount,
        currency: 'INR',
        customer_id: userId,
      }),
    });

    const rawText = await upstream.text();
    let gatewayData;
    try {
      gatewayData = rawText ? JSON.parse(rawText) : {};
    } catch {
      gatewayData = { raw: rawText };
    }

    if (!upstream.ok) {
      db.orders.get(orderId).status = 'FAILED';
      return res.status(502).json({
        error: 'Gateway order creation failed',
        upstreamStatus: upstream.status,
        upstreamUrl,
        details: gatewayData,
      });
    }

    return res.status(201).json({
      order_id: orderId,
      status: 'PENDING',
      checkout_url: gatewayData.payment_url || gatewayData.checkout_url || null,
    });
  } catch (err) {
    db.orders.get(orderId).status = 'FAILED';
    return res.status(502).json({
      error: 'Gateway order creation failed',
      upstreamStatus: null,
      upstreamUrl,
      details: { message: err.message },
    });
  }
});

app.post('/api/payout/create', async (req, res) => {
  const userId = 'player_001';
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
  user.balance = Number((user.balance - amount).toFixed(2));
  user.held = Number((user.held + amount).toFixed(2));
  db.payouts.set(payoutId, { userId, amount, destination, status: 'PROCESSING' });

  if (isSandboxMockEnabled()) {
    const payout = db.payouts.get(payoutId);
    payout.status = 'SETTLED';
    user.held = Number(Math.max(0, user.held - amount).toFixed(2));
    return res.status(201).json({
      payout_id: payoutId,
      status: 'SETTLED',
      mock: true,
      balance: user.balance,
      held: user.held,
    });
  }

  const baseUrl = getNovaPayBaseUrl();
  if (!baseUrl) {
    const payout = db.payouts.get(payoutId);
    payout.status = 'FAILED';
    user.held = Number(Math.max(0, user.held - amount).toFixed(2));
    user.balance = Number((user.balance + amount).toFixed(2));
    return res.status(502).json({
      error: 'Gateway payout rejected',
      upstreamStatus: null,
      upstreamUrl: null,
      details: { message: 'NOVAPAY_BASE_URL is not configured' },
    });
  }

  const upstreamUrl = `${baseUrl}/api/v1/payouts`;

  try {
    const upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.NOVAPAY_API_KEY || ''}`,
        ...(process.env.NOVAPAY_MERCHANT_ID
          ? { 'X-Merchant-Id': process.env.NOVAPAY_MERCHANT_ID }
          : {}),
      },
      body: JSON.stringify({
        payout_id: payoutId,
        amount,
        currency: 'INR',
        destination,
      }),
    });

    const rawText = await upstream.text();
    let gatewayData;
    try {
      gatewayData = rawText ? JSON.parse(rawText) : {};
    } catch {
      gatewayData = { raw: rawText };
    }

    if (!upstream.ok) {
      const payout = db.payouts.get(payoutId);
      payout.status = 'FAILED';
      user.held = Number(Math.max(0, user.held - amount).toFixed(2));
      user.balance = Number((user.balance + amount).toFixed(2));
      return res.status(502).json({
        error: 'Gateway payout rejected',
        upstreamStatus: upstream.status,
        upstreamUrl,
        details: gatewayData,
      });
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
    user.held = Number(Math.max(0, user.held - amount).toFixed(2));
    user.balance = Number((user.balance + amount).toFixed(2));
    return res.status(500).json({
      error: 'Upstream payout error',
      upstreamUrl,
      details: { message: err.message },
    });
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