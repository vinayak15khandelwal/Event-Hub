import asyncHandler from "express-async-handler";
import User from "../models/User.js";
import generateToken from "../utils/generateToken.js";
import {
  isOtpEnabled,
  issueOtp,
  verifyOtp,
  releaseCooldown,
  hasOtp,
  OtpError,
} from "../utils/otp.js";
import { sendOtpEmail } from "../utils/mailer.js";

const isProd = process.env.NODE_ENV === "production";

// Shared cookie options - httpOnly so JS can't read the token (XSS mitigation).
// sameSite/secure tightened in production since frontend/backend are on
// different domains (Vercel/Render) once deployed.
const cookieOptions = {
  httpOnly: true,
  secure: isProd,
  sameSite: isProd ? "none" : "lax",
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

const publicUser = (user) => ({
  id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
});

const normalizeEmail = (email) => String(email || "").trim().toLowerCase();

// Single place that starts an authenticated session (same JWT + httpOnly
// cookie as before). Called directly when OTP is disabled, and after a
// successful OTP verification otherwise.
const startSession = (res, user) => {
  const token = generateToken(user);
  res.cookie("token", token, cookieOptions);
  return { user: publicUser(user), token };
};

const otpTtlMinutes = () => Number(process.env.OTP_TTL_MINUTES) || 5;

// Issues a fresh code and emails it. If delivery fails, the cooldown is
// released so the user isn't made to wait for a code they never received.
const sendOtp = async (user, purpose) => {
  const issued = await issueOtp(user, purpose);
  try {
    await sendOtpEmail({
      to: user.email,
      name: user.name,
      code: issued.code,
      purpose,
      ttlMinutes: otpTtlMinutes(),
    });
  } catch (err) {
    await releaseCooldown(user, purpose);
    throw err;
  }
  return issued;
};

const otpResponse = (purpose, user, extra = {}) => ({
  success: true,
  otpRequired: true,
  purpose,
  email: user.email,
  expiresInSeconds: otpTtlMinutes() * 60,
  ...extra,
});

// @desc   Register a new user (attendee or organizer)
// @route  POST /api/auth/register
// @access Public
export const registerUser = asyncHandler(async (req, res) => {
  const { name, password, role } = req.body;
  const email = normalizeEmail(req.body.email);

  if (!name || !email || !password) {
    res.status(400);
    throw new Error("Name, email, and password are all required");
  }

  const safeRole = role === "organizer" ? "organizer" : "attendee"; // never trust an arbitrary role string
  const otpOn = isOtpEnabled();

  let user = await User.findOne({ email });
  if (user && user.isEmailVerified) {
    res.status(400);
    throw new Error("An account with this email already exists");
  }

  if (user) {
    // An earlier registration for this email was never verified, so nobody has
    // proven they own the address. Let a new attempt replace it - otherwise
    // anyone could squat on someone else's email by registering first.
    user.name = name;
    user.password = password; // re-hashed by the model's pre-save hook
    user.role = safeRole;
    await user.save();
  } else {
    user = await User.create({
      name,
      email,
      password,
      role: safeRole,
      isEmailVerified: !otpOn, // with OTP off there is nothing to verify
    });
  }

  if (!otpOn) {
    const session = startSession(res, user);
    return res.status(201).json({ success: true, ...session }); // token also returned in-body for non-browser clients
  }

  // OTP on: the account exists but is NOT logged in and NOT active until the
  // emailed code is confirmed. No cookie or token is issued here.
  let emailSent = true;
  let cooldownSeconds;
  try {
    ({ cooldownSeconds } = await sendOtp(user, "register"));
  } catch (err) {
    // Account is created; the user can request another code from the verify screen.
    console.error("Registration OTP not sent:", err.message);
    emailSent = false;
  }
  res.status(201).json(otpResponse("register", user, { emailSent, cooldownSeconds }));
});

// @desc   Log in an existing user (password step; OTP step follows when enabled)
// @route  POST /api/auth/login
// @access Public
export const loginUser = asyncHandler(async (req, res) => {
  const { password } = req.body;
  const email = normalizeEmail(req.body.email);

  if (!email || !password) {
    res.status(400);
    throw new Error("Email and password are required");
  }

  // password has `select: false` on the schema, so it must be explicitly requested
  const user = await User.findOne({ email }).select("+password");

  if (!user || !(await user.matchPassword(password))) {
    res.status(401);
    throw new Error("Invalid email or password");
  }

  if (!isOtpEnabled()) {
    return res.json({ success: true, ...startSession(res, user) });
  }

  // Registered but never verified: send them back to email verification.
  if (!user.isEmailVerified) {
    try {
      await sendOtp(user, "register");
    } catch (err) {
      if (!(err instanceof OtpError)) console.error("Verification OTP not sent:", err.message);
    }
    return res.status(403).json({
      success: false,
      code: "EMAIL_NOT_VERIFIED",
      message: "Please verify your email to continue. We've sent you a code.",
      email: user.email,
    });
  }

  // Password was correct - second factor. No session until the code is confirmed.
  try {
    const { cooldownSeconds } = await sendOtp(user, "login");
    return res.json(otpResponse("login", user, { emailSent: true, cooldownSeconds }));
  } catch (err) {
    // A usable code was emailed moments ago (cooldown): don't lock out a user
    // who just retyped their password - let them enter the code they have.
    if (err instanceof OtpError && err.statusCode === 429 && err.details.retryAfterSeconds) {
      return res.json(
        otpResponse("login", user, {
          emailSent: false,
          cooldownSeconds: err.details.retryAfterSeconds,
        })
      );
    }
    throw err;
  }
});

const PURPOSES = ["register", "login"];

// @desc   Verify an emailed OTP and complete registration/login
// @route  POST /api/auth/verify-otp
// @access Public (rate limited)
export const verifyOtpCode = asyncHandler(async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const { purpose } = req.body;
  const otp = String(req.body.otp || "").trim();

  if (!email || !PURPOSES.includes(purpose)) {
    res.status(400);
    throw new Error("Email and a valid purpose are required");
  }
  if (!/^\d{6}$/.test(otp)) {
    res.status(400);
    throw new Error("Enter the 6-digit code from your email");
  }

  const user = await User.findOne({ email });
  // Same message whether the account is unknown or simply has no code, so this
  // endpoint can't be used to discover which emails are registered.
  if (!user) {
    res.status(400);
    throw new Error("No active verification code. Please request a new one.");
  }

  await verifyOtp(user, purpose, otp); // throws a specific OtpError on any failure

  if (purpose === "register" && !user.isEmailVerified) {
    user.isEmailVerified = true;
    await user.save();
  }
  if (!user.isEmailVerified) {
    res.status(403);
    throw new Error("Please verify your email first");
  }

  res.json({ success: true, ...startSession(res, user) });
});

