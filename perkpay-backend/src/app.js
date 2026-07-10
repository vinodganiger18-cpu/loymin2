require('dotenv').config();
require('express-async-errors');
const express = require('express');
const cors = require('cors');

const authRoutes = require('./routes/auth');
const shopRoutes = require('./routes/shops');
const offerRoutes = require('./routes/offers');
const paymentRoutes = require('./routes/payments');
const userRoutes = require('./routes/users');
const adminRoutes = require('./routes/admin');

const app = express();

// The webhook needs the RAW request body to verify Razorpay's signature,
// so it's parsed before the global json() middleware and mounted first.
app.use('/api/payments/webhook', express.raw({ type: 'application/json' }), (req, res, next) => {
  req.rawBody = req.body;
  req.body = req.body.length ? JSON.parse(req.body.toString()) : {};
  next();
});

// CORS: restrict to your deployed frontend in production via FRONTEND_URL.
// Falls back to allowing all origins (fine here since auth uses a Bearer
// token header, not cookies, so there's no CSRF/credential exposure).
const allowedOrigin = process.env.FRONTEND_URL || '*';
app.use(cors({ origin: allowedOrigin }));
app.use(express.json());

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'PerkPay API' }));

app.use('/auth', authRoutes);
app.use('/api/shops', shopRoutes);
app.use('/api/offers', offerRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/user', userRoutes);
app.use('/api/admin', adminRoutes);

// centralized error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

module.exports = app;
