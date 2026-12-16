
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");

const app = express();
app.set("trust proxy", 1);

const PORT = process.env.PORT || 10000;
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").toLowerCase().trim();

if (!process.env.DATABASE_URL || !JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("DATABASE_URL and JWT_SECRET (32+ characters) are required.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost")
    ? false
    : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    const allowed = (process.env.ALLOWED_ORIGINS || "")
      .split(",").map(x => x.trim()).filter(Boolean);
    if (!origin || allowed.includes(origin)) return callback(null, true);
    callback(new Error("Origin not allowed by CORS"));
  },
  methods: ["GET", "POST", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json({ limit: "2mb" }));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

const asyncRoute = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const query = (sql, params = []) => pool.query(sql, params);

function tokenFor(user) {
  return jwt.sign(
    { id: user.id, role: user.role },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ message: "Login required" });

  try {
    req.auth = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
}

function admin(req, res, next) {
  if (!["admin", "owner"].includes(req.auth?.role)) {
    return res.status(403).json({ message: "Admin access required" });
  }
  next();
}

function validText(value, max = 2000) {
  return typeof value === "string" && value.trim().length > 0 &&
    value.trim().length <= max;
}

function validUrl(value) {
  if (!value) return true;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

async function getUser(id) {
  const r = await query(
    `SELECT id, name, email, role, bio, referral_code, created_at
     FROM rs_users WHERE id=$1`,
    [id]
  );
  return r.rows[0];
}

// =======================================
// DATABASE TABLES
// New rs_ tables keep older app tables separate.
// =======================================

async function initDB() {
  await query(`
    CREATE TABLE IF NOT EXISTS rs_users (
      id BIGSERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'user',
      bio TEXT DEFAULT '',
      referral_code VARCHAR(30) UNIQUE NOT NULL,
      referred_by BIGINT REFERENCES rs_users(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_wallets (
      user_id BIGINT PRIMARY KEY REFERENCES rs_users(id),
      balance NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK(balance >= 0),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_ledger (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES rs_users(id),
      type VARCHAR(40) NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'verified',
      reference VARCHAR(120) UNIQUE,
      description TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_posts (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES rs_users(id),
      content TEXT DEFAULT '',
      image_url TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_likes (
      user_id BIGINT REFERENCES rs_users(id),
      post_id BIGINT REFERENCES rs_posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY(user_id, post_id)
    );

    CREATE TABLE IF NOT EXISTS rs_comments (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES rs_users(id),
      post_id BIGINT REFERENCES rs_posts(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_follows (
      follower_id BIGINT REFERENCES rs_users(id),
      following_id BIGINT REFERENCES rs_users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY(follower_id, following_id),
      CHECK(follower_id <> following_id)
    );

    CREATE TABLE IF NOT EXISTS rs_reels (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES rs_users(id),
      video_url TEXT NOT NULL,
      caption TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_messages (
      id BIGSERIAL PRIMARY KEY,
      sender_id BIGINT REFERENCES rs_users(id),
      recipient_id BIGINT REFERENCES rs_users(id),
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_withdrawals (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES rs_users(id),
      amount NUMERIC(14,2) NOT NULL,
      method VARCHAR(20) NOT NULL,
      details TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_campaigns (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES rs_users(id),
      name VARCHAR(200) NOT NULL,
      details TEXT NOT NULL,
      status VARCHAR(30) DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_live_sessions (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES rs_users(id),
      title VARCHAR(200) NOT NULL,
      status VARCHAR(30) DEFAULT 'requested',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_notifications (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES rs_users(id),
      message TEXT NOT NULL,
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rs_payment_events (
      id BIGSERIAL PRIMARY KEY,
      provider VARCHAR(50) NOT NULL,
      event_id VARCHAR(150) UNIQUE NOT NULL,
      event_type VARCHAR(100) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS rs_posts_created_idx ON rs_posts(created_at DESC);
    CREATE INDEX IF NOT EXISTS rs_messages_pair_idx ON rs_messages(sender_id, recipient_id);
    CREATE INDEX IF NOT EXISTS rs_ledger_user_idx ON rs_ledger(user_id, created_at DESC);
  `);

  console.log("Royal Social database initialized");
}

// =======================================
// HEALTH
// =======================================

app.get("/", (req, res) => {
  res.json({
    app: "VINOD AVJS ROYAL SOCIAL",
    version: "2.0",
    status: "running"
  });
});

app.get("/health", asyncRoute(async (req, res) => {
  await query("SELECT 1");
  res.json({ status: "ok", database: "connected" });
}));

// =======================================
// AUTH: REGISTER / LOGIN / ME
// =======================================

app.post("/api/auth/register", authLimiter, asyncRoute(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const referral = String(req.body.referralCode || "").trim();

  if (!validText(name, 100) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      password.length < 8 || password.length > 100) {
    return res.status(400).json({ message: "Valid name, email and password (8-100 characters) required" });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const code = "ROYAL" + require("crypto").randomBytes(5).toString("hex").toUpperCase();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    let referrerId = null;
    if (referral) {
      const ref = await client.query(
        "SELECT id FROM rs_users WHERE referral_code=$1",
        [referral]
      );
      if (ref.rows.length) referrerId = ref.rows[0].id;
    }

    const role = ADMIN_EMAIL && email === ADMIN_EMAIL ? "owner" : "user";

    const result = await client.query(
      `INSERT INTO rs_users(name,email,password_hash,role,referral_code,referred_by)
       VALUES($1,$2,$3,$4,$5,$6)
       RETURNING id,name,email,role,referral_code`,
      [name,email,passwordHash,role,code,referrerId]
    );

    const user = result.rows[0];

    await client.query(
      "INSERT INTO rs_wallets(user_id,balance) VALUES($1,0)",
      [user.id]
    );

    if (referrerId) {
      await client.query(
        `INSERT INTO rs_notifications(user_id,message)
         VALUES($1,$2)`,
        [referrerId, "A new user joined using your referral code."]
      );
    }

    await client.query("COMMIT");

    res.status(201).json({
      message: "Registration successful",
      token: tokenFor(user),
      user
    });
  } catch (e) {
    await client.query("ROLLBACK");
    if (e.code === "23505") {
      return res.status(409).json({ message: "Email already registered" });
    }
    throw e;
  } finally {
    client.release();
  }
}));

