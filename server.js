import express from "express";
import cors from "cors";
import mysql from "mysql2/promise";
import admin from "firebase-admin";
import dotenv from "dotenv";
import nodemailer from "nodemailer";
import sgMail from "@sendgrid/mail";

dotenv.config();
const app = express();
app.use(cors());
// Enable CORS for specific origins
// app.use(
//   cors({
//     origin: ["http://localhost:3000", "https://yourdomain.com"],
//     methods: ["GET", "POST", "PUT", "DELETE"],
//     credentials: true,
//   })
// );

app.use(express.json());

sgMail.setApiKey(process.env.SENDGRID_API_KEY);

// 🔑 init firebase-admin with service account

admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
  }),
});


// // 🔗 MySQL connection
// const pool = mysql.createPool({
//   host: process.env.DB_HOST,
//   user: process.env.DB_USER,
//   password: process.env.DB_PASS,
//   database: process.env.DB_NAME,
// });

// 🔗 MySQL connection (with safe defaults)
const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASS || "",
  database: process.env.DB_NAME || "investment_db",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

// ✅ Test DB connection on startup
(async () => {
  try {
    const [rows] = await pool.query("SELECT 1");
    console.log("✅ Database connected successfully");
  } catch (err) {
    console.error("❌ DB connection failed:", err.message);
  }
})();

// ✅ Middleware: Verify Firebase ID Token
async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const idToken = authHeader.split(" ")[1];
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    req.user = decoded;
    next();
  } catch (err) {
    console.error("❌ Token verification failed:", err);
    return res.status(401).json({ error: "Invalid token" });
  }
}

// 🔹 Reusable function to send greeting email
async function sendGreetingEmail({ email, name }) {
  if (!email) throw new Error("Email is required");

  const msg = {
    to: email,
    from: "rohan.developer2001@gmail.com", // verified SendGrid email
    subject: "Welcome to AI Investment Planner",
    text: `Hi ${name}, Welcome to AI Investment Planner! Our AI-powered tools help you discover smarter investment opportunities and calculate the best ways to maximize your returns.`,
    html: `
      <h2>Hi ${name},</h2>
      <p>Welcome to <strong>AI Investment Planner</strong>!</p>
      <p>Our AI-powered platform helps you discover smarter investment opportunities and calculate the best ways to maximize your returns.</p>
    `,
  };

  await sgMail.send(msg);
}

