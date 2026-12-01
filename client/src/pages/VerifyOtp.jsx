import { useEffect, useState } from "react";
import { Navigate, useNavigate, Link } from "react-router-dom";
import useAuthStore from "../store/authStore";
import { toast } from "../store/toastStore";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import Alert from "../components/ui/Alert";
import { inputClasses, labelClasses } from "../components/ui/formClasses";

const VerifyOtp = () => {
  const { pendingOtp, isAuthenticated, verifyOtp, resendOtp, clearPendingOtp } = useAuthStore();
  const navigate = useNavigate();

  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState("");
  // Seconds until "Resend" is allowed again. Seeded from the server's cooldown;
  // the server enforces it regardless of what this timer shows.
  const [cooldown, setCooldown] = useState(pendingOtp?.cooldownSeconds || 0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  if (isAuthenticated) return <Navigate to="/" replace />;
  if (!pendingOtp) return <Navigate to="/login" replace />;

  const isRegister = pendingOtp.purpose === "register";

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setSubmitting(true);
    const result = await verifyOtp(code);
    setSubmitting(false);
    if (result.success) {
      toast.success(isRegister ? "Email verified - welcome to EventHub!" : "Signed in");
      navigate("/");
    } else {
      setError(result.message);
      setCode("");
    }
  };

  const handleResend = async () => {
    setError("");
    setResending(true);
    const result = await resendOtp();
    setResending(false);
    if (result.success) {
      setCooldown(result.cooldownSeconds || 60);
      setCode("");
      toast.success("A new code has been sent");
    } else {
      if (result.retryAfterSeconds) setCooldown(result.retryAfterSeconds);
      setError(result.message);
    }
  };

  const handleBack = () => {
    clearPendingOtp();
    navigate(isRegister ? "/register" : "/login");
  };

  return (
    <div className="relative flex min-h-[80vh] items-center justify-center overflow-hidden px-4">
      <div className="bg-glow-blob pointer-events-none absolute -top-20 left-1/2 h-72 w-72 -translate-x-1/2 opacity-40" aria-hidden="true" />
      <Card className="animate-scale-in relative w-full max-w-sm p-6">
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              {isRegister ? "Verify your email" : "Enter your login code"}
            </h1>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              We sent a 6-digit code to{" "}
              <span className="font-medium text-slate-700 dark:text-slate-300">{pendingOtp.email}</span>.
              It expires in 5 minutes.
            </p>
          </div>

          {pendingOtp.notice && <Alert variant="info">{pendingOtp.notice}</Alert>}
          {pendingOtp.emailSent === false && !error && (
            <Alert variant="warning">
              {isRegister
                ? "We couldn't send the email just now. Use “Resend code” below."
                : "A code was already sent a moment ago - check your inbox, or resend when the timer ends."}
            </Alert>
          )}
          {error && <Alert variant="error">{error}</Alert>}

          <div>
            <label htmlFor="otp" className={labelClasses}>
              Verification code
            </label>
            <input
              id="otp"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              className={`${inputClasses} text-center font-mono text-2xl tracking-[0.5em]`}
              placeholder="••••••"
            />
          </div>

          <Button type="submit" loading={submitting} disabled={code.length !== 6} className="w-full">
            {submitting ? "Verifying..." : isRegister ? "Verify & create account" : "Verify & sign in"}
          </Button>

          <div className="flex items-center justify-between text-sm">
            <button
              type="button"
              onClick={handleResend}
              disabled={cooldown > 0 || resending}
              className="font-medium text-brand-600 hover:underline disabled:cursor-not-allowed disabled:text-slate-400 disabled:no-underline dark:text-brand-400 dark:disabled:text-slate-600"
            >
              {resending ? "Sending..." : cooldown > 0 ? `Resend code in ${cooldown}s` : "Resend code"}
            </button>
            <button
              type="button"
              onClick={handleBack}
              className="text-slate-500 hover:underline dark:text-slate-400"
            >
              {isRegister ? "Back to sign up" : "Back to log in"}
            </button>
          </div>
        </form>
      </Card>
    </div>
  );
};

export default VerifyOtp;
