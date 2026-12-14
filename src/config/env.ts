import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().default(4000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  CLIENT_ORIGIN: z.string().default("http://localhost:3000"),
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_EXPIRES_IN: z.string().default("7d"),
  COOKIE_SAMESITE: z.enum(["lax", "none", "strict"]).default("lax"),
  COOKIE_DOMAIN: z.string().optional().default(""),
  CLOUDINARY_CLOUD_NAME: z.string().optional().default(""),
  CLOUDINARY_API_KEY: z.string().optional().default(""),
  CLOUDINARY_API_SECRET: z.string().optional().default(""),
  // Social publishing. Everything is optional: a missing value only disables that part.
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .regex(/^([0-9a-fA-F]{64})?$/, "TOKEN_ENCRYPTION_KEY must be 64 hex characters")
    .optional()
    .default(""),
  CRON_SECRET: z.string().regex(/^(.{24,})?$/, "CRON_SECRET must be at least 24 characters").optional().default(""),
  PUBLISH_WORKER_ENABLED: z.enum(["", "true", "false"]).optional().default(""),
  META_APP_ID: z.string().optional().default(""),
  META_APP_SECRET: z.string().optional().default(""),
  META_LOGIN_CONFIG_ID: z.string().optional().default(""),
  THREADS_APP_ID: z.string().optional().default(""),
  THREADS_APP_SECRET: z.string().optional().default(""),
  GOOGLE_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(""),
  // Groq writes the captions. Without a key, the caption templates are used as they are.
  GROQ_API_KEY: z.string().optional().default(""),
  // Comma separated. These platforms are hidden and nothing is queued for them.
  PARKED_PLATFORMS: z.string().optional().default("facebook"),
  GROQ_MODEL: z.string().optional().default("openai/gpt-oss-120b"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
  }
  console.error("Copy server/.env.example to server/.env and fill it in.");
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === "production",
  // Off by default outside production, so a development server that shares the live database
  // never posts anything.
  publishWorkerEnabled: parsed.data.PUBLISH_WORKER_ENABLED
    ? parsed.data.PUBLISH_WORKER_ENABLED === "true"
    : parsed.data.NODE_ENV === "production",
  clientOrigins: parsed.data.CLIENT_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean),
  parkedPlatforms: parsed.data.PARKED_PLATFORMS.split(",").map((s) => s.trim()).filter(Boolean),
  cloudinaryConfigured: Boolean(
    parsed.data.CLOUDINARY_CLOUD_NAME && parsed.data.CLOUDINARY_API_KEY && parsed.data.CLOUDINARY_API_SECRET,
  ),
};
