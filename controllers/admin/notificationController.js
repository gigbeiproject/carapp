// Admin broadcast notifications: the admin types a title + message in the
// admin panel and it goes out as a push to every registered app device.
// Each broadcast is saved so the website can show it in its notifications bell.

const crypto = require("crypto");
const db = require("../../config/db");
const { sendPushToTokens } = require("../../utils/pushNotification");
const { parsePagination, buildPaginationMeta } = require("../../utils/pagination");

const AUDIENCES = ["ALL", "HOSTS", "CUSTOMERS"];

let tableReady = false;
const ensureTable = async () => {
  if (tableReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS broadcast_notifications (
      id CHAR(36) NOT NULL PRIMARY KEY,
      title VARCHAR(120) NOT NULL,
      body VARCHAR(1000) NOT NULL,
      link VARCHAR(500) NULL,
      audience ENUM('ALL','HOSTS','CUSTOMERS') NOT NULL DEFAULT 'ALL',
      deviceCount INT NOT NULL DEFAULT 0,
      successCount INT NOT NULL DEFAULT 0,
      failureCount INT NOT NULL DEFAULT 0,
      sentBy VARCHAR(191) NULL,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_broadcast_created (createdAt)
    )`);
  tableReady = true;
};

/** Device tokens for an audience. Host = a user who has listed at least one car. */
const tokensFor = async (audience) => {
  const [rows] = await db.query("SELECT userId, expoPushToken FROM user_tokens");
  if (audience === "ALL") return rows.map((r) => r.expoPushToken);
  // Compared in JS to avoid collation mismatches between user_tokens and cars.
  const [hostRows] = await db.query("SELECT DISTINCT userId FROM cars WHERE userId IS NOT NULL");
  const hosts = new Set(hostRows.map((h) => String(h.userId)));
  return rows
    .filter((r) => (audience === "HOSTS" ? hosts.has(String(r.userId)) : !hosts.has(String(r.userId))))
    .map((r) => r.expoPushToken);
};

/** Only http(s) links or in-site paths like "/explore". */
const cleanLink = (v) => {
  const s = String(v || "").trim().slice(0, 500);
  if (!s) return null;
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  return /^https?:\/\//i.test(s) ? s : null;
};

// POST /admin/notifications  { title, body, link?, audience? }
exports.sendBroadcast = async (req, res) => {
  try {
    const title = String(req.body?.title || "").trim();
    const body = String(req.body?.body || "").trim();
    const audience = AUDIENCES.includes(String(req.body?.audience || "").toUpperCase())
      ? String(req.body.audience).toUpperCase()
      : "ALL";
    const link = cleanLink(req.body?.link);

    if (!title || title.length > 120) {
      return res.status(400).json({ success: false, message: "Title is required (max 120 characters)." });
    }
    if (!body || body.length > 1000) {
      return res.status(400).json({ success: false, message: "Message is required (max 1000 characters)." });
    }
    if (req.body?.link && !link) {
      return res.status(400).json({ success: false, message: "Link must start with https:// or /" });
    }

    await ensureTable();
    const id = crypto.randomUUID();
    const tokens = await tokensFor(audience);
    const result = await sendPushToTokens(tokens, {
      title,
      body,
      data: { type: "ADMIN_BROADCAST", broadcastId: id, ...(link ? { link } : {}) },
    });

    await db.query(
      `INSERT INTO broadcast_notifications (id, title, body, link, audience, deviceCount, successCount, failureCount, sentBy)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, title, body, link, audience, result.devices, result.success, result.failure, req.user?.id ? String(req.user.id) : null]
    );

    console.log(`📣 Broadcast "${title}" → ${audience}: ${result.success}/${result.devices} delivered`);
    res.json({ success: true, data: { id, title, body, link, audience, ...result } });
  } catch (err) {
    console.error("Error sending broadcast:", err);
    res.status(500).json({ success: false, message: "Could not send the notification." });
  }
};

// GET /admin/notifications?page=&limit=
exports.listBroadcasts = async (req, res) => {
  try {
    await ensureTable();
    const { page, limit, offset } = parsePagination(req.query);
    const [[{ total }]] = await db.query("SELECT COUNT(*) AS total FROM broadcast_notifications");
    const [[{ devices }]] = await db.query("SELECT COUNT(DISTINCT expoPushToken) AS devices FROM user_tokens");
    const [rows] = await db.query(
      "SELECT * FROM broadcast_notifications ORDER BY createdAt DESC LIMIT ? OFFSET ?",
      [limit, offset]
    );
    res.json({ success: true, data: rows, registeredDevices: Number(devices), pagination: buildPaginationMeta(page, limit, total) });
  } catch (err) {
    console.error("Error listing broadcasts:", err);
    res.status(500).json({ success: false, message: "Could not load notifications." });
  }
};

// GET /api/notification/broadcasts?limit=  (public — for the website's bell)
exports.publicBroadcasts = async (req, res) => {
  try {
    await ensureTable();
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const [rows] = await db.query(
      `SELECT id, title, body, link, createdAt FROM broadcast_notifications
        WHERE audience = 'ALL' ORDER BY createdAt DESC LIMIT ?`,
      [limit]
    );
    res.set("Cache-Control", "public, max-age=60");
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("Error loading public broadcasts:", err);
    res.status(500).json({ success: false, message: "Could not load notifications." });
  }
};
