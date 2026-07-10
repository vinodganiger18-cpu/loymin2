# PerkPay — Local Setup & Run Guide

A loyalty-points web app: customers earn/redeem points via UPI (Razorpay) payments
at local shops, shops are onboarded only by an admin, and shopkeepers post offers
customers can browse and save.

## What's in this package

```
perkpay-db/         SQL to run in Supabase (schema + PostGIS functions)
perkpay-backend/     Express API (Node.js)
perkpay-frontend/    React app (Vite) — white/violet theme
```

## 1. Database (Supabase)

In your Supabase project → SQL Editor, run in this order:
1. `perkpay-db/schema.sql`
2. `perkpay-db/functions.sql`
3. `perkpay-db/add_upi_id.sql` (adds the shop UPI ID column)
4. `perkpay-db/seed_admin.sql` (creates your first admin login — see below)
5. `perkpay-db/shop_points.sql` (switches points to a per-shop wallet)

**If you already ran all 5 before:** just re-run `functions.sql` again —
`nearby_shops()` was updated to return every shop (sorted by distance)
instead of only ones within a radius. It's safe to re-run (`create or
replace function`).

## 2. Backend setup

```bash
cd perkpay-backend
npm install
npm run dev
```

The `.env` file is already filled in with your Supabase + Razorpay test
credentials. Server runs on **http://localhost:4000**.

Quick check:
```bash
curl http://localhost:4000/health
# {"status":"ok","service":"PerkPay API"}
```

Create your first signup (customer):
```bash
curl -X POST http://localhost:4000/auth/signup -H "Content-Type: application/json" \
  -d '{"name":"Your Name","email":"you@example.com","password":"test1234","role":"customer"}'
```

### Create the first admin account (manual, one-time)

Admin accounts aren't created through signup (only `customer`/`shopkeeper` are).
Run this once in Supabase's SQL Editor, replacing the password hash:

```bash
# In perkpay-backend, generate a bcrypt hash for your chosen admin password:
node -e "console.log(require('bcryptjs').hashSync('YOUR_ADMIN_PASSWORD', 10))"
```

Then in Supabase SQL Editor:
```sql
insert into users (name, email, password_hash, role)
values ('Admin', 'admin@perkpay.com', '<paste-the-hash-here>', 'admin');
```

Now log in on the frontend with that email/password to reach `/admin`.

## 3. Frontend setup

```bash
cd perkpay-frontend
npm install
npm run dev
```

Opens on **http://localhost:5173**. It's already pointed at
`http://localhost:4000` for the API — see `.env` (`VITE_API_BASE`) if you
need to change that.

## 4. How payment actually works (Razorpay gateway, webhook-verified)

Payments now go through **Razorpay Checkout** — the same test keys
from `perkpay-backend/.env`. Money settles into that Razorpay account
(not directly into each shop's personal UPI ID). A shop's `upi_id`
field is now optional and purely informational (e.g. for manual
payouts later) — it plays no part in actually collecting money.

1. **Shopkeeper generates a bill** → QR encodes PerkPay's own order ID
   (not a UPI link anymore).
2. **Customer scans it in the PerkPay app** → sees the bill, can apply
   reward points → taps "Pay" → the **Razorpay Checkout modal opens
   inside the app** (UPI/card/etc., whatever Razorpay test mode offers).
3. Customer completes payment in the modal. PerkPay then polls its own
   `/api/payments/status/:orderId` every 2s, waiting for **Razorpay's
   webhook** to confirm the payment server-side — this is the actual
   source of truth, not the client-side callback.
4. The moment the webhook lands, both screens update: the customer sees
   the "Payment received!" summary with points earned, and the
   shopkeeper's QR screen flips from spinner to green checkmark.

### You MUST configure the webhook, or nothing will ever confirm

Razorpay needs a public URL to deliver `payment.captured` /
`payment.failed` events to — it cannot reach `localhost`. For local
dev, tunnel your backend:

```bash
npx ngrok http 4000
```

Then in the [Razorpay Dashboard](https://dashboard.razorpay.com/) (test
mode) → **Settings → Webhooks → Add New Webhook**:
- URL: `https://<your-ngrok-subdomain>.ngrok-free.app/api/payments/webhook`
- Secret: must exactly match `RAZORPAY_WEBHOOK_SECRET` in
  `perkpay-backend/.env` (currently a placeholder dev value — update
  both places to match, or generate a new secret and put it in both)
- Events to enable: `payment.captured`, `payment.failed`

**Without this webhook configured, every payment will look like it
succeeded on the customer's screen (Razorpay itself confirms the
charge) but will stay stuck on "Pending" forever inside PerkPay** —
this was exactly the bug in your screenshot. The client-side Checkout
callback firing is not enough; the app deliberately waits for the
server-verified webhook before crediting points.

### Safety net for stuck orders

If a webhook is ever delayed, missed, or not yet configured, the
shopkeeper's **History tab** has a "Mark as received (payment stuck?)"
button on any pending transaction, so a shop is never blocked from
manually clearing an order they can see actually landed in their
Razorpay/bank dashboard. Use it sparingly — it bypasses gateway
verification, unlike the webhook path.

### Test payment credentials (Razorpay test mode)

- Card: `4111 1111 1111 1111`, any future expiry, any CVV
- UPI: `success@razorpay` (always succeeds) or `failure@razorpay`
  (always fails, useful for testing the failure path)

