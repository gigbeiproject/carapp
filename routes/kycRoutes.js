const express = require("express");
const { protect } = require("../middleware/auth");
const kyc = require("../controllers/kycController");

const router = express.Router();

// Automatic identity verification (Aadhaar OTP + Driving Licence).
// Manual upload stays at POST /api/auth/upload-documents.
router.get("/status", protect, kyc.getStatus);
router.post("/aadhaar/send-otp", protect, kyc.sendAadhaarOtp);
router.post("/aadhaar/verify-otp", protect, kyc.verifyAadhaarOtp);
router.post("/driving-licence/verify", protect, kyc.verifyDrivingLicence);

// DigiLocker (KYC_PROVIDER=setu): start → user consents on DigiLocker → callback.
router.post("/digilocker/start", protect, kyc.startDigilocker);
router.get("/digilocker/callback", kyc.digilockerCallback); // public: DigiLocker redirects here

module.exports = router;
