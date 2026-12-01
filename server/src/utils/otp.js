import crypto from "node:crypto";
import Otp from "../models/Otp.js";

// Read at call time (not import time) so tests and env changes take effect.
export const isOtpEnabled = () => process.env.OTP_ENABLED !== "false";

const config = () => ({
  ttlMs: (Number(process.env.OTP_TTL_MINUTES) || 5) * 60 * 1000,
  cooldownMs: (Number(process.env.OTP_RESEND_COOLDOWN_SECONDS) || 60) * 1000,
  maxAttempts: Number(process.env.OTP_MAX_ATTEMPTS) || 5,
  maxSendsPerHour: Number(process.env.OTP_MAX_SENDS_PER_HOUR) || 5,
});

const HOUR_MS = 60 * 60 * 1000;

export class OtpError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.statusCode = statusCode;
    this.details = details; // merged into the JSON error body (e.g. retryAfterSeconds)
  }
}

// 6 digits from a CSPRNG (crypto.randomInt is uniform - no modulo bias).
export const generateCode = () =>
  String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");

// HMAC (keyed with a server-side secret), not a bare hash: a 6-digit code has
// only 1,000,000 possibilities, so an unkeyed hash from a leaked database
// could be reversed instantly. The key lives in the environment, not the DB.
// userId + purpose are mixed in so a hash can't be replayed across flows/users.
export const hashCode = (userId, purpose, code) => {
  const secret = process.env.OTP_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error("OTP_SECRET (or JWT_SECRET) must be configured");
  return crypto
    .createHmac("sha256", secret)
    .update(`${userId}:${purpose}:${code}`)
    .digest("hex");
};

const safeEqualHex = (a, b) => {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

const isLive = (doc, now) => !doc.consumedAt && doc.expiresAt > now;

const secondsUntil = (ms) => Math.max(1, Math.ceil(ms / 1000));

// Creates (or replaces) the OTP for this user+purpose and returns the plaintext
// code ONCE so the caller can email it. Enforces the resend cooldown and an
// hourly send cap, atomically (concurrent requests cannot both slip through).
export const issueOtp = async (user, purpose) => {
  const { ttlMs, cooldownMs, maxSendsPerHour } = config();
  const now = new Date();
  const code = generateCode();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const base = {
    codeHash: hashCode(user._id, purpose, code),
    expiresAt,
    purgeAt: new Date(expiresAt.getTime() + HOUR_MS),
    attempts: 0,
    consumedAt: null,
    lastSentAt: now,
  };

  const existing = await Otp.findOne({ user: user._id, purpose });

  if (!existing) {
    try {
      await Otp.create({ user: user._id, purpose, ...base, sendCount: 1, sendWindowStart: now });
    } catch (err) {
      if (err.code === 11000) {
        throw new OtpError("Please wait before requesting another code", 429, {
          retryAfterSeconds: secondsUntil(cooldownMs),
        });
      }
      throw err;
    }
    return { code, expiresAt, cooldownSeconds: secondsUntil(cooldownMs) };
  }

  // Cooldown only applies while a usable code is outstanding. If the previous
  // code was already used or has expired, a fresh one may be sent right away
  // (still subject to the hourly cap below).
  const sinceLast = now.getTime() - existing.lastSentAt.getTime();
  if (isLive(existing, now) && sinceLast < cooldownMs) {
    throw new OtpError(
      `Please wait ${secondsUntil(cooldownMs - sinceLast)}s before requesting another code`,
      429,
      { retryAfterSeconds: secondsUntil(cooldownMs - sinceLast) }
    );
  }

  const windowExpired = now.getTime() - existing.sendWindowStart.getTime() >= HOUR_MS;
  const sendCount = windowExpired ? 0 : existing.sendCount;
  const sendWindowStart = windowExpired ? now : existing.sendWindowStart;
  if (sendCount >= maxSendsPerHour) {
    throw new OtpError("Too many codes requested. Please try again later.", 429, {
      retryAfterSeconds: secondsUntil(HOUR_MS - (now.getTime() - sendWindowStart.getTime())),
    });
  }

  // Compare-and-set on the document version we just read: if another request
  // replaced it in the meantime, this matches nothing and we refuse.
  const updated = await Otp.findOneAndUpdate(
    { _id: existing._id, lastSentAt: existing.lastSentAt },
    { $set: { ...base, sendCount: sendCount + 1, sendWindowStart } },
    { new: true }
  );
  if (!updated) {
    throw new OtpError("Please wait before requesting another code", 429, {
      retryAfterSeconds: secondsUntil(cooldownMs),
    });
  }
  return { code, expiresAt, cooldownSeconds: secondsUntil(cooldownMs) };
};

// Used when the email could not be delivered: don't make the user wait out a
// cooldown for a code they never received.
export const releaseCooldown = (user, purpose) =>
  Otp.updateOne({ user: user._id, purpose }, { $set: { lastSentAt: new Date(0) } });

export const hasOtp = (user, purpose) => Otp.exists({ user: user._id, purpose });

// Verifies a submitted code. Throws OtpError with a specific message for
// incorrect / expired / already-used / locked-out. On success the code is
// consumed atomically, so it can never be accepted twice.
export const verifyOtp = async (user, purpose, submittedCode) => {
  const { maxAttempts } = config();
  const now = new Date();

  // Reserve an attempt BEFORE comparing, in a single atomic update that also
  // checks the code is still live and under the attempt cap. Under concurrent
  // guessing every request must claim one of the limited attempts, so the cap
  // cannot be exceeded by racing requests.
  const reserved = await Otp.findOneAndUpdate(
    {
      user: user._id,
      purpose,
      consumedAt: null,
      expiresAt: { $gt: now },
      attempts: { $lt: maxAttempts },
    },
    { $inc: { attempts: 1 } },
    { new: true }
  );

  if (!reserved) {
    const doc = await Otp.findOne({ user: user._id, purpose });
    if (!doc) throw new OtpError("No active verification code. Please request a new one.", 400);
    if (doc.consumedAt) throw new OtpError("This code has already been used. Please request a new one.", 400);
    if (doc.expiresAt <= now) throw new OtpError("This code has expired. Please request a new one.", 400);
    throw new OtpError("Too many incorrect attempts. Please request a new code.", 429);
  }

  const matches = safeEqualHex(reserved.codeHash, hashCode(user._id, purpose, submittedCode));
  if (!matches) {
    const remaining = maxAttempts - reserved.attempts;
    if (remaining <= 0) {
      throw new OtpError("Too many incorrect attempts. Please request a new code.", 429);
    }
    throw new OtpError(
      `Incorrect code. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`,
      400,
      { attemptsRemaining: remaining }
    );
  }

  const consumed = await Otp.findOneAndUpdate(
    { _id: reserved._id, consumedAt: null },
    { $set: { consumedAt: now } },
    { new: true }
  );
  if (!consumed) {
    throw new OtpError("This code has already been used. Please request a new one.", 400);
  }
};