app.post("/api/auth/login", authLimiter, asyncRoute(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");

  const r = await query(
    "SELECT * FROM rs_users WHERE email=$1",
    [email]
  );

  if (!r.rows.length ||
      !(await bcrypt.compare(password, r.rows[0].password_hash))) {
    return res.status(401).json({ message: "Incorrect email or password" });
  }

  const user = r.rows[0];
  res.json({
    message: "Login successful",
    token: tokenFor(user),
    user: {
      id:user.id,name:user.name,email:user.email,
      role:user.role,referralCode:user.referral_code
    }
  });
}));

app.get("/api/auth/me", auth, asyncRoute(async (req, res) => {
  const user = await getUser(req.auth.id);
  if (!user) return res.status(404).json({ message: "User not found" });
  res.json({ user });
}));

// =======================================
// USER PROFILE AND SEARCH
// =======================================

app.patch("/api/users/me", auth, asyncRoute(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const bio = String(req.body.bio || "").trim();

  if (!validText(name,100) || bio.length > 500) {
    return res.status(400).json({ message: "Invalid profile information" });
  }

  const r = await query(
    `UPDATE rs_users SET name=$1,bio=$2
     WHERE id=$3 RETURNING id,name,email,role,bio`,
    [name,bio,req.auth.id]
  );
  res.json({ user:r.rows[0] });
}));

app.get("/api/users/search", auth, asyncRoute(async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0,80);
  if (!q) return res.json({ users:[] });

  const r = await query(
    `SELECT id,name,email,bio FROM rs_users
     WHERE name ILIKE $1 AND id<>$2
     ORDER BY name LIMIT 30`,
    ["%"+q+"%",req.auth.id]
  );
  res.json({ users:r.rows });
}));

app.post("/api/users/:id/follow", auth, asyncRoute(async (req,res)=>{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id===Number(req.auth.id))
    return res.status(400).json({message:"Invalid user ID"});

  const target=await getUser(id);
  if(!target)return res.status(404).json({message:"User not found"});

  await query(
    `INSERT INTO rs_follows(follower_id,following_id)
     VALUES($1,$2) ON CONFLICT DO NOTHING`,
    [req.auth.id,id]
  );
  res.json({message:"Follow successful"});
}));

