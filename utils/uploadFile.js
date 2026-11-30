// Saves an uploaded file (multer memory buffer) to the server's upload folder
// and returns its public URL. Served by Nginx at UPLOAD_PUBLIC_BASE_URL.
//
// ENV:
//   UPLOAD_DIR              folder on the server, e.g. /var/www/carlust-uploads
//   UPLOAD_PUBLIC_BASE_URL  public URL of that folder, e.g. https://api.carlust.in/uploads

const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const UPLOAD_DIR = process.env.UPLOAD_DIR || "/var/www/carlust-uploads";
const PUBLIC_BASE = (process.env.UPLOAD_PUBLIC_BASE_URL || "https://api.carlust.in/uploads").replace(/\/$/, "");

// Folder names are fixed in our code, but still refuse anything odd.
const SAFE_FOLDER = /^[a-z0-9-]+$/i;

/**
 * @param {{buffer: Buffer, originalname?: string, mimetype?: string}} file
 * @param {string} folder e.g. "car-images", "profileImages", "bookings"
 * @returns {Promise<string>} public URL
 */
const uploadFile = async (file, folder) => {
  if (!file || !Buffer.isBuffer(file.buffer)) throw new Error("Invalid file buffer");
  if (!SAFE_FOLDER.test(folder)) throw new Error("Invalid upload folder");

  const ext = path.extname(file.originalname || "").toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 10);
  const name = `${Date.now()}-${crypto.randomUUID()}${ext}`;

  const dir = path.join(UPLOAD_DIR, folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), file.buffer);

  return `${PUBLIC_BASE}/${folder}/${name}`;
};

module.exports = uploadFile;
