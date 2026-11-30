// Automatic KYC (Aadhaar OTP e-KYC + Driving Licence check) behind one small
// interface, so the provider can be swapped by changing env vars only.
//
// ENV (all optional — with no key, automatic verification is simply hidden
// in the app/website and users use manual document upload):
//   KYC_PROVIDER             setu | surepass | mock     (default: surepass)
//                            setu = DigiLocker consent flow (see SETU_* below)
//   KYC_API_BASE_URL         e.g. https://kyc-api.surepass.io  (sandbox: https://sandbox.surepass.io)
//   KYC_API_KEY              provider token (Surepass: the Bearer token)
//   KYC_API_SECRET           reserved for providers that need a secret
//   KYC_AUTO_VERIFY_ENABLED  "false" to switch automatic verification off
//   KYC_MIN_AGE              minimum renter age for auto-approval (default 21)
//
// mock provider (for testing without paying for checks): Aadhaar OTP is always
// 123456 and both documents return the user's profile name.

const axios = require("axios");

const PROVIDER = (process.env.KYC_PROVIDER || "surepass").toLowerCase();
const BASE_URL = (process.env.KYC_API_BASE_URL || "https://kyc-api.surepass.io").replace(/\/$/, "");
const API_KEY = process.env.KYC_API_KEY || "";

const isAutoAvailable = () => {
  if (process.env.KYC_AUTO_VERIFY_ENABLED === "false") return false;
  if (PROVIDER === "mock") return true;
  if (PROVIDER === "setu") {
    return Boolean(process.env.SETU_CLIENT_ID && process.env.SETU_CLIENT_SECRET && process.env.SETU_PRODUCT_INSTANCE_ID);
  }
  return Boolean(API_KEY);
};

