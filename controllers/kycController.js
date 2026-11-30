// Identity verification: AUTOMATIC (Aadhaar OTP e-KYC + Driving Licence
// lookup via utils/kycProvider) or MANUAL (photo upload → admin review, the
// existing /api/auth/upload-documents flow).
//
// Automatic approval happens only when BOTH documents are verified and:
//   - the names on Aadhaar and DL match,
//   - the DL is valid today and covers cars (LMV),
//   - the person is at least KYC_MIN_AGE (default 21, per the Terms).
// Otherwise the user moves to MANUAL_REVIEW for the admin.
//
// Privacy: the full Aadhaar number is never stored — only its last 4 digits
// and the provider's reference id.

const db = require("../config/db");
const crypto = require("crypto");
const { adapter, isAutoAvailable, KycError, PROVIDER, FLOW } = require("../utils/kycProvider");
const { sendPushToUser } = require("../utils/pushNotification");
const { getSetting, setSetting } = require("../utils/appSettings");

/** Admin switch (Settings → Automatic KYC). Default ON. */
const KYC_SWITCH = "kyc_auto_enabled";
const adminSwitchOn = async () => (await getSetting(KYC_SWITCH, "true")) !== "false";

/** Automatic KYC is shown only when the provider is configured AND the admin switch is on. */
const autoOn = async () => isAutoAvailable() && (await adminSwitchOn());

const MIN_AGE = Number(process.env.KYC_MIN_AGE || 21);
const OTP_LIMIT = 3; // OTP sends per 15 minutes
const DL_LIMIT = 5; // DL checks per hour

let tableReady = false;
const ensureTable = async () => {
  if (tableReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_kyc (
      userId VARCHAR(191) NOT NULL PRIMARY KEY,
      method ENUM('AUTO','MANUAL') NULL,
      status ENUM('NOT_STARTED','IN_PROGRESS','VERIFIED','MANUAL_REVIEW') NOT NULL DEFAULT 'NOT_STARTED',
      reviewReason VARCHAR(255) NULL,
      aadhaarLast4 CHAR(4) NULL,
      aadhaarName VARCHAR(191) NULL,
      aadhaarDob VARCHAR(10) NULL,
      aadhaarGender VARCHAR(10) NULL,
      aadhaarRefId VARCHAR(191) NULL,
      aadhaarPendingLast4 CHAR(4) NULL,
      aadhaarOtpCount INT NOT NULL DEFAULT 0,
      aadhaarOtpWindowAt DATETIME NULL,
      aadhaarVerifiedAt DATETIME NULL,
      dlNumber VARCHAR(32) NULL,
      dlName VARCHAR(191) NULL,
      dlDob VARCHAR(10) NULL,
      dlValidTill VARCHAR(10) NULL,
      dlClasses VARCHAR(255) NULL,
      dlAttemptCount INT NOT NULL DEFAULT 0,
      dlAttemptWindowAt DATETIME NULL,
      dlVerifiedAt DATETIME NULL,
      provider VARCHAR(32) NULL,
      verifiedAt DATETIME NULL,
      digilockerRequestId VARCHAR(64) NULL,
      digilockerState CHAR(32) NULL,
      digilockerReturnUrl VARCHAR(500) NULL,
      pendingDlNumber VARCHAR(32) NULL,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_kyc_digilocker_state (digilockerState)
    )`);
  // Tables created before the DigiLocker flow existed: add its columns.
  const [cols] = await db.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_kyc'"
  );
  const have = new Set(cols.map((c) => c.COLUMN_NAME));
  const add = [
    ["digilockerRequestId", "VARCHAR(64) NULL"],
    ["digilockerState", "CHAR(32) NULL"],
    ["digilockerReturnUrl", "VARCHAR(500) NULL"],
    ["pendingDlNumber", "VARCHAR(32) NULL"],
  ].filter(([c]) => !have.has(c));
  for (const [c, type] of add) await db.query(`ALTER TABLE user_kyc ADD COLUMN ${c} ${type}`);
  tableReady = true;
};

const getRow = async (userId) => {
  await ensureTable();
  const [[row]] = await db.query("SELECT * FROM user_kyc WHERE userId = ?", [String(userId)]);
  return row || null;
};

/** Insert-or-update a user's KYC row with the given columns. */
const upsert = async (userId, fields) => {
  await ensureTable();
  const cols = Object.keys(fields);
  const sets = cols.map((c) => `${c} = VALUES(${c})`).join(", ");
  await db.query(
    `INSERT INTO user_kyc (userId, ${cols.join(", ")}) VALUES (?, ${cols.map(() => "?").join(", ")})
     ON DUPLICATE KEY UPDATE ${sets}`,
    [String(userId), ...cols.map((c) => fields[c])]
  );
};

// ---------- rules ----------
const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "shri", "smt", "sri", "kumari"]);
const nameTokens = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !TITLES.has(t));

/** Tolerant name match: same first name and most words in common (initials count). */
const namesMatch = (a, b) => {
  const x = nameTokens(a);
  const y = nameTokens(b);
  if (!x.length || !y.length) return false;
  const same = (p, q) => p === q || (p.length === 1 && q.startsWith(p)) || (q.length === 1 && p.startsWith(q));
  if (!same(x[0], y[0])) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  const hits = short.filter((t) => long.some((u) => same(t, u))).length;
  return hits / short.length >= 0.75;
};

const ageOn = (dob, today = new Date()) => {
  const d = new Date(`${dob}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  let age = today.getUTCFullYear() - d.getUTCFullYear();
  const m = today.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && today.getUTCDate() < d.getUTCDate())) age--;
  return age;
};

