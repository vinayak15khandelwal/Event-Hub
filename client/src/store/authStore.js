import { create } from "zustand";
import api from "../api/axios";

// Only the email + purpose survive a refresh of the verify screen (sessionStorage,
// cleared when the tab closes). No code, password, token or session is stored.
const PENDING_KEY = "eventhub-pending-otp";
const loadPending = () => {
  try {
    return JSON.parse(sessionStorage.getItem(PENDING_KEY)) || null;
  } catch {
    return null;
  }
};
const savePending = (pending) => {
  try {
    if (pending) sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    else sessionStorage.removeItem(PENDING_KEY);
  } catch {
    /* storage unavailable - the flow still works for this page load */
  }
};

const useAuthStore = create((set, get) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true, // true until the initial /me check resolves
  error: null,
  // Set after a correct password / new registration while the emailed code is
  // still outstanding: { email, purpose: "register" | "login", ... }
  pendingOtp: loadPending(),

  clearPendingOtp: () => {
    savePending(null);
    set({ pendingOtp: null });
  },

  // Called once on app load. The JWT lives in an httpOnly cookie (not
  // readable by JS), so the only way to know if a session is valid is
  // to ask the backend.
  checkAuth: async () => {
    try {
      const res = await api.get("/auth/me");
      set({ user: res.data.user, isAuthenticated: true, isLoading: false });
    } catch {
      set({ user: null, isAuthenticated: false, isLoading: false });
    }
  },

  register: async ({ name, email, password, role }) => {
    set({ error: null });
    try {
      const res = await api.post("/auth/register", { name, email, password, role });
      if (res.data.otpRequired) {
        const pending = {
          email: res.data.email,
          purpose: res.data.purpose,
          emailSent: res.data.emailSent !== false,
          cooldownSeconds: res.data.cooldownSeconds,
        };
        savePending({ email: pending.email, purpose: pending.purpose });
        set({ pendingOtp: pending });
        return { success: false, otpRequired: true };
      }
      set({ user: res.data.user, isAuthenticated: true });
      return { success: true };
    } catch (err) {
      const message = err.response?.data?.message || "Registration failed";
      set({ error: message });
      return { success: false, message };
    }
  },

  login: async ({ email, password }) => {
    set({ error: null });
    try {
      const res = await api.post("/auth/login", { email, password });
      if (res.data.otpRequired) {
        const pending = {
          email: res.data.email,
          purpose: res.data.purpose,
          emailSent: res.data.emailSent !== false,
          cooldownSeconds: res.data.cooldownSeconds,
        };
        savePending({ email: pending.email, purpose: pending.purpose });
        set({ pendingOtp: pending });
        return { success: false, otpRequired: true };
      }
      set({ user: res.data.user, isAuthenticated: true });
      return { success: true };
    } catch (err) {
      // Correct password but the email was never verified: continue verification.
      if (err.response?.status === 403 && err.response.data?.code === "EMAIL_NOT_VERIFIED") {
        const pending = {
          email: err.response.data.email,
          purpose: "register",
          emailSent: true,
          notice: err.response.data.message,
        };
        savePending({ email: pending.email, purpose: pending.purpose });
        set({ pendingOtp: pending });
        return { success: false, otpRequired: true };
      }
      const message = err.response?.data?.message || "Login failed";
      set({ error: message });
      return { success: false, message };
    }
  },

  // Completes registration/login. Errors are returned (not stored globally) so
  // the verify screen can show them next to the input.
  verifyOtp: async (otp) => {
    const pending = get().pendingOtp;
    try {
      const res = await api.post("/auth/verify-otp", {
        email: pending.email,
        purpose: pending.purpose,
        otp,
      });
      savePending(null);
      set({ user: res.data.user, isAuthenticated: true, pendingOtp: null });
      return { success: true };
    } catch (err) {
      return {
        success: false,
        message: err.response?.data?.message || "Verification failed",
      };
    }
  },

  resendOtp: async () => {
    const pending = get().pendingOtp;
    try {
      const res = await api.post("/auth/resend-otp", {
        email: pending.email,
        purpose: pending.purpose,
      });
      return { success: true, cooldownSeconds: res.data.cooldownSeconds };
    } catch (err) {
      return {
        success: false,
        message: err.response?.data?.message || "Couldn't resend the code",
        retryAfterSeconds: err.response?.data?.retryAfterSeconds,
      };
    }
  },

  logout: async () => {
    await api.post("/auth/logout");
    set({ user: null, isAuthenticated: false });
  },
}));

export default useAuthStore;
