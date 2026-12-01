import rateLimit from "express-rate-limit";

// Per-IP limits on the auth endpoints. These sit in front of the per-account
// controls in utils/otp.js (attempt cap, resend cooldown, hourly send cap),
// which are what actually stop a targeted brute force on one account.
//
// Skipped under NODE_ENV=test so the many test suites that register/login
// from the same loopback IP don't trip them.
const build = ({ windowMs, limit, message }) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === "test",
    handler: (req, res) =>
      res.status(429).json({ success: false, message }),
  });

// register / login: password guessing and signup spam
export const credentialsLimiter = build({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: "Too many attempts from this network. Please try again in a few minutes.",
});

// verify-otp / resend-otp: code guessing and email spam
export const otpLimiter = build({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: "Too many verification requests. Please try again in a few minutes.",
});