// =======================================
// POSTS / FEED / LIKES / COMMENTS
// =======================================

app.get(["/api/posts","/api/feed"], auth, asyncRoute(async (req,res)=>{
  const r=await query(`
    SELECT p.id,p.user_id,p.content,p.image_url AS "imageUrl",p.created_at AS "createdAt",
    json_build_object('id',u.id,'name',u.name) AS "user",
    (SELECT COUNT(*) FROM rs_likes l WHERE l.post_id=p.id)::int AS "likesCount"
    FROM rs_posts p JOIN rs_users u ON u.id=p.user_id
    ORDER BY p.created_at DESC LIMIT 100
  `);
  res.json({posts:r.rows});
}));

app.post("/api/posts",auth,asyncRoute(async(req,res)=>{
  const content=String(req.body.content||"").trim();
  const imageUrl=req.body.imageUrl||null;

  if(content.length>5000||(!content&&!imageUrl)||!validUrl(imageUrl))
    return res.status(400).json({message:"Invalid post content or image URL"});

  const r=await query(
    `INSERT INTO rs_posts(user_id,content,image_url)
     VALUES($1,$2,$3) RETURNING *`,
    [req.auth.id,content,imageUrl]
  );
  res.status(201).json({post:r.rows[0]});
}));

app.post("/api/posts/:id/like",auth,asyncRoute(async(req,res)=>{
  const id=Number(req.params.id);
  const r=await query(
    `INSERT INTO rs_likes(user_id,post_id)
     VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING post_id`,
    [req.auth.id,id]
  );
  res.json({message:r.rowCount?"Liked":"Already liked"});
}));

app.post("/api/posts/:id/comments",auth,asyncRoute(async(req,res)=>{
  const text=String(req.body.text||"").trim();
  if(!validText(text,1000))return res.status(400).json({message:"Invalid comment"});

  const r=await query(
    `INSERT INTO rs_comments(user_id,post_id,text)
     SELECT $1,id,$3 FROM rs_posts WHERE id=$2 RETURNING *`,
    [req.auth.id,Number(req.params.id),text]
  );
  if(!r.rowCount)return res.status(404).json({message:"Post not found"});
  res.status(201).json({comment:r.rows[0]});
}));

// =======================================
// REELS
// =======================================

app.get("/api/reels",auth,asyncRoute(async(req,res)=>{
  const r=await query(`
    SELECT r.id,r.video_url AS "videoUrl",r.caption,
    json_build_object('id',u.id,'name',u.name) AS user
    FROM rs_reels r JOIN rs_users u ON u.id=r.user_id
    ORDER BY r.created_at DESC LIMIT 50
  `);
  res.json({reels:r.rows});
}));

app.post("/api/reels",auth,asyncRoute(async(req,res)=>{
  const videoUrl=String(req.body.videoUrl||"").trim();
  if(!validUrl(videoUrl))return res.status(400).json({message:"HTTPS video URL required"});

  const r=await query(
    `INSERT INTO rs_reels(user_id,video_url)
     VALUES($1,$2) RETURNING *`,
    [req.auth.id,videoUrl]
  );
  res.status(201).json({reel:r.rows[0]});
}));

// =======================================
// PRIVATE MESSAGES
// =======================================

app.get("/api/messages/:id",auth,asyncRoute(async(req,res)=>{
  const other=Number(req.params.id);
  if(!Number.isSafeInteger(other))return res.status(400).json({message:"Invalid recipient"});

  const r=await query(`
    SELECT m.id,m.sender_id,m.recipient_id,m.text,m.created_at,
    u.name AS "senderName"
    FROM rs_messages m JOIN rs_users u ON u.id=m.sender_id
    WHERE (m.sender_id=$1 AND m.recipient_id=$2)
       OR (m.sender_id=$2 AND m.recipient_id=$1)
    ORDER BY m.created_at ASC LIMIT 200
  `,[req.auth.id,other]);

  res.json({messages:r.rows});
}));

