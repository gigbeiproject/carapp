// Push notifications to every device a user has registered.
//
// Tokens live in `user_tokens.expoPushToken` (column name kept from the RN
// app). Two kinds are stored there:
//   - "ExponentPushToken[...]" from the old React Native/Expo app → Expo push API
//   - Firebase (FCM) tokens from the Flutter app → firebase-admin
//
// Firebase credentials (same Firebase project as the app, notification-1fa7e):
//   FIREBASE_SERVICE_ACCOUNT_JSON  — the key JSON as one env var (for Vercel), or
//   FIREBASE_SERVICE_ACCOUNT_PATH  — path to the key file
//   default: config/firebase-service-account.json
//
// sendPushToUser never throws: a failed notification must not fail the
// booking / chat request that triggered it.

const fs = require("fs");
const path = require("path");
const axios = require("axios");
const admin = require("firebase-admin");
const db = require("../config/db");

// Must match the channel the Flutter app creates (PushNotificationService).
const ANDROID_CHANNEL_ID = "carlust_default_channel";

let firebaseReady = null; // null = not tried yet
const initFirebase = () => {
  if (firebaseReady !== null) return firebaseReady;
  try {
    let serviceAccount;
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } else {
      const keyPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
        || path.join(__dirname, "../config/firebase-service-account.json");
      serviceAccount = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    }
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    firebaseReady = true;
  } catch (err) {
    console.error("⚠️ Firebase Admin not configured — FCM push disabled:", err.message);
    firebaseReady = false;
  }
  return firebaseReady;
};

const isExpoToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken");

// FCM data values must be strings.
const stringifyData = (data = {}) =>
  Object.fromEntries(Object.entries(data).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));

/** Expo push, 100 per request (Expo's limit). Returns { success, failure }. */
const sendExpo = async (tokens, { title, body, data }) => {
  const counts = { success: 0, failure: 0 };
  for (let i = 0; i < tokens.length; i += 100) {
    const batch = tokens.slice(i, i + 100);
    try {
      const res = await axios.post(
        "https://exp.host/--/api/v2/push/send",
        batch.map((to) => ({ to, sound: "default", title, body, data })),
        { headers: { Accept: "application/json", "Content-Type": "application/json" } }
      );
      const tickets = Array.isArray(res.data?.data) ? res.data.data : [];
      tickets.forEach((t) => (t.status === "ok" ? counts.success++ : counts.failure++));
      counts.failure += Math.max(0, batch.length - tickets.length);
    } catch (err) {
      counts.failure += batch.length;
      console.error("Expo push failed:", err.response?.data || err.message);
    }
  }
  return counts;
};

/** FCM push, 500 per request (Firebase's multicast limit). Returns { success, failure }. */
const sendFcm = async (tokens, { title, body, data }) => {
  const counts = { success: 0, failure: 0 };
  if (!tokens.length) return counts;
  if (!initFirebase()) return { success: 0, failure: tokens.length };
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    try {
      const result = await admin.messaging().sendEachForMulticast({
        tokens: batch,
        notification: { title, body },
        data: stringifyData(data),
        android: { priority: "high", notification: { channelId: ANDROID_CHANNEL_ID, sound: "default" } },
        apns: { payload: { aps: { sound: "default" } } },
      });
      counts.success += result.successCount;
      counts.failure += result.failureCount;

      // Drop tokens Firebase says are dead (app uninstalled / token rotated).
      const dead = [];
      result.responses.forEach((r, j) => {
        const code = r.error?.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
          dead.push(batch[j]);
        } else if (r.error) {
          console.error("FCM push error:", code, r.error.message);
        }
      });
      if (dead.length) {
        await db.query(`DELETE FROM user_tokens WHERE expoPushToken IN (${dead.map(() => "?").join(",")})`, dead);
      }
    } catch (err) {
      counts.failure += batch.length;
      console.error("FCM push failed:", err.message);
    }
  }
  return counts;
};

/**
 * Send one notification to many device tokens (admin broadcasts).
 * Never throws. Returns { devices, success, failure }.
 */
const sendPushToTokens = async (tokens, payload) => {
  const unique = [...new Set(tokens.filter(Boolean))];
  try {
    const [expo, fcm] = await Promise.all([
      sendExpo(unique.filter(isExpoToken), payload),
      sendFcm(unique.filter((t) => !isExpoToken(t)), payload),
    ]);
    return { devices: unique.length, success: expo.success + fcm.success, failure: expo.failure + fcm.failure };
  } catch (err) {
    console.error("sendPushToTokens failed:", err.message);
    return { devices: unique.length, success: 0, failure: unique.length };
  }
};

/**
 * @param {string} userId  receiver
 * @param {{title: string, body: string, data?: object}} payload
 */
const sendPushToUser = async (userId, payload) => {
  try {
    if (!userId) return;
    const [rows] = await db.query("SELECT DISTINCT expoPushToken FROM user_tokens WHERE userId = ?", [userId]);
    const tokens = rows.map((r) => r.expoPushToken).filter(Boolean);
    if (!tokens.length) {
      console.log(`🔕 No push token for user ${userId} — "${payload.title}" not sent`);
      return;
    }
    await Promise.all([
      sendExpo(tokens.filter(isExpoToken), payload),
      sendFcm(tokens.filter((t) => !isExpoToken(t)), payload),
    ]);
    console.log(`🔔 Push "${payload.title}" sent to user ${userId} (${tokens.length} device(s))`);
  } catch (err) {
    console.error("sendPushToUser failed:", err.message);
  }
};

module.exports = { sendPushToUser, sendPushToTokens, isExpoToken };
