
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");

const app = express();

app.use(helmet());
app.use(cors({
  origin: process.env.FRONTEND_ORIGIN
    ? process.env.FRONTEND_ORIGIN.split(",")
    : true
}));
app.use(express.json({ limit: "1mb" }));
app.use("/api", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 200
}));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost")
    ? false : { rejectUnauthorized: false }
});

const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_KEY = process.env.ADMIN_API_KEY;

if (!process.env.DATABASE_URL || !JWT_SECRET || !ADMIN_KEY) {
  console.error("Missing DATABASE_URL, JWT_SECRET or ADMIN_API_KEY");
  process.exit(1);
}

const query = (sql, values = []) =>
  pool.query(sql, values);

async function setup() {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      email VARCHAR(180) UNIQUE NOT NULL,
      password TEXT NOT NULL,
      referral_code VARCHAR(30) UNIQUE NOT NULL,
      referred_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS wallets (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      balance NUMERIC(12,2) NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      amount NUMERIC(12,2) NOT NULL,
      type VARCHAR(30) NOT NULL,
      description TEXT,
      reference VARCHAR(100) UNIQUE NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS posts (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS likes (
      user_id INTEGER REFERENCES users(id),
      post_id BIGINT REFERENCES posts(id) ON DELETE CASCADE,
      PRIMARY KEY(user_id, post_id)
    );

    CREATE TABLE IF NOT EXISTS follows (
      follower_id INTEGER REFERENCES users(id),
      following_id INTEGER REFERENCES users(id),
      PRIMARY KEY(follower_id, following_id),
      CHECK(follower_id <> following_id)
    );

    CREATE TABLE IF NOT EXISTS withdrawals (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      amount NUMERIC(12,2) NOT NULL,
      method VARCHAR(20) NOT NULL,
      payment_details TEXT NOT NULL,
      status VARCHAR(20) DEFAULT 'Pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

function auth(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "Login required" });

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired session" });
  }
}

function admin(req, res, next) {
  if (!ADMIN_KEY ||
      req.headers["x-admin-key"] !== ADMIN_KEY) {
    return res.status(403).json({ error: "Admin access denied" });
  }
  next();
}

function makeToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", app: "VINOD AVJS ROYAL SOCIAL" });
});

// REGISTER
app.post("/api/register", async (req, res) => {
  const client = await pool.connect();
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const referral = String(req.body.referralCode || "").trim();

    if (name.length < 2 || name.length > 80 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        password.length < 8) {
      return res.status(400).json({
        error: "Valid name, email and password (8+ characters) required"
      });
    }

    await client.query("BEGIN");

    let referrer = null;
    if (referral) {
      const r = await client.query(
        "SELECT id FROM users WHERE referral_code=$1",
        [referral]
      );
      if (!r.rowCount) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Invalid referral code" });
      }
      referrer = r.rows[0].id;
    }

    const hash = await bcrypt.hash(password, 12);
    const code = "VRS" + crypto.randomBytes(5).toString("hex").toUpperCase();

    const result = await client.query(
      `INSERT INTO users(name,email,password,referral_code,referred_by)
       VALUES($1,$2,$3,$4,$5)
       RETURNING id,name,email,referral_code`,
      [name, email, hash, code, referrer]
    );

    const user = result.rows[0];
    await client.query(
      "INSERT INTO wallets(user_id,balance) VALUES($1,0)",
      [user.id]
    );

    await client.query("COMMIT");
    res.status(201).json({ user, token: makeToken(user) });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(e.code === "23505" ? 409 : 500).json({
      error: e.code === "23505" ? "Email already registered" : "Registration failed"
    });
  } finally {
    client.release();
  }
});

// LOGIN
app.post("/api/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    const r = await query(
      "SELECT * FROM users WHERE email=$1", [email]
    );

    if (!r.rowCount || !(await bcrypt.compare(password, r.rows[0].password))) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const u = r.rows[0];
    const user = {
      id: u.id,
      name: u.name,
      email: u.email,
      referral_code: u.referral_code
    };

    res.json({ user, token: makeToken(user) });
  } catch {
    res.status(500).json({ error: "Login failed" });
  }
});

// PROFILE
app.get("/api/me", auth, async (req, res) => {
  const r = await query(
    `SELECT id,name,email,referral_code,created_at
     FROM users WHERE id=$1`, [req.user.id]
  );
  if (!r.rowCount) return res.status(404).json({ error: "User not found" });
  res.json(r.rows[0]);
});

