import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryServer } from "mongodb-memory-server";
import app from "../app.js";
import User from "../models/User.js";
import Otp from "../models/Otp.js";
import { testOutbox } from "../utils/mailer.js";
import { generateCode, hashCode } from "../utils/otp.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_for_jest_only";
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "1h";

let mongoServer;

beforeAll(async () => {
  // jest.setup.js turns OTP off for the legacy suites; this file tests the real flow.
  process.env.OTP_ENABLED = "true";
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
}, 120000);

afterAll(async () => {
  process.env.OTP_ENABLED = "false";
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(() => {
  testOutbox.length = 0;
});

afterEach(async () => {
  for (const key in mongoose.connection.collections) {
    await mongoose.connection.collections[key].deleteMany({});
  }
});

const EMAIL = "otp.user@example.com";
const PASSWORD = "password123";

const register = (overrides = {}) =>
  request(app)
    .post("/api/auth/register")
    .send({ name: "Otp User", email: EMAIL, password: PASSWORD, role: "attendee", ...overrides });

const verify = (otp, purpose, email = EMAIL) =>
  request(app).post("/api/auth/verify-otp").send({ email, otp, purpose });

const resend = (purpose, email = EMAIL) =>
  request(app).post("/api/auth/resend-otp").send({ email, purpose });

const login = (password = PASSWORD, email = EMAIL) =>
  request(app).post("/api/auth/login").send({ email, password });

// Latest emailed code for this address+purpose (read from the test outbox)
const lastCode = (purpose, email = EMAIL) =>
  [...testOutbox].reverse().find((m) => m.to === email && m.purpose === purpose)?.code;

const wrongCodeFor = (code) => (code === "000000" ? "111111" : "000000");

// Backdate the resend cooldown so a resend is allowed without waiting 60s
const expireCooldown = async (purpose) => {
  const user = await User.findOne({ email: EMAIL });
  await Otp.updateOne({ user: user._id, purpose }, { $set: { lastSentAt: new Date(Date.now() - 61 * 1000) } });
};

const registerAndVerify = async (overrides = {}) => {
  await register(overrides);
  return verify(lastCode("register"), "register");
};

describe("OTP generation and storage", () => {
  it("generates 6-digit numeric codes", () => {
    for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^\d{6}$/);
  });

  it("hashes bind the code to user and purpose", () => {
    const h = hashCode("u1", "login", "123456");
    expect(h).not.toContain("123456");
    expect(h).not.toBe(hashCode("u2", "login", "123456"));
    expect(h).not.toBe(hashCode("u1", "register", "123456"));
  });

  it("stores only a hash of the emailed code, never the code itself", async () => {
    await register();
    const code = lastCode("register");
    const user = await User.findOne({ email: EMAIL });
    const doc = await Otp.findOne({ user: user._id, purpose: "register" }).lean();

    expect(code).toMatch(/^\d{6}$/);
    expect(doc.codeHash).not.toBe(code);
    expect(doc.codeHash).toBe(hashCode(user._id, "register", code));
    expect(JSON.stringify(doc)).not.toContain(`"${code}"`);
  });

  it("sets the expiry about 5 minutes out", async () => {
    await register();
    const user = await User.findOne({ email: EMAIL });
    const doc = await Otp.findOne({ user: user._id, purpose: "register" });
    const ms = doc.expiresAt.getTime() - Date.now();
    expect(ms).toBeGreaterThan(4.5 * 60 * 1000);
    expect(ms).toBeLessThanOrEqual(5 * 60 * 1000);
  });
});

describe("Registration with OTP", () => {
  it("creates an unverified account and issues NO session until verified", async () => {
    const res = await register();
    expect(res.statusCode).toBe(201);
    expect(res.body.otpRequired).toBe(true);
    expect(res.body.purpose).toBe("register");
    expect(res.body.token).toBeUndefined();
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(testOutbox).toHaveLength(1);

    const user = await User.findOne({ email: EMAIL });
    expect(user.isEmailVerified).toBe(false);
  });

  it("blocks password login for an unverified account and points to verification", async () => {
    await register();
    const res = await login();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe("EMAIL_NOT_VERIFIED");
    expect(res.body.token).toBeUndefined();
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("verifies the email with the emailed code and starts a working session", async () => {
    await register({ role: "organizer" });
    const res = await verify(lastCode("register"), "register");

    expect(res.statusCode).toBe(200);
    expect(res.body.token).toBeDefined();
    expect(res.headers["set-cookie"][0]).toMatch(/token=/);
    expect(res.body.user.role).toBe("organizer"); // role preserved

    const user = await User.findOne({ email: EMAIL });
    expect(user.isEmailVerified).toBe(true);

    const me = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${res.body.token}`);
    expect(me.statusCode).toBe(200);
    expect(me.body.user.email).toBe(EMAIL);
  });

  it("still rejects a duplicate registration for an already-verified email", async () => {
    await registerAndVerify();
    const res = await register();
    expect(res.statusCode).toBe(400);
  });

  it("lets a new registration replace an abandoned, unverified one (no email squatting)", async () => {
    await register({ password: "squatter-password" });
    testOutbox.length = 0;
    await expireCooldown("register");

    const second = await register({ password: "real-owner-password" });
    expect(second.statusCode).toBe(201);
    const verified = await verify(lastCode("register"), "register");
    expect(verified.statusCode).toBe(200);

    expect((await login("squatter-password")).statusCode).toBe(401);
    // verified now, so a correct login proceeds to the OTP step
    expect((await login("real-owner-password")).body.otpRequired).toBe(true);
  });
});

describe("OTP verification errors", () => {
  it("rejects an incorrect code and reports remaining attempts", async () => {
    await register();
    const wrong = wrongCodeFor(lastCode("register"));
    const res = await verify(wrong, "register");
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe("Incorrect code. 4 attempts remaining.");
    expect(res.body.token).toBeUndefined();
  });

  it("rejects a malformed code before touching the database", async () => {
    await register();
    const res = await verify("12ab", "register");
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/6-digit/);
  });

  it("rejects an expired code with a clear message, even if the code is correct", async () => {
    await register();
    const code = lastCode("register");
    const user = await User.findOne({ email: EMAIL });
    await Otp.updateOne(
      { user: user._id, purpose: "register" },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );

    const res = await verify(code, "register");
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/expired/i);
    expect((await User.findOne({ email: EMAIL })).isEmailVerified).toBe(false);
  });

  it("cannot reuse a code after successful verification", async () => {
    await register();
    const code = lastCode("register");
    expect((await verify(code, "register")).statusCode).toBe(200);

    const again = await verify(code, "register");
    expect(again.statusCode).toBe(400);
    expect(again.body.message).toMatch(/already been used/i);
    expect(again.body.token).toBeUndefined();
  });

  it("locks the code after too many wrong attempts - even the correct code is then refused", async () => {
    await register();
    const code = lastCode("register");
    const wrong = wrongCodeFor(code);

    let last;
    for (let i = 0; i < 5; i++) last = await verify(wrong, "register");
    expect(last.statusCode).toBe(429);
    expect(last.body.message).toMatch(/too many incorrect attempts/i);

    const correctButLocked = await verify(code, "register");
    expect(correctButLocked.statusCode).toBe(429);
    expect(correctButLocked.body.token).toBeUndefined();
    expect((await User.findOne({ email: EMAIL })).isEmailVerified).toBe(false);
  });

  it("holds the attempt cap under concurrent guessing", async () => {
    await register();
    const code = lastCode("register");
    const wrong = wrongCodeFor(code);

    await Promise.all(Array.from({ length: 12 }, () => verify(wrong, "register")));
    const user = await User.findOne({ email: EMAIL });
    const doc = await Otp.findOne({ user: user._id, purpose: "register" });
    expect(doc.attempts).toBeLessThanOrEqual(5); // cap not exceeded by racing requests
    expect((await verify(code, "register")).statusCode).toBe(429);
  });

  it("gives an unknown email the same answer as 'no code', so accounts can't be enumerated", async () => {
    const res = await verify("123456", "login", "nobody@example.com");
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/no active verification code/i);
  });

  it("does not accept a login code for the register purpose (purpose is bound)", async () => {
    await registerAndVerify();
    testOutbox.length = 0;
    await login();
    const loginCode = lastCode("login");
    const res = await verify(loginCode, "register");
    expect(res.statusCode).toBe(400);
    expect(res.body.token).toBeUndefined();
  });
});

describe("Login with OTP", () => {
  it("requires the emailed code after a correct password - no session before it", async () => {
    await registerAndVerify();
    testOutbox.length = 0;

    const res = await login();
    expect(res.statusCode).toBe(200);
    expect(res.body.otpRequired).toBe(true);
    expect(res.body.purpose).toBe("login");
    expect(res.body.token).toBeUndefined();
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(lastCode("login")).toMatch(/^\d{6}$/);

    const done = await verify(lastCode("login"), "login");
    expect(done.statusCode).toBe(200);
    expect(done.body.token).toBeDefined();
    const me = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${done.body.token}`);
    expect(me.statusCode).toBe(200);
  });

  it("sends no code and issues no session for a wrong password", async () => {
    await registerAndVerify();
    testOutbox.length = 0;
    const res = await login("wrong-password");
    expect(res.statusCode).toBe(401);
    expect(testOutbox).toHaveLength(0);
  });

  it("does not email a second code when a usable one was just sent (retyped password)", async () => {
    await registerAndVerify();
    testOutbox.length = 0;
    await login();
    const firstCode = lastCode("login");

    const second = await login();
    expect(second.statusCode).toBe(200);
    expect(second.body.otpRequired).toBe(true);
    expect(second.body.emailSent).toBe(false);
    expect(testOutbox.filter((m) => m.purpose === "login")).toHaveLength(1);
    expect((await verify(firstCode, "login")).statusCode).toBe(200); // the first code still works
  });

  it("allows a fresh login code right away after the previous one was used", async () => {
    await registerAndVerify();
    await login();
    await verify(lastCode("login"), "login");
    testOutbox.length = 0;

    const again = await login();
    expect(again.body.emailSent).toBe(true);
    expect(lastCode("login")).toMatch(/^\d{6}$/);
  });
});

describe("Resend OTP and cooldown", () => {
  it("refuses a resend inside the cooldown and tells the client how long to wait", async () => {
    await register();
    testOutbox.length = 0;

    const res = await resend("register");
    expect(res.statusCode).toBe(429);
    expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(res.body.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(testOutbox).toHaveLength(0); // nothing sent
  });

  it("sends a new code after the cooldown, and the old code stops working", async () => {
    await register();
    const oldCode = lastCode("register");
    await expireCooldown("register");

    const res = await resend("register");
    expect(res.statusCode).toBe(200);
    const newCode = lastCode("register");
    expect(testOutbox).toHaveLength(2);

    if (newCode !== oldCode) {
      expect((await verify(oldCode, "register")).statusCode).toBe(400);
    }
    expect((await verify(newCode, "register")).statusCode).toBe(200);
  });

  it("caps sends per hour", async () => {
    await register();
    const user = await User.findOne({ email: EMAIL });
    await Otp.updateOne(
      { user: user._id, purpose: "register" },
      { $set: { sendCount: 5, lastSentAt: new Date(Date.now() - 61 * 1000) } }
    );
    testOutbox.length = 0;

    const res = await resend("register");
    expect(res.statusCode).toBe(429);
    expect(res.body.message).toMatch(/too many codes/i);
    expect(testOutbox).toHaveLength(0);
  });

  it("does not reveal whether an account exists or send anything for an unknown email", async () => {
    const res = await resend("login", "ghost@example.com");
    expect(res.statusCode).toBe(200);
    expect(res.body.message).toMatch(/if a code was requested/i);
    expect(testOutbox).toHaveLength(0);
  });

  it("cannot be used to start a login flow without a correct password first", async () => {
    await registerAndVerify();
    testOutbox.length = 0;
    const res = await resend("login"); // no password step happened
    expect(res.statusCode).toBe(200);
    expect(testOutbox).toHaveLength(0);
  });
});