### Getting the native UPI app-chooser (GPay/PhonePe/Paytm), Zomato-style

The checkout is configured to force Razorpay's **UPI Intent flow**
specifically (`config.display.blocks.upi` with `flows: ['intent']`,
and other payment methods disabled) — this is what makes the phone's
installed UPI apps show up directly, instead of Razorpay's generic
payment method picker (cards/netbanking/manual VPA entry).

**This only appears on an actual mobile browser** (Chrome on Android
works best; iOS Safari support is more limited due to how it handles
custom-scheme intents). If you test this on a desktop browser, you
won't see app icons at all — there's nothing to intent into, so
Razorpay falls back to showing a QR code or VPA-entry box instead.
Test on a real phone for the flow you're expecting.

## 5. Points are per-shop, not a shared wallet

Points earned at Shop Y can **only** be redeemed at Shop Y — a separate
balance is tracked per (customer, shop) pair. `users.points_balance` is
repurposed as a **lifetime "total coins earned" counter** (display-only,
never decreases) shown on the customer's home screen and profile.

- After a payment completes, the customer sees a summary screen with:
  points earned in that specific visit, their running balance at that
  specific shop, and their lifetime total.
- The Profile tab has a "Points by shop" breakdown of every shop
  they've earned at.
- The shopkeeper's QR screen flips from a spinner to a green
  checkmark ("Payment received!") the moment the customer confirms —
  this was already working correctly, no change needed there.
- Referral sign-up bonuses (+50 pts) are **not** tied to any shop —
  they only count toward the lifetime total, since there's no shop
  context at signup time. They aren't currently spendable anywhere;
  let me know if you'd rather they land in a specific "starter" shop
  or become a general-purpose bonus instead.

## 6. What's new in this round

- **Switched from raw UPI deep links to full Razorpay gateway
  integration** — this was a deliberate tradeoff you chose: automatic,
  webhook-verified payment confirmation, in exchange for money settling
  into the Razorpay account instead of directly into each shop's
  personal UPI ID. See section 4 above — **the webhook setup step is
  mandatory**, not optional, for this to work at all.
- **Shopkeepers get a "Mark as received" safety net** on stuck pending
  orders in the History tab, for cases where the webhook doesn't land.
- (Still true from the previous round) Shopkeepers can delete offers,
  customers see every shop sorted by distance, and shopkeepers have a
  History tab with today's stats and full transaction history.

## 7. Roles recap

| Role | Can do |
|---|---|
| **Customer** | Self sign-up (email+password), browse/scan shops, pay with UPI/points, save offers, refer friends |
| **Shopkeeper** | Created by admin only. Generates bill QR codes, posts/highlights offers for their assigned shop |
| **Admin** | The only role that can create/edit shops and assign a shopkeeper as owner. Also creates shopkeeper logins |

## 8. Deploying to Vercel

Both `perkpay-backend` and `perkpay-frontend` are set up as **two
separate Vercel projects** — that's the cleanest split for a Node API +
a static frontend.

### Backend

`perkpay-backend/vercel.json` + `perkpay-backend/api/index.js` wrap the
same Express app in a serverless function (Vercel can't run
`app.listen()` directly — this is why `src/app.js` and `src/server.js`
are now separate files; `server.js` is only used for local `npm run
dev`, Vercel never touches it).

1. `vercel` CLI: `cd perkpay-backend && vercel` (or connect the repo in
   the Vercel dashboard, root directory = `perkpay-backend`).
2. In the Vercel project's **Settings → Environment Variables**, add
   everything currently in `perkpay-backend/.env`:
   `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`,
   `JWT_SECRET`, `QR_EXPIRY_MINUTES`, `RAZORPAY_KEY_ID`,
   `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`. Do **not** commit
   `.env` to a public repo.
3. Also add `FRONTEND_URL` = your deployed frontend's URL (e.g.
   `https://perkpay.vercel.app`) — this locks down CORS to just your
   frontend instead of `*`.
4. Deploy. Your API is now live at `https://<backend-project>.vercel.app`.

**Razorpay webhook gets much simpler now** — no more `ngrok`. Point it
straight at `https://<backend-project>.vercel.app/api/payments/webhook`
in the Razorpay Dashboard, same events as before
(`payment.captured`, `payment.failed`).

### Frontend

`perkpay-frontend/vercel.json` adds the SPA fallback rewrite so direct
links like `/shops/abc123` don't 404 on refresh (Vercel serves
`index.html` for any unmatched path, and React Router takes over from
there).

1. `cd perkpay-frontend && vercel` (or connect the repo, root directory
   = `perkpay-frontend`, framework preset = Vite).
2. In **Settings → Environment Variables**, add `VITE_API_BASE` =
   your backend's deployed URL (e.g. `https://perkpay-backend.vercel.app`).
   Vite bakes this in at build time, so set it **before** the first
   deploy/build, or trigger a redeploy after adding it.
3. Deploy.

### Quick sanity check after deploying both

```bash
curl https://<backend-project>.vercel.app/health
# {"status":"ok","service":"PerkPay API"}
```

Then open the frontend URL, sign up as a customer, and confirm network
requests in the browser dev tools are hitting your backend's Vercel
URL (not `localhost`).

## Security note

Rotate your Supabase database password and Razorpay keys before going to
production — the test values currently in `.env` were shared in plain chat
text during development.
