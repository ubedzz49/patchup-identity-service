import { Redis } from "ioredis";
import { buildApp } from "./app.js";
import { buildDbPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { logger } from "./logger.js";

for (const k of ["INTERNAL_SERVICE_TOKEN", "JWT_SECRET"]) {
  if (!process.env[k]) {
    logger.fatal(`${k} is not set, refusing to start`);
    process.exit(1);
  }
}
const db = buildDbPool();
await runMigrations(db);

// the first admin comes from the secrets file as a scrypt hash; never a plain password
if (process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD_HASH) {
  await db.query("INSERT INTO admin_users (username, password_hash) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING", [process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD_HASH]);
}

const redis = new Redis({ host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT ?? 6379), password: process.env.REDIS_PASSWORD, keyPrefix: "identity:" });
const app = buildApp(db, redis);
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 4000) });

// settle verification calls nobody resolved, every minute
setInterval(() => {
  app
    .inject({ method: "POST", url: "/internal/verify-calls/sweep", headers: { "x-internal-token": process.env.INTERNAL_SERVICE_TOKEN! } })
    .catch((err) => logger.warn({ err: err.message }, "verify call sweep failed"));
}, 60_000).unref();
