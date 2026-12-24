import { migrateDatabase } from "../src/persistence.js";

if (!process.env.DATABASE_URL_UNPOOLED && !process.env.DATABASE_URL) {
  console.error("DATABASE_URL_UNPOOLED or DATABASE_URL is required to migrate Neon.");
  process.exit(1);
}
await migrateDatabase();
console.log("Twiggy Neon schema is ready.");
