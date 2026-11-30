// Small key/value settings the admin can change at runtime (no redeploy),
// e.g. switching automatic KYC on/off. Cached briefly per server instance.

const db = require("../config/db");

const CACHE_MS = 30 * 1000;
const cache = new Map(); // key -> { value, at }
let tableReady = false;

const ensureTable = async () => {
  if (tableReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      settingKey VARCHAR(100) NOT NULL PRIMARY KEY,
      settingValue VARCHAR(1000) NULL,
      updatedBy VARCHAR(191) NULL,
      updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);
  tableReady = true;
};

/** Stored value, or `fallback` when unset / the DB can't be read. */
const getSetting = async (key, fallback = null) => {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value ?? fallback;
  try {
    await ensureTable();
    const [[row]] = await db.query("SELECT settingValue FROM app_settings WHERE settingKey = ?", [key]);
    const value = row ? row.settingValue : null;
    cache.set(key, { value, at: Date.now() });
    return value ?? fallback;
  } catch (err) {
    console.error(`getSetting(${key}) failed:`, err.message);
    return fallback;
  }
};

const setSetting = async (key, value, updatedBy = null) => {
  await ensureTable();
  await db.query(
    `INSERT INTO app_settings (settingKey, settingValue, updatedBy) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE settingValue = VALUES(settingValue), updatedBy = VALUES(updatedBy)`,
    [key, value == null ? null : String(value), updatedBy]
  );
  cache.set(key, { value: value == null ? null : String(value), at: Date.now() });
};

module.exports = { getSetting, setSetting };
