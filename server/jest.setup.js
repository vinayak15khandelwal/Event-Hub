// Existing suites register and log in only to obtain a session token, so they run
// with the OTP step off. otp.test.js turns it on explicitly to test the real flow.
process.env.OTP_ENABLED = "false";
