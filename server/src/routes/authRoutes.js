import express from "express";
import {
  registerUser,
  loginUser,
  verifyOtpCode,
  resendOtp,
  getMe,
  logoutUser,
} from "../controllers/authController.js";
import { protect } from "../middleware/authMiddleware.js";
import { credentialsLimiter, otpLimiter } from "../middleware/rateLimiters.js";

const router = express.Router();

router.post("/register", credentialsLimiter, registerUser);
router.post("/login", credentialsLimiter, loginUser);
router.post("/verify-otp", otpLimiter, verifyOtpCode);
router.post("/resend-otp", otpLimiter, resendOtp);
router.post("/logout", protect, logoutUser);
router.get("/me", protect, getMe);

export default router;