/** Car licence classes: LMV / LMV-NT / LMV-TR / "M/CAR" (older licences). Bike-only (MCWG) doesn't count. */
const coversCars = (classes) => classes.some((c) => /LMV|M\/CAR|MOTOR\s*CAR/i.test(String(c).trim()));

/** After each automatic step: approve, or hand over to the admin with a reason. */
const finalize = async (userId) => {
  const k = await getRow(userId);
  if (!k?.aadhaarVerifiedAt || !k?.dlVerifiedAt) {
    await upsert(userId, { method: "AUTO", status: "IN_PROGRESS" });
    return { status: "IN_PROGRESS" };
  }
  const problems = [];
  if (!namesMatch(k.aadhaarName, k.dlName)) problems.push("Name on Aadhaar and driving licence don't match");
  if (k.aadhaarDob && k.dlDob && k.aadhaarDob !== k.dlDob) problems.push("Date of birth on Aadhaar and driving licence don't match");
  if (!k.dlValidTill) problems.push("Driving licence validity could not be read");
  else if (new Date(`${k.dlValidTill}T23:59:59Z`) < new Date()) problems.push("Driving licence has expired");
  if (!k.dlClasses) problems.push("Driving licence vehicle class could not be read");
  else if (!coversCars(String(k.dlClasses).split(","))) problems.push("Driving licence doesn't cover cars (LMV)");
  const age = ageOn(k.aadhaarDob || k.dlDob);
  if (age != null && age < MIN_AGE) problems.push(`Renter must be at least ${MIN_AGE} years old`);

  if (problems.length) {
    await upsert(userId, { method: "AUTO", status: "MANUAL_REVIEW", reviewReason: problems.join("; ").slice(0, 255) });
    return { status: "MANUAL_REVIEW", reason: problems.join(". ") };
  }

  await upsert(userId, { method: "AUTO", status: "VERIFIED", reviewReason: null, verifiedAt: new Date() });
  await db.query("UPDATE users SET isVerified = 1, updatedAt = NOW() WHERE id = ?", [userId]);
  sendPushToUser(userId, {
    title: "✅ You're verified",
    body: "Your identity has been verified. You're all set to start your trips.",
    data: { type: "KYC_VERIFIED" },
  });
  return { status: "VERIFIED" };
};

const withinWindow = (at, minutes) => at && Date.now() - new Date(at).getTime() < minutes * 60000;

