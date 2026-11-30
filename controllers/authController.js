const db = require("../config/db");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const twilio = require("twilio");
const { savePrivate } = require("../utils/privateFiles");
const uploadFile = require("../utils/uploadFile");
const axios = require("axios");

require("dotenv").config({ path: "../.env" }); // if .env is in parent folder


// Twilio client setup
console.log("SID:", process.env.TWILIO_ACCOUNT_SID);
console.log("TOKEN:", process.env.TWILIO_AUTH_TOKEN);
console.log("PHONE:", process.env.TWILIO_PHONE_NUMBER);

const client = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);


// Generate 4-digit OTP
const generateOTP = () =>
  Math.floor(1000 + Math.random() * 9000).toString();

/**
 * Send OTP Controller
 */


// exports.sendOtp = async (req, res) => {
//   const { phoneNumber } = req.body;

//   if (!phoneNumber) {
//     return res.status(400).json({ error: "Phone number is required" });
//   }

//   try {
//     let otp;

//     // 🧪 TEST MODE (Fixed OTP Only for Developer)
//     if (phoneNumber === "+911111111111") {
//       otp = "1234";
//     } else {
//       otp = generateOTP();
//     }

//     // 🚫 Do NOT send SMS for test number
//     if (phoneNumber !== "+911111111111") {
//       await client.messages.create({
//         body: `Your verification code is ${otp}`,
//         from: process.env.TWILIO_PHONE_NUMBER,
//         to: phoneNumber.startsWith("+") ? phoneNumber : `+91${phoneNumber}`,
//       });
//     }

//     // ✅ Save OTP in DB
//     await db.execute(
//       `INSERT INTO otps (phoneNumber, otp, expiresAt)
//        VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))
//        ON DUPLICATE KEY UPDATE otp = VALUES(otp), expiresAt = VALUES(expiresAt)`,
//       [phoneNumber, otp]
//     );

//     res.json({
//       success: true,
//       message:
//         phoneNumber === "1111111111"
//           ? "OTP generated in test mode"
//           : "OTP sent successfully",
//     });
//   } catch (error) {
//     console.error("Send OTP error:", error);
//     res.status(500).json({ error: "Failed to send OTP" });
//   }
// };




exports.sendOtp = async (req, res) => {
  const { phoneNumber } = req.body;

  if (!phoneNumber) {
    return res.status(400).json({ error: "Phone number is required" });
  }

  try {
    let otp;

    // 🧪 TEST MODE
    if (phoneNumber === "+911111111111" || phoneNumber === "1111111111") {
      otp = "1234";
    } else {
      otp = generateOTP();
    }

    // 🚫 Skip SMS for test number
    if (
      phoneNumber !== "+911111111111" &&
      phoneNumber !== "1111111111"
    ) {
      const mobile = phoneNumber.startsWith("+91")
        ? phoneNumber.replace("+91", "")
        : phoneNumber;

      // 🔥 Fast2SMS DLT API call
      await axios.get("https://www.fast2sms.com/dev/bulkV2", {
        params: {
          authorization: process.env.FAST2SMS_API_KEY,
          route: "dlt",
          sender_id: "CARLUS",          // ✅ DLT approved sender id
          message: "208889",            // ✅ DLT template ID
          variables_values: otp,        // OTP replaces {#var#}
          numbers: mobile,
        },
      });
    }

    // ✅ Save OTP in DB
    await db.execute(
      `INSERT INTO otps (phoneNumber, otp, expiresAt)
       VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))
       ON DUPLICATE KEY UPDATE otp = VALUES(otp), expiresAt = VALUES(expiresAt)`,
      [phoneNumber, otp]
    );

    res.json({
      success: true,
      message:
        phoneNumber === "1111111111" || phoneNumber === "+911111111111"
          ? "OTP generated in test mode"
          : "OTP sent successfully",
    });
  } catch (error) {
    console.error("Send OTP error:", error.response?.data || error.message);
    res.status(500).json({ error: "Failed to send OTP" });
  }
};