// @desc   Resend an OTP (cooldown + hourly cap enforced server-side)
// @route  POST /api/auth/resend-otp
// @access Public (rate limited)
export const resendOtp = asyncHandler(async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const { purpose } = req.body;

  if (!email || !PURPOSES.includes(purpose)) {
    res.status(400);
    throw new Error("Email and a valid purpose are required");
  }

  const generic = {
    success: true,
    message: "If a code was requested for this account, a new one has been sent.",
  };

  const user = await User.findOne({ email });
  // Only resend into a flow that was actually started (registration, or a
  // correct-password login) - this endpoint can't start one on its own.
  if (!user || !(await hasOtp(user, purpose))) {
    return res.json(generic);
  }
  if ((purpose === "register") === user.isEmailVerified) {
    return res.json(generic); // e.g. a "register" resend for an already-verified account
  }

  const { cooldownSeconds } = await sendOtp(user, purpose); // 429 on cooldown / hourly cap, 502 on delivery failure
  res.json({ ...generic, cooldownSeconds, expiresInSeconds: otpTtlMinutes() * 60 });
});

// @desc   Get the currently authenticated user
// @route  GET /api/auth/me
// @access Private
export const getMe = asyncHandler(async (req, res) => {
  // req.user is attached by the `protect` middleware
  res.json({
    success: true,
    user: {
      id: req.user._id,
      name: req.user.name,
      email: req.user.email,
      role: req.user.role,
    },
  });
});

// @desc   Log out - clears the auth cookie
// @route  POST /api/auth/logout
// @access Private
export const logoutUser = asyncHandler(async (req, res) => {
  res.cookie("token", "", { ...cookieOptions, maxAge: 0 });
  res.json({ success: true, message: "Logged out" });
});
