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

// --- In-memory demo store (replace with PostgreSQL before live INR) ---
const db = {
  users: {
    player_001: { balance: 1000, held: 0 },
  },
  orders: new Map(),
  payouts: new Map(),
  creditedOrders: new Set(),
  processedEvents: new Set(),
};

function isSandboxMockEnabled() {
  return String(process.env.SANDBOX_MOCK || '').toLowerCase() === 'true';
}

function getGatewayUrl() {
  return String(
    process.env.GATEWAY_URL ||
      process.env.NOVAPAY_BASE_URL ||
      'https://novapay-upi-gateway.onrender.com'
  ).replace(/\/+$/, '');
}

function getWebhookUrl() {
  return String(
    process.env.WEBHOOK_URL || 'https://novapay-webhook.onrender.com/webhooks/novapay'
  ).trim();
}

function getMerchantId() {
  return String(process.env.MERCHANT_ID || 'MERCH_MXRXPM2W').trim();
}

function getWebhookSecret() {
  return String(process.env.WEBHOOK_SECRET || '').trim();
}

function buildSortedBaseString(payload) {
  return Object.keys(payload || {})
    .filter((k) => k !== 'sign' && payload[k] !== undefined && payload[k] !== null)
    .sort()
    .map((k) => {
      const v = payload[k];
      return `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`;
    })
    .join('&');
}

function verifySortedHmac(payload, secret) {
  if (!secret || !payload?.sign) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(buildSortedBaseString(payload))
    .digest('hex');
  const actualBuf = Buffer.from(String(payload.sign).trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function getCanonicalOrderKey(orderId) {
  const rec = db.orders.get(orderId);
  if (!rec) return orderId;
  return rec.merchant_order_id || rec.gateway_order_id || orderId;
}

function creditOrderOnce(orderId, amount, utr = '') {
  const order = db.orders.get(orderId);
  if (!order) return { credited: false, reason: 'order_not_found' };

  const canonicalKey = order.merchant_order_id || order.gateway_order_id || orderId;
  order.status = 'PAID';
  if (utr) order.utr = utr;

  if (db.creditedOrders.has(canonicalKey)) {
    return { credited: false, duplicate: true, order, balance: db.users[order.userId || 'player_001']?.balance };
  }

  db.creditedOrders.add(canonicalKey);
  const userId = order.userId || 'player_001';
  const user = db.users[userId] || (db.users[userId] = { balance: 0, held: 0 });
  user.balance = Number((user.balance + Number(amount || order.amount || 0)).toFixed(2));
  order.credited_at = new Date().toISOString();

  return { credited: true, order, balance: user.balance };
}

function handleCallbackPayload(sourceName, req, res) {
  const body = req.body || {};
  const secret = getWebhookSecret();

  if (secret && !verifySortedHmac(body, secret)) {
    return res.status(401).json({ ok: false, source: sourceName, error: 'Invalid webhook signature' });
  }

  // Payout status callback
  if (body.event === 'payout.status') {
    const payoutRef = String(
      body.merchant_order_id || body.merchant_order_no || body.payout_id || ''
    ).trim();
    const st = String(body.status || '').toUpperCase();
    const eventKey = `${sourceName}:payout:${payoutRef}:${st}`;
    if (db.processedEvents.has(eventKey)) {
      return res.status(200).json({ ok: true, duplicate: true, source: sourceName });
    }
    db.processedEvents.add(eventKey);

    const payout =
      db.payouts.get(payoutRef) ||
      (body.payout_id ? db.payouts.get(String(body.payout_id).trim()) : null) ||
      (body.merchant_order_no ? db.payouts.get(String(body.merchant_order_no).trim()) : null);

    if (payout) {
      const user = db.users[payout.userId] || (db.users[payout.userId] = { balance: 0, held: 0 });
      const amt = Number(payout.amount || 0);
      const isOpen = ['PROCESSING', 'PENDING'].includes(String(payout.status || '').toUpperCase());

      if (['SUCCESS', 'PAID', 'SETTLED'].includes(st) && isOpen) {
        payout.status = 'SETTLED';
        payout.utr = body.utr || payout.utr || '';
        user.held = Number(Math.max(0, user.held - amt).toFixed(2));
      } else if (['FAILED', 'REVERSED', 'REJECTED'].includes(st) && isOpen) {
        payout.status = st;
        user.held = Number(Math.max(0, user.held - amt).toFixed(2));
        user.balance = Number((user.balance + amt).toFixed(2));
      }
    }
    return res.status(200).json({ ok: true, source: sourceName });
  }

  // Pay-in callback
  const orderId = String(body.merchant_order_id || body.order_id || '').trim();
  if (!orderId) {
    return res.status(400).json({ ok: false, error: 'Missing order_id' });
  }

  const statusUpper = String(body.status || '').toUpperCase();
  const canonicalKey = getCanonicalOrderKey(orderId);
  const eventKey = `${sourceName}:order:${canonicalKey}:${statusUpper}`;
  if (db.processedEvents.has(eventKey)) {
    return res.status(200).json({ ok: true, duplicate: true, source: sourceName });
  }
  db.processedEvents.add(eventKey);

  const existingOrder = db.orders.get(orderId);
  if (!existingOrder) {
    db.orders.set(orderId, {
      userId: 'player_001',
      amount: Number(body.amount || 0),
      status: statusUpper || 'PENDING',
      provider: sourceName,
      merchant_order_id: orderId,
    });
  }

  if (statusUpper === 'PAID' || statusUpper === 'SUCCESS') {
    const result = creditOrderOnce(
      orderId,
      Number(body.amount || existingOrder?.amount || 0),
      body.utr || ''
    );
    return res.status(200).json({
      ok: true,
      source: sourceName,
      order_id: orderId,
      credited: result.credited,
      balance: db.users.player_001.balance,
    });
  }

  if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(statusUpper)) {
    const order = db.orders.get(orderId);
    if (order && order.status === 'PENDING') order.status = statusUpper;
  }

  return res.status(200).json({ ok: true, source: sourceName, order_id: orderId });
}

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    sandboxMock: isSandboxMockEnabled(),
    gatewayUrl: getGatewayUrl(),
    webhookUrl: getWebhookUrl(),
    merchantId: getMerchantId(),
    hasWebhookSecret: Boolean(getWebhookSecret()),
  });
});