// CREATE POST
app.post("/api/posts", auth, async (req, res) => {
  const content = String(req.body.content || "").trim();
  if (!content || content.length > 2000) {
    return res.status(400).json({ error: "Post must be 1-2000 characters" });
  }
  const r = await query(
    "INSERT INTO posts(user_id,content) VALUES($1,$2) RETURNING *",
    [req.user.id, content]
  );
  res.status(201).json(r.rows[0]);
});

// FEED
app.get("/api/posts", auth, async (req, res) => {
  const r = await query(`
    SELECT p.id,p.content,p.created_at,u.id AS user_id,u.name,
      COUNT(DISTINCT l.user_id)::int AS likes,
      BOOL_OR(l.user_id=$1) AS liked
    FROM posts p
    JOIN users u ON u.id=p.user_id
    LEFT JOIN likes l ON l.post_id=p.id
    GROUP BY p.id,u.id
    ORDER BY p.created_at DESC
    LIMIT 100
  `, [req.user.id]);
  res.json(r.rows);
});

// LIKE / UNLIKE
app.post("/api/posts/:id/like", auth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1)
    return res.status(400).json({ error: "Invalid post" });

  const exists = await query("SELECT id FROM posts WHERE id=$1", [id]);
  if (!exists.rowCount) return res.status(404).json({ error: "Post not found" });

  const r = await query(
    `DELETE FROM likes WHERE user_id=$1 AND post_id=$2 RETURNING user_id`,
    [req.user.id, id]
  );

  if (!r.rowCount) {
    await query(
      "INSERT INTO likes(user_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [req.user.id, id]
    );
  }
  res.json({ liked: !r.rowCount });
});

// FOLLOW / UNFOLLOW
app.post("/api/users/:id/follow", auth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || id === req.user.id)
    return res.status(400).json({ error: "Invalid user" });

  const exists = await query("SELECT id FROM users WHERE id=$1", [id]);
  if (!exists.rowCount) return res.status(404).json({ error: "User not found" });

  const r = await query(
    "DELETE FROM follows WHERE follower_id=$1 AND following_id=$2 RETURNING follower_id",
    [req.user.id, id]
  );
  if (!r.rowCount) {
    await query(
      "INSERT INTO follows(follower_id,following_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [req.user.id, id]
    );
  }
  res.json({ following: !r.rowCount });
});

// WALLET
app.get("/api/wallet", auth, async (req, res) => {
  const r = await query(
    "SELECT balance FROM wallets WHERE user_id=$1", [req.user.id]
  );
  const t = await query(
    `SELECT amount,type,description,created_at
     FROM transactions WHERE user_id=$1
     ORDER BY created_at DESC LIMIT 50`, [req.user.id]
  );
  res.json({ balance: r.rows[0]?.balance || "0.00", transactions: t.rows });
});

