// Private files (driving licence, Aadhaar photos). They are NOT served by
// Nginx. The database stores only a key such as "documents/1764-uuid.jpg".
// Anyone who should see a file gets a short-lived signed link from the API.
//
// ENV:
//   PRIVATE_UPLOAD_DIR   folder on the server, e.g. /var/www/carlust-private
//   FILE_LINK_SECRET     secret used to sign links (set a long random value on the VPS)
//   API_PUBLIC_BASE_URL  e.g. https://api.carlust.in

const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const PRIVATE_DIR = process.env.PRIVATE_UPLOAD_DIR || path.join(__dirname, "..", "private-uploads");
const API_BASE = (process.env.API_PUBLIC_BASE_URL || "https://api.carlust.in").replace(/\/$/, "");
const TTL_SECONDS = 10 * 60;

let secret = process.env.FILE_LINK_SECRET;
if (!secret) {
  secret = crypto.randomBytes(32).toString("hex");
  console.warn("FILE_LINK_SECRET is not set: signed file links will stop working after a restart.");
}

const SAFE_FOLDER = /^[a-z0-9-]+$/i;
const SAFE_KEY = /^[a-z0-9-]+\/[a-z0-9._-]+$/i; // folder/filename, nothing else

/** Saves an uploaded file privately. Returns the key to store in the database. */
const savePrivate = async (file, folder) => {
  if (!file || !Buffer.isBuffer(file.buffer)) throw new Error("Invalid file buffer");
  if (!SAFE_FOLDER.test(folder)) throw new Error("Invalid folder");
  const ext = path.extname(file.originalname || "").toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 10);
  const name = `${Date.now()}-${crypto.randomUUID()}${ext}`;
  const dir = path.join(PRIVATE_DIR, folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), file.buffer, { mode: 0o600 });
  return `${folder}/${name}`;
};

const sign = (key, exp) =>
  crypto.createHmac("sha256", secret).update(`${key}|${exp}`).digest("base64url");

/** Temporary link for a stored key. Values that are already full URLs are returned unchanged. */
const signedUrl = (value) => {
  if (!value) return null;
  const v = String(value);
  if (/^https?:\/\//i.test(v)) return v; // old links kept as they are
  if (!SAFE_KEY.test(v)) return null;
  const exp = Math.floor(Date.now() / 1000) + TTL_SECONDS;
  return `${API_BASE}/api/files/private?key=${encodeURIComponent(v)}&exp=${exp}&sig=${sign(v, exp)}`;
};

/** Checks a link's signature and expiry. */
const verifyLink = (key, exp, sig) => {
  if (!SAFE_KEY.test(String(key || ""))) return false;
  const e = Number(exp);
  if (!Number.isFinite(e) || e < Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(sign(key, e));
  const given = Buffer.from(String(sig || ""));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
};

/** Full path of a stored key (only for keys that passed SAFE_KEY). */
const filePath = (key) => path.join(PRIVATE_DIR, key);

module.exports = { savePrivate, signedUrl, verifyLink, filePath, PRIVATE_DIR };
