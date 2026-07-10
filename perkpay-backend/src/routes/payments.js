const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const Razorpay = require('razorpay');
const { supabaseAdmin } = require('../lib/supabase');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

function genOrderId() {
  return `ORD${Date.now()}${crypto.randomBytes(3).toString('hex')}`;
}

// Points are a SEPARATE wallet per shop — points earned at Shop Y can
// only be redeemed at Shop Y. Returns the current balance (0 if no row yet).
async function getShopPoints(userId, shopId) {
  const { data } = await supabaseAdmin
    .from('shop_points').select('balance').eq('user_id', userId).eq('shop_id', shopId).maybeSingle();
  return data?.balance || 0;
}

async function adjustShopPoints(userId, shopId, delta) {
  const current = await getShopPoints(userId, shopId);
  const next = Math.max(0, current + delta);
  await supabaseAdmin
    .from('shop_points')
    .upsert({ user_id: userId, shop_id: shopId, balance: next, updated_at: new Date().toISOString() }, { onConflict: 'user_id,shop_id' });
  return next;
}

// ---------------------------------------------------------
// SHOPKEEPER: generate bill + QR (2-min expiry)
// The QR just encodes our own order ID — the customer's PerkPay app
// scans it, looks the order up server-side, and pays through Razorpay
// Checkout inside the app. No UPI deep link involved anymore.
// POST /api/payments/generate-qr  { amount }
// ---------------------------------------------------------
router.post('/generate-qr', requireAuth, requireRole('shopkeeper'), async (req, res) => {
  const { amount } = req.body;
  if (!amount || amount <= 0) return res.status(400).json({ error: 'Amount must be greater than 0' });

  const { data: shop } = await supabaseAdmin
    .from('shops').select('id, name').eq('owner_id', req.user.sub).maybeSingle();
  if (!shop) return res.status(403).json({ error: 'No shop assigned to this shopkeeper account' });

  const orderId = genOrderId();
  const expiryMinutes = parseInt(process.env.QR_EXPIRY_MINUTES || '2', 10);
  const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);

  const { data: txn, error } = await supabaseAdmin
    .from('transactions')
    .insert({ order_id: orderId, shop_id: shop.id, amount, status: 'pending', expires_at: expiresAt.toISOString() })
    .select().single();
  if (error) return res.status(500).json({ error: error.message });

  const qrDataUrl = await QRCode.toDataURL(orderId);

  res.status(201).json({ qrDataUrl, orderId, expiresAt: expiresAt.toISOString(), transactionId: txn.id });
});

// ---------------------------------------------------------
// CUSTOMER: scan QR → look up the order, see shop-specific points balance.
// GET /api/payments/initiate/:orderId
// ---------------------------------------------------------
router.get('/initiate/:orderId', requireAuth, requireRole('customer'), async (req, res) => {
  const { orderId } = req.params;

  const { data: txn } = await supabaseAdmin.from('transactions').select('*').eq('order_id', orderId).maybeSingle();
  if (!txn || txn.status !== 'pending' || new Date(txn.expires_at) < new Date()) {
    return res.status(400).json({ valid: false, error: 'This QR code has expired or the payment is already in progress/completed.' });
  }

  const { data: shop } = await supabaseAdmin.from('shops').select('*').eq('id', txn.shop_id).single();
  const shopPoints = await getShopPoints(req.user.sub, shop.id);

  const maxDiscountRupees = Math.floor(shopPoints / shop.redeem_points_per_rupee);
  const maxDiscount = Math.min(maxDiscountRupees, txn.amount);

  res.json({
    valid: true,
    orderId, amount: txn.amount, shopId: shop.id,
    shopName: shop.name,
    earnRate: shop.earn_points_per_100,
    redeemRate: shop.redeem_points_per_rupee,
    customerPoints: shopPoints,
    maxDiscount,
  });
});

