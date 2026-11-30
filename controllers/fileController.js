// GET /api/files/private?key=...&exp=...&sig=...
// Serves a private file only when the signed link is valid and not expired.
const { verifyLink, filePath } = require("../utils/privateFiles");

exports.servePrivateFile = (req, res) => {
  const { key, exp, sig } = req.query;
  if (!verifyLink(key, exp, sig)) {
    return res.status(403).json({ success: false, message: "Link expired or invalid" });
  }
  res.set("Cache-Control", "private, no-store");
  res.set("X-Content-Type-Options", "nosniff");
  res.sendFile(filePath(String(key)), (err) => {
    if (err && !res.headersSent) res.status(404).json({ success: false, message: "File not found" });
  });
};