app.get('/api/wallet', (_req, res) => {
  res.json(db.users.player_001);
});

// Unified callback receivers (set callback_url in Admin -> Merchants to /api/callbacks/novapay)
app.post('/api/callbacks/novapay', (req, res) => handleCallbackPayload('novapay-callback', req, res));
app.post('/webhooks/novapay', (req, res) => handleCallbackPayload('novapay', req, res));
app.post('/webhooks/novapay-gateway', (req, res) => handleCallbackPayload('novapay-gateway', req, res));
app.post('/webhooks/novapya', (req, res) => handleCallbackPayload('novapya', req, res));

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
    return res.json({ game, label: hit.label, mult: hit.mult, balance: user.balance, held: user.held });
  }

  return res.status(400).json({ error: 'Unsupported game' });
});

app.post('/api/payin/create', async (req, res) => {
  const userId = 'player_001';
  const amount = Number(req.body?.amount);

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Invalid amount' });
  }

  const merchantOrderId = `GAME_${userId}_${Date.now()}`;
  const merchantId = String(req.body?.merchant_id || getMerchantId()).trim();
  db.orders.set(merchantOrderId, {
    userId,
    amount,
    status: 'PENDING',
    provider: 'novapay-gateway',
    merchant_id: merchantId,
    merchant_order_id: merchantOrderId,
  });

  if (isSandboxMockEnabled()) {
    const credited = creditOrderOnce(merchantOrderId, amount, 'MOCK_UTR');
    return res.status(201).json({
      order_id: merchantOrderId,
      status: 'SUCCESS',
      mock: true,
      balance: credited.balance ?? db.users[userId].balance,
      held: db.users[userId].held,
      checkout_url: null,
    });
  }

  const upstreamUrl = `${getGatewayUrl()}/api/h2h/create-order`;

  try {
    const upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: amount.toFixed(2),
        merchant_id: merchantId,
        merchant_order_id: merchantOrderId,
        notify_url: getWebhookUrl(),
        name: req.body?.name || 'Player',
        mobile: req.body?.mobile || '9999999999',
        email: req.body?.email || 'player@novopay.local',
      }),
    });

    const rawText = await upstream.text();
    let gatewayData;
    try {
      gatewayData = rawText ? JSON.parse(rawText) : {};
    } catch {
      gatewayData = { raw: rawText };
    }

    const gwOrder = gatewayData?.data || {};
    if (!upstream.ok || (gatewayData?.code !== undefined && Number(gatewayData.code) !== 200)) {
      db.orders.get(merchantOrderId).status = 'FAILED';
      return res.status(502).json({
        error: 'Gateway order creation failed',
        upstreamStatus: upstream.status,
        upstreamUrl,
        details: gatewayData,
      });
    }

    const gatewayOrderId = String(gwOrder.order_id || merchantOrderId);
    const orderRecord = {
      userId,
      amount,
      status: 'PENDING',
      provider: 'novapay-gateway',
      merchant_id: merchantId,
      merchant_order_id: merchantOrderId,
      gateway_order_id: gatewayOrderId,
    };
    db.orders.set(merchantOrderId, orderRecord);
    db.orders.set(gatewayOrderId, orderRecord);

    return res.status(201).json({
      order_id: gatewayOrderId,
      merchant_order_id: merchantOrderId,
      status: 'PENDING',
      checkout_url: gwOrder.checkout_url || gwOrder.external_payment_url || null,
    });
  } catch (err) {
    db.orders.get(merchantOrderId).status = 'FAILED';
    return res.status(502).json({
      error: 'Gateway order creation failed',
      upstreamStatus: null,
      upstreamUrl,
      details: { message: err.message },
    });
  }
});