const send = (res, err, where) => {
  if (err instanceof KycError) return res.status(err.status).json({ success: false, message: err.message });
  console.error(`KYC ${where} error:`, err);
  return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

/** Overall state shown by the app/website verification screens. */
const statusPayload = async (userId) => {
  const [[user]] = await db.query("SELECT isVerified, drivingLicenseImg, idProofImg FROM users WHERE id = ?", [userId]);
  const k = await getRow(userId);
  const docsUploaded = Boolean(user?.drivingLicenseImg && user?.idProofImg);
  let status = "NOT_VERIFIED";
  if (user?.isVerified === 1 || user?.isVerified === true) status = "VERIFIED";
  else if (k?.status === "MANUAL_REVIEW" || docsUploaded) status = "VERIFYING";
  return {
    autoAvailable: await autoOn(),
    // "digilocker" = one DigiLocker consent (Setu); "otp" = Aadhaar OTP + DL number.
    flow: FLOW,
    testMode: PROVIDER === "mock",
    status, // NOT_VERIFIED | VERIFYING | VERIFIED
    method: k?.method || (docsUploaded ? "MANUAL" : null),
    reviewReason: status === "VERIFYING" ? k?.reviewReason || null : null,
    aadhaar: { verified: Boolean(k?.aadhaarVerifiedAt), last4: k?.aadhaarLast4 || null, name: k?.aadhaarName || null },
    drivingLicence: {
      verified: Boolean(k?.dlVerifiedAt),
      number: k?.dlNumber ? `${k.dlNumber.slice(0, 4)}••••${k.dlNumber.slice(-4)}` : null,
      validTill: k?.dlValidTill || null,
      name: k?.dlName || null,
    },
    documentsUploaded: docsUploaded,
  };
};

// GET /api/kyc/status
exports.getStatus = async (req, res) => {
  try {
    res.json({ success: true, data: await statusPayload(req.user.id) });
  } catch (err) {
    send(res, err, "status");
  }
};

// POST /api/kyc/aadhaar/send-otp { aadhaarNumber }
exports.sendAadhaarOtp = async (req, res) => {
  try {
    if (!(await autoOn()) || FLOW !== "otp") throw new KycError("Instant verification is not available right now. Please upload your documents.", 503);
    const aadhaar = String(req.body?.aadhaarNumber || "").replace(/\D/g, "");
    if (!/^[2-9]\d{11}$/.test(aadhaar)) throw new KycError("Enter a valid 12-digit Aadhaar number.");

    const userId = req.user.id;
    const k = await getRow(userId);
    const inWindow = withinWindow(k?.aadhaarOtpWindowAt, 15);
    if (inWindow && k.aadhaarOtpCount >= OTP_LIMIT) throw new KycError("Too many OTP requests. Please try again in 15 minutes.", 429);

    const { refId } = await adapter.sendAadhaarOtp(aadhaar);
    await upsert(userId, {
      method: "AUTO",
      status: k?.status === "VERIFIED" ? "VERIFIED" : "IN_PROGRESS",
      provider: PROVIDER,
      aadhaarRefId: refId,
      aadhaarPendingLast4: aadhaar.slice(-4),
      aadhaarOtpCount: inWindow ? k.aadhaarOtpCount + 1 : 1,
      aadhaarOtpWindowAt: inWindow ? k.aadhaarOtpWindowAt : new Date(),
    });
    res.json({ success: true, message: `OTP sent to the mobile number linked with Aadhaar ••••${aadhaar.slice(-4)}.` });
  } catch (err) {
    send(res, err, "aadhaar send-otp");
  }
};

// POST /api/kyc/aadhaar/verify-otp { otp }
exports.verifyAadhaarOtp = async (req, res) => {
  try {
    const otp = String(req.body?.otp || "").trim();
    if (!/^\d{6}$/.test(otp)) throw new KycError("Enter the 6-digit OTP.");
    const userId = req.user.id;
    if (FLOW !== "otp") throw new KycError("Please verify with DigiLocker.");
    const k = await getRow(userId);
    if (!k?.aadhaarRefId) throw new KycError("Please request an OTP first.");

    const [[user]] = await db.query("SELECT name, dob FROM users WHERE id = ?", [userId]);
    const result = await adapter.verifyAadhaarOtp(k.aadhaarRefId, otp, { profileName: user?.name, dob: user?.dob });
    await upsert(userId, {
      aadhaarName: String(result.name).slice(0, 191),
      aadhaarDob: result.dob,
      aadhaarGender: result.gender,
      aadhaarLast4: result.last4 || k.aadhaarPendingLast4,
      aadhaarRefId: null,
      aadhaarPendingLast4: null,
      aadhaarVerifiedAt: new Date(),
    });
    const outcome = await finalize(userId);
    res.json({ success: true, message: "Aadhaar verified.", ...outcome, data: await statusPayload(userId) });
  } catch (err) {
    send(res, err, "aadhaar verify-otp");
  }
};

// POST /api/kyc/driving-licence/verify { dlNumber, dob: "YYYY-MM-DD" }
exports.verifyDrivingLicence = async (req, res) => {
  try {
    if (!(await autoOn()) || FLOW !== "otp") throw new KycError("Instant verification is not available right now. Please upload your documents.", 503);
    const dlNumber = String(req.body?.dlNumber || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const dob = String(req.body?.dob || "").trim();
    if (!/^[A-Z]{2}\d{2,}[A-Z0-9]{6,}$/.test(dlNumber) || dlNumber.length > 20) {
      throw new KycError("Enter a valid driving licence number, e.g. RJ1420190012345.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || ageOn(dob) == null) throw new KycError("Enter your date of birth.");

    const userId = req.user.id;
    const k = await getRow(userId);
    const inWindow = withinWindow(k?.dlAttemptWindowAt, 60);
    if (inWindow && k.dlAttemptCount >= DL_LIMIT) throw new KycError("Too many attempts. Please try again in an hour.", 429);
    await upsert(userId, {
      method: "AUTO",
      provider: PROVIDER,
      dlAttemptCount: inWindow ? k.dlAttemptCount + 1 : 1,
      dlAttemptWindowAt: inWindow ? k.dlAttemptWindowAt : new Date(),
    });

    const [[user]] = await db.query("SELECT name FROM users WHERE id = ?", [userId]);
    const result = await adapter.verifyDrivingLicence(dlNumber, dob, { profileName: user?.name });
    await upsert(userId, {
      dlNumber,
      dlName: String(result.name).slice(0, 191),
      dlDob: result.dob || dob,
      dlValidTill: result.validTill,
      dlClasses: result.classes.join(",").slice(0, 255),
      dlVerifiedAt: new Date(),
    });
    const outcome = await finalize(userId);
    res.json({ success: true, message: "Driving licence verified.", ...outcome, data: await statusPayload(userId) });
  } catch (err) {
    send(res, err, "driving-licence verify");
  }
};

// ---------- DigiLocker (Setu) ----------

const DL_PATTERN = /^[A-Z]{2}\d{2,}[A-Z0-9]{6,}$/;

/** Website pages DigiLocker may send the user back to (comma-separated origins). */
const allowedReturn = (url) => {
  const origins = (process.env.KYC_WEBSITE_URLS || "https://carlust.in,https://www.carlust.in,http://localhost:3000")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  try {
    const u = new URL(url);
    return origins.includes(u.origin) ? u.toString() : null;
  } catch {
    return null;
  }
};

// POST /api/kyc/digilocker/start { dlNumber, returnUrl? }
// Returns { url } — open it (browser / in-app browser); DigiLocker sends the
// user back to /api/kyc/digilocker/callback, which pulls Aadhaar + DL.
exports.startDigilocker = async (req, res) => {
  try {
    if (FLOW !== "digilocker" || !(await autoOn())) {
      throw new KycError("DigiLocker verification is not available right now. Please upload your documents.", 503);
    }
    const dlNumber = String(req.body?.dlNumber || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!DL_PATTERN.test(dlNumber) || dlNumber.length > 20) {
      throw new KycError("Enter a valid driving licence number, e.g. RJ1420190012345.");
    }
    const returnUrl = req.body?.returnUrl ? allowedReturn(String(req.body.returnUrl)) : null;
    const base = (process.env.KYC_CALLBACK_BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
    const state = crypto.randomBytes(16).toString("hex");

    const request = await adapter.createDigilockerRequest(`${base}/api/kyc/digilocker/callback?state=${state}`);
    await upsert(req.user.id, {
      method: "AUTO",
      provider: PROVIDER,
      digilockerRequestId: request.id,
      digilockerState: state,
      digilockerReturnUrl: returnUrl,
      pendingDlNumber: dlNumber,
    });
    res.json({ success: true, url: request.url, validUpto: request.validUpto || null });
  } catch (err) {
    send(res, err, "digilocker start");
  }
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Page shown in the browser after DigiLocker when there's no website to return to (the app). */
const resultPage = (ok, title, message) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Carlust verification</title><style>body{font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#fff;color:#000}
main{max-width:360px;padding:24px;text-align:center}.i{font-size:56px}h1{font-size:22px;margin:12px 0 8px}p{color:#555;line-height:1.5}</style></head>
<body><main><div class="i">${ok ? "✅" : "⚠️"}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><b>You can close this page and return to the Carlust app.</b></p></main></body></html>`;

// GET /api/kyc/digilocker/callback?state=…&success=…&id=…&scope=…&errCode=…   (public)
exports.digilockerCallback = async (req, res) => {
  const finish = (outcome, message, row) => {
    const back = row?.digilockerReturnUrl;
    if (back) {
      const u = new URL(back);
      u.searchParams.set("kyc", outcome); // verified | review | partial | error
      if (message) u.searchParams.set("kycMsg", message.slice(0, 300));
      return res.redirect(302, u.toString());
    }
    const ok = outcome === "verified" || outcome === "review" || outcome === "partial";
    const title = outcome === "verified" ? "You're verified" : outcome === "error" ? "Verification not completed" : "Details received";
    res.status(200).type("html").send(resultPage(ok, title, message));
  };

  try {
    await ensureTable();
    const state = String(req.query.state || "");
    const id = String(req.query.id || "");
    if (!/^[a-f0-9]{32}$/.test(state)) return finish("error", "This link is invalid.", null);
    const [[row]] = await db.query("SELECT * FROM user_kyc WHERE digilockerState = ?", [state]);
    if (!row || (id && row.digilockerRequestId !== id)) return finish("error", "This verification link has expired. Please start again.", null);
    const userId = row.userId;
    const clear = { digilockerState: null };

    if (String(req.query.success).toLowerCase() !== "true") {
      await upsert(userId, clear);
      const reason = req.query.errMessage ? String(req.query.errMessage) : "DigiLocker consent was not completed.";
      return finish("error", reason, row);
    }

    // Don't trust the redirect alone — confirm with Setu.
    const { status } = await adapter.getDigilockerStatus(row.digilockerRequestId);
    if (status !== "authenticated") {
      await upsert(userId, clear);
      return finish("error", "DigiLocker sign-in wasn't completed. Please start again.", row);
    }

    const [[user]] = await db.query("SELECT name FROM users WHERE id = ?", [userId]);
    const notes = [];
    try {
      const a = await adapter.fetchAadhaar(row.digilockerRequestId);
      await upsert(userId, {
        aadhaarName: String(a.name).slice(0, 191),
        aadhaarDob: a.dob,
        aadhaarGender: a.gender,
        aadhaarLast4: a.last4,
        aadhaarVerifiedAt: new Date(),
      });
    } catch (e) {
      notes.push(e instanceof KycError ? e.message : "Aadhaar could not be read from DigiLocker.");
    }
    if (row.pendingDlNumber) {
      try {
        const d = await adapter.fetchDrivingLicence(row.digilockerRequestId, row.pendingDlNumber, { profileName: user?.name });
        await upsert(userId, {
          dlNumber: row.pendingDlNumber,
          dlName: String(d.name).slice(0, 191),
          dlDob: d.dob,
          dlValidTill: d.validTill,
          dlClasses: (d.classes || []).join(",").slice(0, 255) || null,
          dlVerifiedAt: new Date(),
        });
      } catch (e) {
        notes.push(e instanceof KycError ? e.message : "Driving licence could not be read from DigiLocker.");
      }
    }
    await upsert(userId, { ...clear, pendingDlNumber: null });

    const outcome = await finalize(userId);
    if (outcome.status === "VERIFIED") return finish("verified", "Your identity has been verified. You're all set to start trips.", row);
    if (outcome.status === "MANUAL_REVIEW") return finish("review", `${outcome.reason}. Our team will review your details shortly.`, row);
    return finish(
      "partial",
      notes.length ? `${notes.join(" ")} You can try again or upload your documents.` : "Some details are still missing. Please try again.",
      row
    );
  } catch (err) {
    console.error("KYC digilocker callback error:", err);
    return finish("error", err instanceof KycError ? err.message : "Something went wrong. Please try again or upload your documents.", null);
  }
};

// ---------- Admin switch ----------

const switchPayload = async () => {
  const enabled = await adminSwitchOn();
  const configured = isAutoAvailable();
  return {
    enabled, // admin switch
    providerConfigured: configured, // keys set in ENV (or mock)
    live: enabled && configured, // what users actually see
    provider: PROVIDER,
    flow: FLOW,
  };
};

// GET /admin/settings/kyc
exports.adminGetKycSwitch = async (req, res) => {
  try {
    res.json({ success: true, data: await switchPayload() });
  } catch (err) {
    send(res, err, "admin get switch");
  }
};

// PUT /admin/settings/kyc { enabled: boolean }
exports.adminSetKycSwitch = async (req, res) => {
  try {
    if (typeof req.body?.enabled !== "boolean") throw new KycError("enabled must be true or false.");
    await setSetting(KYC_SWITCH, req.body.enabled ? "true" : "false", req.user?.id ? String(req.user.id) : null);
    console.log(`🔐 Automatic KYC switched ${req.body.enabled ? "ON" : "OFF"} by admin ${req.user?.id}`);
    res.json({ success: true, data: await switchPayload() });
  } catch (err) {
    send(res, err, "admin set switch");
  }
};

// Called after a manual document upload (authController.uploadDocuments).
exports.markManualSubmitted = async (userId) => {
  try {
    const k = await getRow(userId);
    if (k?.status === "VERIFIED") return;
    await upsert(userId, { method: "MANUAL", status: "MANUAL_REVIEW", reviewReason: "Documents uploaded for manual review" });
  } catch (err) {
    console.error("KYC markManualSubmitted failed:", err.message);
  }
};

// Called when the admin approves/un-approves a user.
exports.syncAdminDecision = async (userId, isVerified) => {
  try {
    if (isVerified === 1) await upsert(userId, { status: "VERIFIED", reviewReason: null, verifiedAt: new Date() });
    else {
      const k = await getRow(userId);
      if (k) await upsert(userId, { status: "MANUAL_REVIEW", reviewReason: "Verification removed by admin" });
    }
  } catch (err) {
    console.error("KYC syncAdminDecision failed:", err.message);
  }
};

// GET /admin/users/:id/kyc  (admin)
exports.adminGetUserKyc = async (req, res) => {
  try {
    const k = await getRow(req.params.id);
    const status = await statusPayload(req.params.id);
    res.json({
      success: true,
      data: k
        ? {
            ...status,
            provider: k.provider,
            reviewReason: k.reviewReason,
            aadhaar: { ...status.aadhaar, dob: k.aadhaarDob, gender: k.aadhaarGender, verifiedAt: k.aadhaarVerifiedAt },
            drivingLicence: {
              number: k.dlNumber, // full number for the admin
              name: k.dlName,
              dob: k.dlDob,
              validTill: k.dlValidTill,
              classes: k.dlClasses ? k.dlClasses.split(",") : [],
              verified: Boolean(k.dlVerifiedAt),
              verifiedAt: k.dlVerifiedAt,
            },
            namesMatch: k.aadhaarName && k.dlName ? namesMatch(k.aadhaarName, k.dlName) : null,
            updatedAt: k.updatedAt,
          }
        : status,
    });
  } catch (err) {
    send(res, err, "admin get");
  }
};

exports.statusPayload = statusPayload;
exports._test = { namesMatch, coversCars, ageOn };