class KycError extends Error {
  /** @param {string} message user-facing  @param {number} status HTTP status to return */
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------- Surepass ----------
const surepass = axios.create({ baseURL: BASE_URL, timeout: 30000 });
surepass.interceptors.request.use((config) => {
  config.headers.Authorization = `Bearer ${API_KEY}`;
  config.headers["Content-Type"] = "application/json";
  return config;
});

const providerMessage = (err, fallback) => {
  const msg = err.response?.data?.message;
  if (err.code === "ECONNABORTED" || !err.response) {
    return "The verification service is not responding right now. Please try again or upload your documents.";
  }
  return typeof msg === "string" && msg.length < 200 ? msg : fallback;
};

const surepassAdapter = {
  async sendAadhaarOtp(aadhaarNumber) {
    try {
      const { data } = await surepass.post("/api/v1/aadhaar-v2/generate-otp", { id_number: aadhaarNumber });
      const d = data?.data || {};
      if (!data?.success || !d.client_id || d.otp_sent === false) {
        throw new KycError(d.valid_aadhaar === false ? "This Aadhaar number is not valid." : "Could not send OTP to the Aadhaar-linked mobile.");
      }
      return { refId: d.client_id };
    } catch (err) {
      if (err instanceof KycError) throw err;
      throw new KycError(providerMessage(err, "Could not send OTP. Please check the Aadhaar number."), err.response ? 400 : 503);
    }
  },

  async verifyAadhaarOtp(refId, otp) {
    try {
      const { data } = await surepass.post("/api/v1/aadhaar-v2/submit-otp", { client_id: refId, otp });
      const d = data?.data || {};
      if (!data?.success || !d.full_name) throw new KycError("Incorrect or expired OTP.");
      return {
        name: d.full_name,
        dob: d.dob || null, // YYYY-MM-DD
        gender: d.gender || null,
        last4: String(d.aadhaar_number || "").replace(/\D/g, "").slice(-4) || null,
      };
    } catch (err) {
      if (err instanceof KycError) throw err;
      throw new KycError(providerMessage(err, "Incorrect or expired OTP."), err.response ? 400 : 503);
    }
  },

  async verifyDrivingLicence(dlNumber, dob) {
    try {
      const { data } = await surepass.post("/api/v1/driving-license/driving-license", { id_number: dlNumber, dob });
      const d = data?.data || {};
      if (!data?.success || !d.name) throw new KycError("No driving licence found for this number and date of birth.");
      const classes = Array.isArray(d.vehicle_classes) ? d.vehicle_classes.map(String) : [];
      return {
        name: d.name,
        dob: d.dob || dob,
        validTill: d.doe || d.non_transport_doe || null, // YYYY-MM-DD
        classes,
      };
    } catch (err) {
      if (err instanceof KycError) throw err;
      throw new KycError(providerMessage(err, "Could not verify this driving licence."), err.response ? 400 : 503);
    }
  },
};

// ---------- Mock (testing) ----------
const MOCK_OTP = "123456";
const mockAdapter = {
  async sendAadhaarOtp(aadhaarNumber) {
    return { refId: `mock-${aadhaarNumber.slice(-4)}-${Date.now()}` };
  },
  async verifyAadhaarOtp(refId, otp, ctx = {}) {
    if (otp !== MOCK_OTP) throw new KycError(`Incorrect OTP (test mode: use ${MOCK_OTP}).`);
    return { name: ctx.profileName || "Test User", dob: ctx.dob || "1995-01-15", gender: "M", last4: refId.split("-")[1] || "0000" };
  },
  async verifyDrivingLicence(dlNumber, dob, ctx = {}) {
    const validTill = new Date(Date.now() + 5 * 365 * 86400000).toISOString().slice(0, 10);
    return { name: ctx.profileName || "Test User", dob, validTill, classes: ["LMV", "MCWG"] };
  },
};

// ---------- Setu DigiLocker ----------
// User consents on DigiLocker once; we then pull Aadhaar (JSON) and the
// driving licence (XML file, needs the DL number). Docs: docs.setu.co/data/digilocker
//   SETU_BASE_URL             https://dg-sandbox.setu.co (sandbox) | https://dg.setu.co (live)
//   SETU_CLIENT_ID / SETU_CLIENT_SECRET / SETU_PRODUCT_INSTANCE_ID   from Setu (Bridge console)
//   SETU_DL_ORG_ID            DigiLocker orgId for driving licences (Setu's example: 002202)
const SETU_BASE = (process.env.SETU_BASE_URL || "https://dg-sandbox.setu.co").replace(/\/$/, "");
const setu = axios.create({ baseURL: `${SETU_BASE}/api/digilocker`, timeout: 30000 });
setu.interceptors.request.use((config) => {
  config.headers["x-client-id"] = process.env.SETU_CLIENT_ID || "";
  config.headers["x-client-secret"] = process.env.SETU_CLIENT_SECRET || "";
  config.headers["x-product-instance-id"] = process.env.SETU_PRODUCT_INSTANCE_ID || "";
  config.headers["Content-Type"] = "application/json";
  return config;
});

const SETU_ERRORS = {
  aadhaar_not_linked: "Your Aadhaar is not linked to your DigiLocker account. Link it in DigiLocker or upload your documents.",
  aadhaar_not_available: "Aadhaar data isn't available in DigiLocker. Please upload your documents instead.",
  user_consent_not_given: "Consent was not given in DigiLocker.",
  token_revoked: "DigiLocker access was revoked. Please start again.",
  request_not_found: "This DigiLocker session has expired. Please start again.",
  user_not_authenticated: "DigiLocker sign-in wasn't completed. Please start again.",
  invalid_grant: "Access to the driving licence was not granted in DigiLocker.",
  invalid_uri: "No driving licence found in DigiLocker for this number.",
  upstream_server_error: "DigiLocker / the issuing department is not responding. Please try again later or upload your documents.",
};
const setuError = (err, fallback) => {
  const code = err.response?.data?.error?.code;
  if (!err.response) return new KycError("DigiLocker is not responding right now. Please try again.", 503);
  return new KycError(SETU_ERRORS[code] || fallback, err.response.status >= 500 ? 503 : 400);
};

/** "01-01-1990" or "1990-01-01" → "1990-01-01". */
const isoDate = (s) => {
  const v = String(s || "").trim();
  let m = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(v);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};

/**
 * Best-effort read of a DigiLocker driving-licence XML (issuer schemas vary).
 * Looks for the holder's name/dob, vehicle classes and the latest expiry date.
 */
const parseDlXml = (xml) => {
  const attr = (names) => {
    for (const n of names) {
      const m = new RegExp(`\\b${n}\\s*=\\s*"([^"]+)"`, "i").exec(xml);
      if (m) return m[1].trim();
    }
    return null;
  };
  const all = (names) =>
    names.flatMap((n) => [...xml.matchAll(new RegExp(`\\b${n}\\s*=\\s*"([^"]+)"`, "gi"))].map((m) => m[1].trim()));

  const classes = [...new Set(all(["abbreviation", "cov", "covAbbrv", "vehicleClass", "code"]).filter((c) => /^[A-Z][A-Z0-9/ -]{1,15}$/i.test(c)))];
  const expiries = all(["expiryDate", "validTo", "validUpto", "validNonTransport", "ntValidTo", "dlNtValdtoDt", "doe"])
    .map(isoDate)
    .filter(Boolean)
    .sort();
  return {
    name: attr(["name", "holderName", "fullName"]),
    dob: isoDate(attr(["dob", "dateOfBirth"])),
    validTill: expiries.length ? expiries[expiries.length - 1] : null,
    classes,
  };
};

const setuAdapter = {
  async createDigilockerRequest(redirectUrl) {
    try {
      const { data } = await setu.post("/", { redirectUrl });
      if (!data?.id || !data?.url) throw new KycError("Could not start DigiLocker. Please try again.", 503);
      return { id: data.id, url: data.url, validUpto: data.validUpto };
    } catch (err) {
      if (err instanceof KycError) throw err;
      throw setuError(err, "Could not start DigiLocker. Please try again.");
    }
  },

  async getDigilockerStatus(id) {
    try {
      const { data } = await setu.get(`/${encodeURIComponent(id)}/status`);
      return { status: data?.status };
    } catch (err) {
      throw setuError(err, "Could not check DigiLocker status.");
    }
  },

  async fetchAadhaar(id) {
    try {
      const { data } = await setu.get(`/${encodeURIComponent(id)}/aadhaar`);
      const a = data?.aadhaar || {};
      if (!a.name) throw new KycError("Aadhaar details were not received from DigiLocker.");
      return {
        name: a.name,
        dob: isoDate(a.dateOfBirth),
        gender: a.gender || null,
        last4: String(a.maskedNumber || "").replace(/\D/g, "").slice(-4) || null,
      };
    } catch (err) {
      if (err instanceof KycError) throw err;
      throw setuError(err, "Could not read Aadhaar from DigiLocker.");
    }
  },

  async fetchDrivingLicence(id, dlNumber) {
    try {
      const { data } = await setu.post(`/${encodeURIComponent(id)}/document`, {
        docType: "DRVLC",
        orgId: process.env.SETU_DL_ORG_ID || "002202",
        format: "xml",
        consent: "Y",
        parameters: [{ name: "dlno", value: dlNumber }],
      });
      if (!data?.fileUrl) throw new KycError("Driving licence was not received from DigiLocker.");
      const file = await axios.get(data.fileUrl, { responseType: "text", timeout: 30000 });
      const parsed = parseDlXml(String(file.data || ""));
      if (!parsed.name) throw new KycError("Could not read the driving licence from DigiLocker. Please upload your documents.");
      return parsed;
    } catch (err) {
      if (err instanceof KycError) throw err;
      throw setuError(err, "Could not fetch your driving licence from DigiLocker.");
    }
  },
};

const ADAPTERS = { mock: mockAdapter, surepass: surepassAdapter, setu: setuAdapter };
const adapter = ADAPTERS[PROVIDER] || surepassAdapter;

/** "digilocker" (Setu: one consent for Aadhaar + DL) or "otp" (Aadhaar OTP + DL number). */
const FLOW = PROVIDER === "setu" ? "digilocker" : "otp";

module.exports = { adapter, isAutoAvailable, KycError, PROVIDER, FLOW, _parseDlXml: parseDlXml };
