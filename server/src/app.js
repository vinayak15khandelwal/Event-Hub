import express from "express";
import cors from "cors";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import { notFound, errorHandler } from "./middleware/errorMiddleware.js";
import authRoutes from "./routes/authRoutes.js";
import eventRoutes from "./routes/eventRoutes.js";
import seatRoutes from "./routes/seatRoutes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import dashboardRoutes from "./routes/dashboardRoutes.js";
import announcementRoutes from "./routes/announcementRoutes.js";
import checkinRoutes from "./routes/checkinRoutes.js";

const app = express();

// On Render the app is behind one proxy hop; without this every request looks
// like it comes from the proxy's IP and per-IP rate limiting can't tell clients apart.
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

// --- Core middleware ---
app.use(
  cors({
    origin: process.env.CLIENT_URL || "http://localhost:5173",
    credentials: true,
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

if (process.env.NODE_ENV !== "test") {
  app.use(morgan("dev"));
}

// --- Health check (proves the monorepo + DB wiring works) ---
app.get("/api/health", (req, res) => {
  res.json({ success: true, message: "EventHub API is running" });
});

// --- Feature routes ---
app.use("/api/auth", authRoutes);
app.use("/api/events", eventRoutes);
app.use("/api/events/:eventId/seats", seatRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/events/:eventId/dashboard", dashboardRoutes);
app.use("/api/events/:eventId/announcements", announcementRoutes);
app.use("/api/events/:eventId/checkin", checkinRoutes);

// --- 404 + error handling (always last) ---
app.use(notFound);
app.use(errorHandler);

export default app;
