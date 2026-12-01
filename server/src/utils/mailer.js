import nodemailer from "nodemailer";

// Captured messages when NODE_ENV === "test" so tests can read the code
// without any network access or mocking.
export const testOutbox = [];

let transporter = null;
const getTransporter = () => {
  if (!process.env.SMTP_HOST) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === "true", // true for port 465, false for 587/2525 (STARTTLS)
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined,
      // Fail fast instead of hanging the request if the host/port is unreachable
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }
  return transporter;
};

const PURPOSE_COPY = {
  register: { subject: "Verify your EventHub email", lead: "Use this code to verify your email and finish creating your account." },
  login: { subject: "Your EventHub login code", lead: "Use this code to finish signing in." },
};

export const sendOtpEmail = async ({ to, name, code, purpose, ttlMinutes }) => {
  const copy = PURPOSE_COPY[purpose];

  if (process.env.NODE_ENV === "test") {
    testOutbox.push({ to, code, purpose });
    return;
  }

  const transport = getTransporter();
  if (!transport) {
    if (process.env.NODE_ENV === "production") {
      const err = new Error("Email service is not configured");
      err.statusCode = 503;
      throw err;
    }
    // Local development convenience only - never reached in production.
    console.log(`[dev] ${purpose} OTP for ${to}: ${code} (SMTP not configured)`);
    return;
  }

  const text =
    `Hi ${name || "there"},\n\n${copy.lead}\n\nYour code: ${code}\n\n` +
    `It expires in ${ttlMinutes} minutes. If you didn't request this, you can ignore this email.`;
  const html =
    `<p>Hi ${name || "there"},</p><p>${copy.lead}</p>` +
    `<p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">${code}</p>` +
    `<p>It expires in ${ttlMinutes} minutes. If you didn't request this, you can ignore this email.</p>`;

  try {
    await transport.sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to,
      subject: copy.subject,
      text,
      html,
    });
  } catch (err) {
    // Log the failure class only - never credentials or the message body (it contains the code).
    console.error("OTP email failed:", err.code || err.name);
    const e = new Error("We couldn't send the verification email. Please try again shortly.");
    e.statusCode = 502;
    throw e;
  }
};