// ---------------------------------------------------------
// CUSTOMER: lock in reward points, create a Razorpay order for whatever
// remains. Full-reward payments settle immediately with no gateway hop.
// POST /api/payments/lock-amount  { orderId, applyRewards }
// ---------------------------------------------------------
router.post('/lock-amount', requireAuth, requireRole('customer'), async (req, res) => {
  const { orderId, applyRewards = false } = req.body;

  const { data: txn } = await supabaseAdmin.from('transactions').select('*').eq('order_id', orderId).single();
  if (!txn || txn.status !== 'pending') return res.status(400).json({ error: 'Invalid or already-processed order' });

  const { data: shop } = await supabaseAdmin.from('shops').select('*').eq('id', txn.shop_id).single();
  const shopPoints = await getShopPoints(req.user.sub, shop.id);

  let rewardPointsUsed = 0, rewardValueUsed = 0, remaining = txn.amount;

  if (applyRewards) {
    const maxDiscountRupees = Math.floor(shopPoints / shop.redeem_points_per_rupee);
    rewardValueUsed = Math.min(maxDiscountRupees, txn.amount);
    rewardPointsUsed = rewardValueUsed * shop.redeem_points_per_rupee;
    remaining = txn.amount - rewardValueUsed;
  }

  await supabaseAdmin.from('transactions').update({
    user_id: req.user.sub,
    reward_points_used: rewardPointsUsed,
    reward_value_used: rewardValueUsed,
  }).eq('order_id', orderId);

  // Full reward payment — no gateway needed, settle immediately.
  if (remaining <= 0) {
    const result = await settleTransaction({ ...txn, reward_points_used: rewardPointsUsed, reward_value_used: rewardValueUsed }, shop, 0, 'reward_paid');
    return res.json(result);
  }

  const rpOrder = await razorpay.orders.create({
    amount: Math.round(remaining * 100), // paise
    currency: 'INR',
    receipt: orderId,
  });

  await supabaseAdmin.from('transactions').update({ razorpay_order_id: rpOrder.id }).eq('order_id', orderId);

  res.json({
    razorpayOrderId: rpOrder.id,
    razorpayKeyId: process.env.RAZORPAY_KEY_ID,
    amountPaise: rpOrder.amount,
    remaining,
    rewardValueUsed,
  });
});

// ---------------------------------------------------------
// Razorpay webhook — the single source of truth for UPI/card payment
// success. Configure this URL in the Razorpay Dashboard (test mode):
// Settings → Webhooks → payment.captured, payment.failed
// POST /api/payments/webhook
// ---------------------------------------------------------
router.post('/webhook', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest('hex');

  if (signature !== expected) {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  const event = req.body.event;
  const payment = req.body.payload?.payment?.entity;
  if (!payment) return res.status(200).json({ received: true });

  const { data: txn } = await supabaseAdmin
    .from('transactions').select('*').eq('razorpay_order_id', payment.order_id).maybeSingle();
  if (!txn) return res.status(200).json({ received: true });

  if (event === 'payment.captured') {
    if (txn.status !== 'pending') return res.status(200).json({ received: true }); // idempotent
    const { data: shop } = await supabaseAdmin.from('shops').select('*').eq('id', txn.shop_id).single();
    const upiPaid = payment.amount / 100;
    const newStatus = txn.reward_value_used > 0 ? 'partial_paid' : 'success';
    await settleTransaction(txn, shop, upiPaid, newStatus, payment.id);
  } else if (event === 'payment.failed') {
    await supabaseAdmin.from('transactions').update({ status: 'failed' }).eq('id', txn.id);
  }

  res.status(200).json({ received: true });
});

