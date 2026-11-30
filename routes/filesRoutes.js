const express = require("express");
const files = require("../controllers/fileController");

const router = express.Router();

// Public route, but every request must carry a valid signed link (see utils/privateFiles.js).
router.get("/private", files.servePrivateFile);

module.exports = router;
