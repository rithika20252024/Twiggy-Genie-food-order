import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { safeProfile } from "./guardrails.js";
import { getUserCart, state } from "./store.js";

const { Pool } = pg;
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const persistenceEnabled = Boolean(process.env.DATABASE_URL);
const pool = persistenceEnabled
  ? (globalThis.__twiggyNeonPool ||= new Pool({ connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 }))
  : null;
let schemaPromise;

export async function ensureDatabase() {
  if (!persistenceEnabled) return;
  if (!schemaPromise) {
    const schema = fs.readFileSync(path.join(ROOT, "db", "schema.sql"), "utf8");
    schemaPromise = pool.query(schema).catch((error) => {
      schemaPromise = undefined;
      throw error;
    });
  }
  await schemaPromise;
}

export async function migrateDatabase() {
  const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is required.");
  const migrationPool = new Pool({ connectionString, max: 1 });
  try {
    const schema = fs.readFileSync(path.join(ROOT, "db", "schema.sql"), "utf8");
    await migrationPool.query(schema);
  } finally {
    await migrationPool.end();
  }
}

function userFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email || undefined,
    passwordHash: row.password_hash || undefined,
    profile: safeProfile(row.profile || {}),
    createdAt: new Date(row.created_at).toISOString()
  };
}

function restoreCart(userId, row) {
  state.carts.set(userId, row
    ? { userId, restaurantId: row.restaurant_id, items: row.items || [], updatedAt: new Date(row.updated_at).toISOString() }
    : { userId, restaurantId: null, items: [], updatedAt: new Date().toISOString() });
}

async function hydrateUser(user) {
  state.users.set(user.id, user);
  if (user.email) state.usersByEmail.set(user.email, user);
  const [cartResult, confirmationResult, orderResult] = await Promise.all([
    pool.query("SELECT * FROM twiggy_carts WHERE user_id = $1", [user.id]),
    pool.query("SELECT * FROM twiggy_confirmations WHERE user_id = $1", [user.id]),
    pool.query("SELECT payload FROM twiggy_orders WHERE user_id = $1", [user.id])
  ]);
  restoreCart(user.id, cartResult.rows[0]);
  for (const id of [...state.confirmations.values()].filter((entry) => entry.userId === user.id).map((entry) => entry.id)) state.confirmations.delete(id);
  for (const row of confirmationResult.rows) state.confirmations.set(row.id, {
    id: row.id,
    userId: row.user_id,
    fingerprint: row.fingerprint,
    total: Number(row.total),
    requiresReconfirmation: row.requires_reconfirmation,
    expiresAt: new Date(row.expires_at).getTime(),
    used: row.used
  });
  for (const id of [...state.orders.values()].filter((entry) => entry.userId === user.id).map((entry) => entry.id)) state.orders.delete(id);
  for (const row of orderResult.rows) state.orders.set(row.payload.id, row.payload);
  return user;
}

export async function userForPersistedToken(token) {
  if (!persistenceEnabled || !token) return null;
  await ensureDatabase();
  const result = await pool.query(`
    SELECT t.token, t.expires_at, u.*
    FROM twiggy_tokens t JOIN twiggy_users u ON u.id = t.user_id
    WHERE t.token = $1
  `, [token]);
  const row = result.rows[0];
  if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
    if (row) await pool.query("DELETE FROM twiggy_tokens WHERE token = $1", [token]);
    return null;
  }

  const user = userFromRow(row);
  state.tokens.set(token, { userId: user.id, expiresAt: new Date(row.expires_at).getTime() });
  return hydrateUser(user);
}

export async function userByPersistedEmail(email) {
  if (!persistenceEnabled || !email) return null;
  await ensureDatabase();
  const result = await pool.query("SELECT * FROM twiggy_users WHERE email = $1", [String(email).toLowerCase()]);
  const row = result.rows[0];
  return row ? hydrateUser(userFromRow(row)) : null;
}

export async function groupByPersistedId(groupId) {
  if (!persistenceEnabled || !groupId) return null;
  await ensureDatabase();
  const result = await pool.query("SELECT payload FROM twiggy_groups WHERE id = $1", [groupId]);
  const group = result.rows[0]?.payload || null;
  if (group) state.groups.set(group.id, group);
  return group;
}

export async function persistGroup(group) {
  if (!persistenceEnabled || !group) return;
  await ensureDatabase();
  await pool.query(`
    INSERT INTO twiggy_groups (id, owner_user_id, payload, created_at, updated_at)
    VALUES ($1, $2, $3::jsonb, $4, $5)
    ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at
  `, [group.id, group.ownerId, JSON.stringify(group), group.createdAt, group.updatedAt]);
}

export async function persistUserState(user, token) {
  if (!persistenceEnabled || !user) return;
  await ensureDatabase();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO twiggy_users (id, name, email, password_hash, profile, created_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email,
        password_hash = EXCLUDED.password_hash, profile = EXCLUDED.profile
    `, [user.id, user.name, user.email || null, user.passwordHash || null, JSON.stringify(user.profile), user.createdAt]);

    if (token) {
      const tokenRecord = state.tokens.get(token);
      if (tokenRecord) await client.query(`
        INSERT INTO twiggy_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)
        ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, expires_at = EXCLUDED.expires_at
      `, [token, user.id, new Date(tokenRecord.expiresAt)]);
    }

    const cart = getUserCart(user.id);
    await client.query(`
      INSERT INTO twiggy_carts (user_id, restaurant_id, items, updated_at) VALUES ($1, $2, $3::jsonb, $4)
      ON CONFLICT (user_id) DO UPDATE SET restaurant_id = EXCLUDED.restaurant_id, items = EXCLUDED.items, updated_at = EXCLUDED.updated_at
    `, [user.id, cart.restaurantId, JSON.stringify(cart.items), cart.updatedAt]);

    await client.query("DELETE FROM twiggy_confirmations WHERE user_id = $1", [user.id]);
    for (const confirmation of state.confirmations.values()) if (confirmation.userId === user.id) {
      await client.query(`INSERT INTO twiggy_confirmations
        (id, user_id, fingerprint, total, requires_reconfirmation, expires_at, used)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [confirmation.id, user.id, confirmation.fingerprint, confirmation.total, confirmation.requiresReconfirmation, new Date(confirmation.expiresAt), confirmation.used]);
    }

    await client.query("DELETE FROM twiggy_orders WHERE user_id = $1", [user.id]);
    for (const order of state.orders.values()) if (order.userId === user.id) {
      await client.query("INSERT INTO twiggy_orders (id, user_id, payload, created_at) VALUES ($1, $2, $3::jsonb, $4)", [order.id, user.id, JSON.stringify(order), order.createdAt]);
    }
    for (const event of state.events) if (event.userId === user.id) {
      await client.query(`INSERT INTO twiggy_events (id, user_id, event_type, payload, occurred_at)
        VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT (id) DO NOTHING`, [event.id, user.id, event.type, JSON.stringify(event.payload), event.at]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
