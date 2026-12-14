import { createApp } from "./src/app.js";
import { connectDb } from "./src/config/db.js";
import { env } from "./src/config/env.js";
import { addNamesToCaptions, clearParked, removeX } from "./src/services/publishing/migrate.js";
import { startPublishingWorker } from "./src/services/publishing/runner.js";

async function main() {
  await connectDb();
  await removeX().catch((err) => console.error("Removing X failed:", err));
  await clearParked().catch((err) => console.error("Clearing parked platforms failed:", err));
  await addNamesToCaptions().catch((err) => console.error("Caption name upgrade failed:", err));
  const app = createApp();
  startPublishingWorker();
  app.listen(env.PORT, () => {
    console.log(`API listening on http://localhost:${env.PORT}`);
    if (!env.cloudinaryConfigured) {
      console.warn("Cloudinary is NOT configured: uploads will return 503 until credentials are set.");
    }
  });
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