exports.verifyOtp = async (req, res) => {
  const { phoneNumber, otp } = req.body;

  if (!phoneNumber || !otp) {
    return res.status(400).json({ error: "Phone number and OTP are required" });
  }

  try {
    const [rows] = await db.execute(
      "SELECT * FROM otps WHERE phoneNumber = ? AND otp = ? AND expiresAt > NOW()",
      [phoneNumber, otp]
    );

    if (rows.length === 0) {
      return res.status(400).json({ error: "Invalid or expired OTP" });
    }

    // Check if user already exists
    const [userRows] = await db.execute(
      "SELECT * FROM users WHERE phoneNumber = ?",
      [phoneNumber]
    );

    let user;
    if (userRows.length === 0) {
      // New user → register
      const id = uuidv4();
      await db.execute(
        "INSERT INTO users (id, phoneNumber, role, updatedAt) VALUES (?, ?, ?, NOW())",
        [id, phoneNumber, "USER"]
      );
      user = { id, phoneNumber, role: "USER" };
    } else {
      user = userRows[0];
    }

    // Generate JWT
    console.log("JWT_SECRET check:", process.env.JWT_SECRET);

    const token = jwt.sign(
      { id: user.id, phoneNumber: user.phoneNumber, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: "365d" }
    );


    res.json({
      success: true,
      message: userRows.length === 0 ? "User registered" : "User logged in",
      token,
      user,
    });
  } catch (error) {
    console.error("Verify OTP error:", error);
    res.status(500).json({ error: "Server error" });
  }
};



exports.getProfile = async (req, res) => {
  try {
    const userId = req.user.id; // from verifyToken middleware

    // 1️⃣ Fetch basic user info
    const [rows] = await db.execute(
      "SELECT id, phoneNumber, role, name, email, dob, profilePic, isVerified FROM users WHERE id = ?",
      [userId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "User not found" });
    }

    const user = rows[0];

    // 2️⃣ Check if user has added any car
    const [cars] = await db.execute(
      "SELECT id FROM cars WHERE userId = ? LIMIT 1",
      [userId]
    );
    user.isHost = cars.length > 0;

    // 3️⃣ Check if user has expoPushToken in user_tokens
    const [tokens] = await db.execute(
      "SELECT id FROM user_tokens WHERE userId = ? LIMIT 1",
      [userId]
    );
    user.notification = tokens.length > 0; // true = notification ON, false = OFF

    // Verification state for the app/website (NOT_VERIFIED | VERIFYING | VERIFIED).
    try {
      const kyc = await require("./kycController").statusPayload(userId);
      user.identityVerificationStatus = kyc.status;
      user.documentsSubmittedForReview = kyc.status === "VERIFYING";
      user.verificationMethod = kyc.method;
    } catch (kycErr) {
      console.error("Profile KYC status failed:", kycErr.message);
    }

    res.json({ success: true, user });

  } catch (error) {
    console.error("Get profile error:", error);
    res.status(500).json({ success: false, error: "Server error" });
  }
};


exports.updateProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const { name, email, phoneNumber } = req.body;

    if (!name && !email && !phoneNumber && !req.file) {
      return res.status(400).json({
        success: false,
        message: "No update fields provided",
      });
    }

    const fields = [];
    const values = [];

    if (name) {
      fields.push("name = ?");
      values.push(name);
    }
    if (email) {
      fields.push("email = ?");
      values.push(email);
    }
    if (phoneNumber) {
      fields.push("phoneNumber = ?");
      values.push(phoneNumber);
    }

    // ✅ Upload S3 image
    if (req.file) {
      const profileUrl = await uploadFile(req.file, "profileImages");
      fields.push("profilePic = ?");
      values.push(profileUrl);
    }

    values.push(userId);

    const sql = `UPDATE users SET ${fields.join(", ")} WHERE id = ?`;
    await db.execute(sql, values);

    // ❗ Use correct DB field: profilePic
    const [updatedUser] = await db.execute(
      "SELECT id, name, email, phoneNumber, role, isVerified, profilePic FROM users WHERE id = ?",
      [userId]
    );

    res.json({
      success: true,
      message: "Profile updated successfully",
      user: updatedUser[0],
    });

  } catch (error) {
    console.error("Update profile error:", error);
    res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};