// WITHDRAWAL REQUEST
app.post("/api/withdrawals", auth, async (req, res) => {
  const amount = Number(req.body.amount);
  const method = String(req.body.method || "");
  const details = String(req.body.paymentDetails || "").trim();

  if (!Number.isFinite(amount) || amount < 100 ||
      !["UPI", "BANK"].includes(method) ||
      details.length < 5 || details.length > 250) {
    return res.status(400).json({ error: "Minimum ₹100; valid UPI or bank details required" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const w = await client.query(
      "SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE",
      [req.user.id]
    );

    if (!w.rowCount || Number(w.rows[0].balance) < amount) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Insufficient wallet balance" });
    }

    await client.query(
      "UPDATE wallets SET balance=balance-$1 WHERE user_id=$2",
      [amount, req.user.id]
    );

    const result = await client.query(
      `INSERT INTO withdrawals(user_id,amount,method,payment_details)
       VALUES($1,$2,$3,$4) RETURNING id,status`,
      [req.user.id, amount, method, details]
    );

    await client.query(
      `INSERT INTO transactions(user_id,amount,type,description,reference)
       VALUES($1,$2,'withdrawal','Withdrawal requested',$3)`,
      [req.user.id, -amount, "WD-" + result.rows[0].id]
    );

    await client.query("COMMIT");
    res.status(201).json({
      message: "Withdrawal request submitted",
      withdrawal: result.rows[0]
    });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Withdrawal failed" });
  } finally {
    client.release();
  }
});

// USER WITHDRAWAL HISTORY
app.get("/api/withdrawals", auth, async (req, res) => {
  const r = await query(
    `SELECT id,amount,method,status,created_at
     FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC`,
    [req.user.id]
  );
  res.json(r.rows);
});

// ADMIN: CREDIT VERIFIED EARNINGS ONLY
app.post("/api/admin/credit", admin, async (req, res) => {
  const userId = Number(req.body.userId);
  const amount = Number(req.body.amount);
  const description = String(req.body.description || "").trim();
  const reference = String(req.body.reference || "").trim();

  if (!Number.isSafeInteger(userId) || userId < 1 ||
      !Number.isFinite(amount) || amount <= 0 || amount > 100000 ||
      !description || !reference) {
    return res.status(400).json({ error: "Invalid credit details" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query(
      "SELECT id FROM transactions WHERE reference=$1", [reference]
    );
    if (existing.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Duplicate transaction reference" });
    }

    const w = await client.query(
      "SELECT user_id FROM wallets WHERE user_id=$1 FOR UPDATE", [userId]
    );
    if (!w.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User wallet not found" });
    }

    await client.query(
      "UPDATE wallets SET balance=balance+$1 WHERE user_id=$2",
      [amount, userId]
    );
    await client.query(
      `INSERT INTO transactions(user_id,amount,type,description,reference)
       VALUES($1,$2,'earning',$3,$4)`,
      [userId, amount, description, reference]
    );

    await client.query("COMMIT");
    res.json({ message: "Verified earning credited" });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Credit failed" });
  } finally {
    client.release();
  }
});

// ADMIN: WITHDRAWAL QUEUE
app.get("/api/admin/withdrawals", admin, async (req, res) => {
  const r = await query(`
    SELECT w.id,w.user_id,u.name,u.email,w.amount,w.method,
           w.payment_details,w.status,w.created_at
    FROM withdrawals w JOIN users u ON u.id=w.user_id
    ORDER BY w.created_at DESC LIMIT 200
  `);
  res.json(r.rows);
});

// ADMIN: APPROVE / PAY / REJECT
app.post("/api/admin/withdrawals/:id/status", admin, async (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body.status || "");
  if (!Number.isSafeInteger(id) ||
      !["Approved", "Paid", "Rejected"].includes(status)) {
    return res.status(400).json({ error: "Invalid request" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const w = await client.query(
      "SELECT * FROM withdrawals WHERE id=$1 FOR UPDATE", [id]
    );
    if (!w.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Withdrawal not found" });
    }

    const old = w.rows[0];
    if (old.status === "Paid" || old.status === "Rejected") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Request already finalized" });
    }

    if (status === "Rejected") {
      await client.query(
        "UPDATE wallets SET balance=balance+$1 WHERE user_id=$2",
        [old.amount, old.user_id]
      );
      await client.query(
        `INSERT INTO transactions(user_id,amount,type,description,reference)
         VALUES($1,$2,'refund','Withdrawal rejected refund',$3)`,
        [old.user_id, old.amount, "RF-" + id]
      );
    }

    await client.query(
      "UPDATE withdrawals SET status=$1 WHERE id=$2", [status, id]
    );
    await client.query("COMMIT");
    res.json({ message: "Withdrawal status updated", status });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Status update failed" });
  } finally {
    client.release();
  }
});

// OWNER REVENUE SUMMARY
app.get("/api/admin/dashboard", admin, async (req, res) => {
  const r = await query(`
    SELECT
      (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM posts) AS posts,
      (SELECT COALESCE(SUM(amount),0) FROM transactions
       WHERE type='earning') AS user_earnings,
      (SELECT COALESCE(SUM(amount),0) FROM withdrawals
       WHERE status='Paid') AS paid_withdrawals,
      (SELECT COUNT(*) FROM withdrawals
       WHERE status='Pending') AS pending_withdrawals
  `);
  res.json(r.rows[0]);
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const PORT = process.env.PORT || 10000;

setup()
  .then(() => app.listen(PORT, () =>
    console.log("ROYAL SOCIAL API running on " + PORT)
  ))
  .catch(err => {
    console.error("Database setup failed:", err);
    process.exit(1);
  });
