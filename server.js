const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");
const Razorpay = require("razorpay");
const { OAuth2Client } = require("google-auth-library");

const { DATABASE_URL, GOOGLE_CLIENT_ID = "", RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET, PORT = 10000 } = process.env;

// Prices in rupees. The server decides the price, never the browser.
// If you change a price in index.html, change it here too.
const PRICES = {
  "Aura+ (30 days)": 249,
  "Soul Snatcher": 199, "Blood Reaper": 399, "Void Devourer": 699, "Immortal Overlord": 999,
  "Creeper Commander": 199, "Nether Warlord": 399, "Ender God": 799,
};
for (const mode of ["Lifesteal", "Classic"])
  for (const [n, p] of [[500, 99], [1200, 249], [3000, 499]]) PRICES[`${n} ${mode} coins`] = p;

const db = new Pool({ connectionString: DATABASE_URL });
db.on("error", (e) => console.error("Database:", e.message));
const rz = RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET
  ? new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET }) : null;
const google = new OAuth2Client();

function signed(data, signature, secret) {
  const a = Buffer.from(crypto.createHmac("sha256", secret).update(data).digest("hex"));
  const b = Buffer.from(String(signature || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const app = express();

// Razorpay calls this. It must come before express.json (needs the raw body).
app.post("/api/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!RAZORPAY_WEBHOOK_SECRET ||
      !signed(req.body, req.get("x-razorpay-signature"), RAZORPAY_WEBHOOK_SECRET))
    return res.sendStatus(400);
  const event = JSON.parse(req.body);
  if (event.event === "order.paid") {
    const order = event.payload.order.entity;
    await db.query(
      "UPDATE orders SET status='paid', payment_id=$1, paid_at=now() WHERE order_id=$2 AND amount=$3 AND status='created'",
      [event.payload.payment.entity.id, order.id, order.amount_paid]);
  }
  res.sendStatus(200);
});

app.use(express.json({ limit: "20kb" }));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/api/config", (req, res) => res.json({ googleClientId: GOOGLE_CLIENT_ID }));

app.post("/api/order", async (req, res) => {
  if (!rz) return res.status(503).json({ error: "Payments are not set up yet." });
  const { user, items, coupon, credential } = req.body || {};
  const validUser = typeof user === "string" && /^(\w{3,16}|\.[\w ]{3,16})$/.test(user);
  const validItems = Array.isArray(items) && items.length > 0 && items.length <= 20 &&
    items.every((i) => Object.hasOwn(PRICES, i));
  if (!validUser || !validItems) return res.status(400).json({ error: "Check your username and cart." });

  let sub = null;
  if (credential && GOOGLE_CLIENT_ID) {
    try {
      const ticket = await google.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
      sub = ticket.getPayload().sub;
    } catch {
      return res.status(401).json({ error: "Google sign-in expired. Reload and sign in again." });
    }
  }

  const total = items.reduce((sum, i) => sum + PRICES[i], 0);
  const amount = Math.round(total * (coupon === "NEW2027" ? 0.9 : 1) * 100); // paise
  const order = await rz.orders.create({ amount, currency: "INR" });
  await db.query(
    "INSERT INTO orders (order_id, google_sub, username, items, amount) VALUES ($1,$2,$3,$4,$5)",
    [order.id, sub, user, JSON.stringify(items), amount]);
  res.json({ orderId: order.id, amount, keyId: RAZORPAY_KEY_ID });
});

// Only tells the buyer the payment looks genuine. The webhook marks it paid.
app.post("/api/verify", (req, res) => {
  const b = req.body || {};
  const ok = !!rz && signed(`${b.razorpay_order_id}|${b.razorpay_payment_id}`,
    b.razorpay_signature, RAZORPAY_KEY_SECRET);
  res.status(ok ? 200 : 400).json({ ok });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

db.query(`CREATE TABLE IF NOT EXISTS orders (
  order_id text PRIMARY KEY, google_sub text, username text NOT NULL, items jsonb NOT NULL,
  amount integer NOT NULL, status text NOT NULL DEFAULT 'created', payment_id text,
  created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz)`)
  .then(() => app.listen(PORT, () => console.log(`Store running on ${PORT}`)))
  .catch((e) => { console.error("Cannot reach database:", e.message); process.exit(1); });