app.get('/api/payin/status/:orderId', async (req, res) => {
  const orderId = String(req.params.orderId || '').trim();
  const localOrder = db.orders.get(orderId);

  if (isSandboxMockEnabled()) {
    return res.json({
      order_id: orderId,
      status: localOrder?.status || 'SUCCESS',
      balance: db.users.player_001.balance,
      held: db.users.player_001.held,
    });
  }

  try {
    const resp = await fetch(`${getGatewayUrl()}/api/h2h/order/${encodeURIComponent(orderId)}`, {
      cache: 'no-store',
    });
    const json = await resp.json().catch(() => ({}));
    const gwOrder = json?.data;

    if (resp.ok && gwOrder) {
      const st = String(gwOrder.status || 'PENDING').toUpperCase();
      if (st === 'PAID' || st === 'SUCCESS') {
        const amt = Number(gwOrder.amount || localOrder?.amount || 0);
        creditOrderOnce(orderId, amt, gwOrder.utr || '');
      }
      return res.json({
        order_id: orderId,
        status: st,
        utr: gwOrder.utr || '',
        balance: db.users.player_001.balance,
        held: db.users.player_001.held,
      });
    }
  } catch (_) {}

  return res.json({
    order_id: orderId,
    status: localOrder?.status || 'PENDING',
    balance: db.users.player_001.balance,
    held: db.users.player_001.held,
  });
});

app.post('/api/payout/create', async (req, res) => {
  const userId = 'player_001';
  const user = db.users[userId];
  const amount = Number(req.body?.amount);
  const accountNumber = String(req.body?.account_number || '').replace(/\s+/g, '').trim();
  const accountCode = String(req.body?.account_code || req.body?.ifsc || '')
    .replace(/\s+/g, '')
    .toUpperCase()
    .trim();
  const beneficiaryName = String(req.body?.name || 'Player').trim();
  const merchantId = String(req.body?.merchant_id || getMerchantId()).trim();

  if (!Number.isFinite(amount) || amount <= 0 || amount > user.balance) {
    return res.status(400).json({ error: 'Invalid or insufficient balance' });
  }
  if (!/^\d{9,18}$/.test(accountNumber) || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(accountCode)) {
    return res.status(400).json({ error: 'Valid account_number and IFSC account_code are required' });
  }

  const merchantOrderNo = `PO_${userId}_${Date.now()}`;
  user.balance = Number((user.balance - amount).toFixed(2));
  user.held = Number((user.held + amount).toFixed(2));

  const payoutRecord = {
    userId,
    merchant_id: merchantId,
    amount,
    account_number: accountNumber,
    account_code: accountCode,
    merchant_order_no: merchantOrderNo,
    status: 'PROCESSING',
  };
  db.payouts.set(merchantOrderNo, payoutRecord);

  if (isSandboxMockEnabled()) {
    payoutRecord.status = 'SETTLED';
    user.held = Number(Math.max(0, user.held - amount).toFixed(2));
    return res.status(201).json({
      payout_id: merchantOrderNo,
      status: 'SETTLED',
      mock: true,
      balance: user.balance,
      held: user.held,
    });
  }

  const upstreamUrl = `${getGatewayUrl()}/api/payout/create`;

  try {
    const upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        merchant_id: merchantId,
        account_number: accountNumber,
        account_code: accountCode,
        amount: amount.toFixed(2),
        name: beneficiaryName,
        mobile: String(req.body?.mobile || '9999999999').trim(),
        email: String(req.body?.email || 'payout@novopay.local').trim(),
        merchant_order_no: merchantOrderNo,
        notify_url: getWebhookUrl(),
      }),
    });

    const rawText = await upstream.text();
    let json;
    try {
      json = rawText ? JSON.parse(rawText) : {};
    } catch {
      json = { raw: rawText };
    }

    if (!upstream.ok || (json?.code !== undefined && Number(json.code) !== 200)) {
      payoutRecord.status = 'FAILED';
      user.held = Number(Math.max(0, user.held - amount).toFixed(2));
      user.balance = Number((user.balance + amount).toFixed(2));
      return res.status(502).json({
        error: 'Gateway payout rejected',
        upstreamStatus: upstream.status,
        upstreamUrl,
        details: json,
      });
    }

    const gwPayout = json?.data || {};
    if (gwPayout.payout_id) {
      payoutRecord.payout_id = String(gwPayout.payout_id);
      db.payouts.set(payoutRecord.payout_id, payoutRecord);
    }

    return res.status(201).json({
      payout_id: gwPayout.payout_id || merchantOrderNo,
      status: gwPayout.status || 'PROCESSING',
      balance: user.balance,
      held: user.held,
    });
  } catch (err) {
    payoutRecord.status = 'FAILED';
    user.held = Number(Math.max(0, user.held - amount).toFixed(2));
    user.balance = Number((user.balance + amount).toFixed(2));
    return res.status(502).json({
      error: 'Upstream payout error',
      upstreamUrl,
      details: { message: err.message },
    });
  }
});

const port = Number(process.env.PORT || 4000);
app.listen(port, () => {
  console.log(`Game backend listening on port ${port}`);
});