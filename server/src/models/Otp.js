import mongoose from "mongoose";

// One OTP document per (user, purpose). A new send replaces the previous
// code, so there is only ever one live code per flow. The code itself is
// never stored - only an HMAC of it (see utils/otp.js).
const otpSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    purpose: { type: String, enum: ["register", "login"], required: true },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 }, // wrong guesses against the current code
    consumedAt: { type: Date, default: null }, // set on success: code can never be reused
    lastSentAt: { type: Date, required: true }, // drives the resend cooldown
    sendCount: { type: Number, default: 1 }, // sends within the current hourly window
    sendWindowStart: { type: Date, required: true },
    // Document is kept past expiry/consumption so the API can say "expired" or
    // "already used" instead of a vague "not found"; MongoDB purges it later.
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true }
);

otpSchema.index({ user: 1, purpose: 1 }, { unique: true });
otpSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

const Otp = mongoose.model("Otp", otpSchema);

export default Otp;