app.post("/api/users", verifyToken, async (req, res) => {
  const { uid, email, name, picture } = req.user;
  const conn = await pool.getConnection();

  try {
    // Check if user exists by firebase_uid
    const [rows] = await conn.execute(
      "SELECT id, uuid FROM users WHERE firebase_uid=? OR email=?",
      [uid, email]
    );

    let uuid;
    let isNewUser = false;

    if (rows.length === 0) {
      // New user
      isNewUser = true;

      // Generate unique 3-digit UUID
      let isUnique = false;
      while (!isUnique) {
        uuid = Math.floor(100 + Math.random() * 900); // 100–999
        const [check] = await conn.execute(
          "SELECT id FROM users WHERE uuid=?",
          [uuid]
        );
        if (check.length === 0) isUnique = true;
      }

      // ✅ Send greeting email BEFORE insert
      await sendGreetingEmail({ email, name });

      // ✅ Insert new user (if duplicate email somehow appears, update instead)
      await conn.execute(
        `INSERT INTO users (firebase_uid, name, email, photo_url, uuid, last_login) 
         VALUES (?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE 
           firebase_uid=VALUES(firebase_uid),
           name=VALUES(name),
           photo_url=VALUES(photo_url),
           last_login=NOW()`,
        [uid, name, email, picture, uuid]
      );
    } else {
      // Existing user → keep same UUID
      uuid = rows[0].uuid;
      await conn.execute(
        "UPDATE users SET name=?, email=?, photo_url=?, last_login=NOW() WHERE firebase_uid=? OR email=?",
        [name, email, picture, uid, email]
      );
    }

    res.json({
      success: true,
      message: "User saved/updated successfully",
      uuid,
      isNewUser,
    });
  } catch (err) {
    console.error("❌ Database error:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    conn.release();
  }
});


// ✅ API: Save/Update Report
app.post("/api/save-report", verifyToken, async (req, res) => {
  const { uid } = req.user; // firebase UID
  const { results, formData } = req.body; // array of instruments

  const conn = await pool.getConnection();
  try {
    // Get uuid for logged-in user
    const [userRows] = await conn.execute(
      "SELECT uuid FROM users WHERE firebase_uid=?",
      [uid]
    );
    if (userRows.length === 0) {
      return res.status(400).json({ error: "User not found" });
    }
    const uuid = userRows[0].uuid;

    const reportTimestamp = new Date();

    // Get next report_group_id for this user
    const [rows] = await conn.execute(
      "SELECT IFNULL(MAX(report_group_id), 0) + 1 AS nextId FROM reports WHERE uuid=?",
      [uuid]
    );
    const report_group_id = rows[0].nextId;

    // Insert new results
    for (const r of results) {
      await conn.execute(
        `INSERT INTO reports 
         (uuid, report_group_id, instrument, riskLevel, estimatedAnnualReturn, taxability, taxRate, pros, cons, achievableGoals, age, riskAppetite, investmentType, amount, period, created_at) 
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuid,
          report_group_id,
          r.instrument,
          r.riskLevel,
          r.estimatedAnnualReturn,
          r.taxability,
          r.taxRate,
          JSON.stringify(r.pros || []),
          JSON.stringify(r.cons || []),
          r.achievableGoals,
          formData.age,
          formData.riskAppetite,
          formData.investmentType,
          formData.amount,
          formData.period,
          reportTimestamp,
        ]
      );
    }

    res.json({ success: true, message: "Report saved/updated successfully" });
  } catch (err) {
    console.error("❌ Report save failed:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    conn.release();
  }
});

// Get full report history (all groups + instruments)
app.get("/api/report-history", verifyToken, async (req, res) => {
  const { uid } = req.user;
  const conn = await pool.getConnection();

  try {
    // Get user uuid
    const [userRows] = await conn.execute(
      "SELECT uuid FROM users WHERE firebase_uid=?",
      [uid]
    );
    if (userRows.length === 0) {
      return res.status(400).json({ error: "User not found" });
    }
    const uuid = userRows[0].uuid;

    // Fetch all reports ordered by group + created_at
    const [rows] = await conn.execute(
      `SELECT * 
       FROM reports
       WHERE uuid=?
       ORDER BY report_group_id DESC, id ASC`,
      [uuid]
    );

    // Group by report_group_id
    const grouped = {};
    rows.forEach(r => {
      if (!grouped[r.report_group_id]) {
        grouped[r.report_group_id] = {
          report_group_id: r.report_group_id,
          created_at: r.created_at,
          age: r.age,
          riskAppetite: r.riskAppetite,
          investmentType: r.investmentType,
          amount: r.amount,
          period: r.period,
          instruments: []
        };
      }
      grouped[r.report_group_id].instruments.push({
        instrument: r.instrument,
        riskLevel: r.riskLevel,
        estimatedAnnualReturn: r.estimatedAnnualReturn,
        taxability: r.taxability,
        taxRate: r.taxRate,
        pros: r.pros,
        cons: r.cons,
        achievableGoals: r.achievableGoals
      });
    });

    // Convert object → array sorted by latest group first
    const history = Object.values(grouped).sort(
      (a, b) => new Date(b.created_at) - new Date(a.created_at)
    );

    res.json({ success: true, history });
  } catch (err) {
    console.error("❌ Fetch history failed:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    conn.release();
  }
});


// API route to send greeting email
app.post("/send-greeting", async (req, res) => {
  const { email, name } = req.body; // React will send these

  if (!email) {
    return res.status(400).json({ error: "Email is required" });
  }

  const msg = {
    to: email,
    from: "rohan.developer2001@gmail.com", // must be verified in SendGrid
    subject: "Welcome to AI Investment Planner",
    text: `Hi ${name}, 
    Welcome to AI Investment Planner! Our AI-powered tools help you discover smarter investment opportunities and calculate the best ways to maximize your returns.`,

    html: `
    <h2>Hi ${name},</h2>
    <p>Welcome to <strong>AI Investment Planner</strong>!</p>
    <p>Our AI-powered platform helps you discover smarter investment opportunities and calculate the best ways to maximize your returns.</p>
  `,
  };

  try {
    await sgMail.send(msg);
    res.status(200).json({ success: true, message: "Greeting email sent!" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "Error sending email" });
  }
});

app.listen(5000, () => {
  console.log("Backend running on http://localhost:5000");
});