exports.deleteAccount = async (req, res) => {
  const connection = await db.getConnection();
  await connection.beginTransaction();

  try {
    const userId = req.user.id; // from JWT middleware

    // 1️⃣ Check for active bookings (CONFIRMED or START)
    const [activeBookings] = await connection.execute(
      `SELECT COUNT(*) AS count FROM reservations 
       WHERE userId = ? AND status IN ('CONFIRMED', 'START')`,
      [userId]
    );

    if (activeBookings[0].count > 0) {
      return res.status(400).json({
        success: false,
        message: "You cannot delete your account while you have active bookings.",
      });
    }

    // 2️⃣ Delete related data (optional cleanup)
    await connection.execute("DELETE FROM reservations WHERE userId = ?", [userId]);
    await connection.execute("DELETE FROM car_reviews WHERE userId = ?", [userId]);
    await connection.execute("DELETE FROM car_favorites WHERE userId = ?", [userId]);
    await connection.execute("DELETE FROM cars WHERE userId = ?", [userId]);

    // 3️⃣ Delete user account
    await connection.execute("DELETE FROM users WHERE id = ?", [userId]);

    await connection.commit();
    res.json({ success: true, message: "Account deleted successfully." });
  } catch (err) {
    await connection.rollback();
    console.error("Error deleting account:", err);
    res.status(500).json({
      success: false,
      message: "Error deleting account",
      error: err.message,
    });
  } finally {
    connection.release();
  }
};


// DELETE Expo Push Token
exports.deleteDeviceToken = async (req, res) => {
  try {
    const userId = req.user.id; // from your JWT auth middleware

    // Delete all tokens of logged-in user
    const [result] = await db.execute(
      "DELETE FROM user_tokens WHERE userId = ?",
      [userId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: "No device token found for this user",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Device token(s) deleted successfully",
    });

  } catch (err) {
    console.error("Delete token error:", err);
    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
      error: err.message,
    });
  }
};



exports.uploadDocuments = async (req, res) => {
  try {
    const userId = req.user.id;

    if (!req.files || Object.keys(req.files).length === 0) {
      return res.status(400).json({
        success: false,
        message: "No documents provided",
      });
    }

    const fields = [];
    const values = [];

    // Documents are private: stored on the server, served only through signed links.
    const uploadToS3 = (file, folder) => savePrivate(file, folder); // returns a key, e.g. documents/....jpg

    // 1️⃣ Driving License Front
    if (req.files.drivingLicenseImg) {
      const url = await uploadToS3(req.files.drivingLicenseImg[0], "documents");
      fields.push("drivingLicenseImg = ?");
      values.push(url);
    }

    // 2️⃣ Driving License Back
    if (req.files.drivingLicenseBackImg) {
      const url = await uploadToS3(req.files.drivingLicenseBackImg[0], "documents");
      fields.push("drivingLicenseBackImg = ?");
      values.push(url);
    }

    // 3️⃣ ID Proof Front
    if (req.files.idProofImg) {
      const url = await uploadToS3(req.files.idProofImg[0], "documents");
      fields.push("idProofImg = ?");
      values.push(url);
    }

    // 4️⃣ ID Proof Back
    if (req.files.idProofBackImg) {
      const url = await uploadToS3(req.files.idProofBackImg[0], "documents");
      fields.push("idProofBackImg = ?");
      values.push(url);
    }

    if (fields.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid document fields provided",
      });
    }

    values.push(userId);

    // Update DB
    const sql = `UPDATE users SET ${fields.join(", ")} WHERE id = ?`;
    await db.execute(sql, values);

    // Manual verification: hand over to the admin for review.
    await require("./kycController").markManualSubmitted(userId);

    // Fetch updated user docs
    const [updatedUser] = await db.execute(
      `SELECT drivingLicenseImg, drivingLicenseBackImg, idProofImg, idProofBackImg 
       FROM users WHERE id = ?`,
      [userId]
    );

    res.json({
      success: true,
      message: "Documents uploaded successfully",
      documents: updatedUser[0],
    });

  } catch (error) {
    console.error("Document Upload Error:", error);
    res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};