// Applies the earn/redeem to the shop-specific wallet, bumps the
// lifetime "total coins earned" counter, and logs everything.
async function settleTransaction(txn, shop, upiPaid, newStatus, razorpayPaymentId) {
  const earnedPoints = Math.floor(upiPaid / 100) * shop.earn_points_per_100;

  await supabaseAdmin.from('transactions').update({
    status: newStatus,
    upi_paid: upiPaid,
    earned_points: earnedPoints,
    ...(razorpayPaymentId ? { razorpay_payment_id: razorpayPaymentId } : {}),
  }).eq('id', txn.id);

  if (txn.reward_points_used > 0) {
    await supabaseAdmin.from('points_log').insert({
      user_id: txn.user_id, transaction_id: txn.id, shop_id: shop.id,
      points_change: -txn.reward_points_used, reason: 'reward_redeem',
    });
  }
  if (earnedPoints > 0) {
    await supabaseAdmin.from('points_log').insert({
      user_id: txn.user_id, transaction_id: txn.id, shop_id: shop.id,
      points_change: earnedPoints, reason: 'purchase',
    });
  }

  const netChange = earnedPoints - txn.reward_points_used;
  const newShopBalance = await adjustShopPoints(txn.user_id, shop.id, netChange);

  if (earnedPoints > 0) {
    const { data: customer } = await supabaseAdmin.from('users').select('points_balance').eq('id', txn.user_id).single();
    await supabaseAdmin.from('users').update({ points_balance: customer.points_balance + earnedPoints }).eq('id', txn.user_id);
  }

  return { success: true, earnedPoints, shopBalance: newShopBalance, shopName: shop.name, shopId: shop.id };
}

// ---------------------------------------------------------
// Poll transaction status — the customer's app polls this right after
// Razorpay Checkout closes, waiting for the webhook to land. The
// shopkeeper's QR screen also polls this to flip to green.
// GET /api/payments/status/:orderId
// ---------------------------------------------------------
router.get('/status/:orderId', requireAuth, async (req, res) => {
  const { data: txn } = await supabaseAdmin
    .from('transactions').select('*, shops(owner_id, name), users(name)').eq('order_id', req.params.orderId).single();
  if (!txn) return res.status(404).json({ error: 'Order not found' });

  const isOwnerShopkeeper = req.user.role === 'shopkeeper' && txn.shops?.owner_id === req.user.sub;
  const isOwnerCustomer = req.user.role === 'customer' && txn.user_id === req.user.sub;
  if (!isOwnerShopkeeper && !isOwnerCustomer && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Not authorized to view this order' });
  }

  let shopBalance = null;
  if (isOwnerCustomer) shopBalance = await getShopPoints(req.user.sub, txn.shop_id);

  res.json({
    status: txn.status,
    amount: txn.amount,
    upiPaid: txn.upi_paid,
    rewardValueUsed: txn.reward_value_used,
    earnedPoints: txn.earned_points,
    shopName: txn.shops?.name,
    shopBalance,
    customerName: txn.users?.name || null,
  });
});

// ---------------------------------------------------------
// SAFETY NET: shopkeeper manually marks a stuck "pending" order as
// received, in case the webhook is delayed or never arrives (e.g.
// Razorpay Dashboard webhook not configured on this deployment yet).
// Use sparingly — this bypasses gateway verification.
// POST /api/payments/shopkeeper-confirm  { orderId }
// ---------------------------------------------------------
router.post('/shopkeeper-confirm', requireAuth, requireRole('shopkeeper'), async (req, res) => {
  const { orderId } = req.body;
  const { data: txn } = await supabaseAdmin.from('transactions').select('*, shops(owner_id, name, earn_points_per_100)').eq('order_id', orderId).single();
  if (!txn) return res.status(404).json({ error: 'Order not found' });
  if (txn.shops?.owner_id !== req.user.sub) return res.status(403).json({ error: 'Not your shop' });
  if (txn.status !== 'pending') return res.status(400).json({ error: 'Order is not pending' });

  const shop = txn.shops;
  const upiPaid = txn.amount - txn.reward_value_used;
  const newStatus = txn.reward_value_used > 0 ? 'partial_paid' : 'success';
  const result = await settleTransaction(txn, shop, upiPaid, newStatus);
  res.json(result);
});

module.exports = router;