app.post("/api/messages",auth,asyncRoute(async(req,res)=>{
  const recipient=Number(req.body.recipientId);
  const text=String(req.body.text||"").trim();
  if(!Number.isSafeInteger(recipient)||recipient===Number(req.auth.id)||!validText(text,3000))
    return res.status(400).json({message:"Invalid message"});

  const r=await query(
    `INSERT INTO rs_messages(sender_id,recipient_id,text)
     SELECT $1,id,$3 FROM rs_users WHERE id=$2 RETURNING *`,
    [req.auth.id,recipient,text]
  );
  if(!r.rowCount)return res.status(404).json({message:"Recipient not found"});

  await query(
    "INSERT INTO rs_notifications(user_id,message) VALUES($1,$2)",
    [recipient,"You received a new message."]
  );
  res.status(201).json({message:"Message sent"});
}));

// =======================================
// WALLET / VERIFIED EARNINGS
// =======================================

app.get("/api/wallet",auth,asyncRoute(async(req,res)=>{
  const r=await query(`
    SELECT w.balance,
    COALESCE((
      SELECT SUM(amount) FROM rs_ledger
      WHERE user_id=w.user_id AND type='creator_earning' AND status='verified'
    ),0) AS "creatorEarnings"
    FROM rs_wallets w WHERE w.user_id=$1
  `,[req.auth.id]);

  if(!r.rowCount)return res.status(404).json({message:"Wallet not found"});

  const tx=await query(
    `SELECT type,amount,status,description,created_at
     FROM rs_ledger WHERE user_id=$1
     ORDER BY created_at DESC LIMIT 50`,
    [req.auth.id]
  );
  res.json({wallet:r.rows[0],transactions:tx.rows});
}));

app.get("/api/wallet/history",auth,asyncRoute(async(req,res)=>{
  const r=await query(
    "SELECT * FROM rs_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",
    [req.auth.id]
  );
  res.json({transactions:r.rows});
}));

// No user-controlled endpoint can directly credit a wallet.
// Verified revenue must be credited by a trusted server-side
// payment/ad provider integration with unique event IDs.

app.post("/api/wallet/withdraw",auth,asyncRoute(async(req,res)=>{
  const amount=Number(req.body.amount);
  const method=String(req.body.method||"");
  const details=String(req.body.details||"").trim();

  if(!Number.isFinite(amount)||amount<100||amount>1000000||
     !["UPI","BANK"].includes(method)||!validText(details,500)){
    return res.status(400).json({message:"Invalid withdrawal request. Minimum ₹100."});
  }

  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const wallet=await client.query(
      "SELECT balance FROM rs_wallets WHERE user_id=$1 FOR UPDATE",
      [req.auth.id]
    );
    if(!wallet.rowCount||Number(wallet.rows[0].balance)<amount){
      await client.query("ROLLBACK");
      return res.status(400).json({message:"Insufficient available balance"});
    }

    await client.query(
      "UPDATE rs_wallets SET balance=balance-$1,updated_at=NOW() WHERE user_id=$2",
      [amount,req.auth.id]
    );
    const w=await client.query(
      `INSERT INTO rs_withdrawals(user_id,amount,method,details)
       VALUES($1,$2,$3,$4) RETURNING id,status`,
      [req.auth.id,amount,method,details]
    );
    await client.query(
      `INSERT INTO rs_ledger(user_id,type,amount,status,reference,description)
       VALUES($1,'withdrawal_request',$2,'pending',$3,'Withdrawal request')`,
      [req.auth.id,-amount,"withdrawal:"+w.rows[0].id]
    );
    await client.query("COMMIT");
    res.status(201).json({message:"Withdrawal request submitted",withdrawal:w.rows[0]});
  }catch(e){
    await client.query("ROLLBACK");
    throw e;
  }finally{client.release()}
}));

app.get("/api/withdrawals",auth,asyncRoute(async(req,res)=>{
  const r=await query(
    `SELECT id,amount,method,status,created_at
     FROM rs_withdrawals WHERE user_id=$1 ORDER BY created_at DESC`,
    [req.auth.id]
  );
  res.json({withdrawals:r.rows});
}));

// =======================================
// REFERRALS
// =======================================

app.get("/api/referrals",auth,asyncRoute(async(req,res)=>{
  const r=await query(`
    SELECT u.referral_code AS code,
    (SELECT COUNT(*) FROM rs_users x WHERE x.referred_by=u.id)::int AS count
    FROM rs_users u WHERE u.id=$1
  `,[req.auth.id]);
  res.json({referrals:r.rows[0]||{code:null,count:0}});
}));

// =======================================
// SPONSORED CAMPAIGNS
// =======================================

app.post("/api/campaigns",auth,asyncRoute(async(req,res)=>{
  const name=String(req.body.name||"").trim();
  const details=String(req.body.details||"").trim();
  if(!validText(name,200)||!validText(details,3000))
    return res.status(400).json({message:"Campaign name and details required"});

  const r=await query(
    `INSERT INTO rs_campaigns(user_id,name,details)
     VALUES($1,$2,$3) RETURNING id,status`,
    [req.auth.id,name,details]
  );
  res.status(201).json({message:"Campaign request submitted",campaign:r.rows[0]});
}));

// =======================================
// LIVE SESSION REQUESTS
// =======================================

app.post("/api/live",auth,asyncRoute(async(req,res)=>{
  const title=String(req.body.title||"").trim();
  if(!validText(title,200))return res.status(400).json({message:"Live title required"});

  const r=await query(
    `INSERT INTO rs_live_sessions(user_id,title)
     VALUES($1,$2) RETURNING id,status`,
    [req.auth.id,title]
  );
  res.status(201).json({message:"Live session request submitted",session:r.rows[0]});
}));

// =======================================
// GIFTS AND SUBSCRIPTIONS
// =======================================
// Payment provider is intentionally not simulated.
// Connect a real provider and verify its signed webhook
// before issuing a gift, subscription or wallet credit.

app.post("/api/gifts",auth,asyncRoute(async(req,res)=>{
  return res.status(503).json({
    message:"Gift payments are not configured yet. A verified payment gateway is required."
  });
}));

app.post("/api/subscriptions/checkout",auth,asyncRoute(async(req,res)=>{
  return res.status(503).json({
    message:"Subscription checkout is not configured yet. A verified payment gateway is required."
  });
}));

// =======================================
// NOTIFICATIONS
// =======================================

app.get("/api/notifications",auth,asyncRoute(async(req,res)=>{
  const r=await query(
    `SELECT id,message,read_at,created_at
     FROM rs_notifications WHERE user_id=$1
     ORDER BY created_at DESC LIMIT 100`,
    [req.auth.id]
  );
  res.json({notifications:r.rows});
}));

// =======================================
// ADMIN REVENUE DASHBOARD
// =======================================

app.get("/api/admin/revenue",auth,admin,asyncRoute(async(req,res)=>{
  const r=await query(`
    SELECT
      (SELECT COUNT(*) FROM rs_users)::int AS "totalUsers",
      COALESCE((SELECT SUM(amount) FROM rs_ledger
        WHERE type IN ('ad_revenue','subscription_revenue','sponsorship_revenue','gift_revenue')
        AND status='verified'),0) AS "totalRevenue",
      COALESCE((SELECT SUM(-amount) FROM rs_ledger
        WHERE type='creator_payout' AND status='verified'),0) AS "creatorPayouts",
      (SELECT COUNT(*) FROM rs_withdrawals
        WHERE status='pending')::int AS "pendingWithdrawals"
  `);
  res.json({data:r.rows[0]});
}));

// =======================================
// ERROR HANDLING
// =======================================

app.use((req,res)=>{
  res.status(404).json({message:"API route not found",path:req.path});
});

app.use((err,req,res,next)=>{
  console.error("Server error:",err.message);
  if(res.headersSent)return next(err);
  res.status(err.status||500).json({
    message:process.env.NODE_ENV==="production"
      ? "Server error. Please try again."
      : err.message
  });
});

// =======================================
// START SERVER
// =======================================

async function start(){
  try{
    await initDB();
    app.listen(PORT,"0.0.0.0",()=>{
      console.log("VINOD AVJS ROYAL SOCIAL running on port "+PORT);
    });
  }catch(err){
    console.error("Startup failed:",err);
    process.exit(1);
  }
}

start();
