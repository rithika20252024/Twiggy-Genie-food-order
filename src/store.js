import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { safeProfile } from "./guardrails.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "data", name), "utf8"));

export const restaurants = readJson("restaurants.json");
export const dishes = readJson("dishes.json");
export const intents = readJson("intents.json");
export const restaurantById = new Map(restaurants.map((restaurant) => [restaurant.id, restaurant]));
export const dishById = new Map(dishes.map((dish) => [dish.id, dish]));
export const dishesByRestaurant = new Map();
for (const dish of dishes) {
  if (!dishesByRestaurant.has(dish.restaurant_id)) dishesByRestaurant.set(dish.restaurant_id, []);
  dishesByRestaurant.get(dish.restaurant_id).push(dish);
}

export const state = {
  users: new Map(),
  usersByEmail: new Map(),
  tokens: new Map(),
  carts: new Map(),
  confirmations: new Map(),
  orders: new Map(),
  groups: new Map(),
  events: []
};

export function hashPassword(password) {
  const value = String(password || "");
  const salt = crypto.randomBytes(16).toString("hex");
  const digest = crypto.scryptSync(value, salt, 64).toString("hex");
  return `${salt}:${digest}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !String(stored).includes(":")) return false;
  const [salt, expectedHex] = String(stored).split(":");
  try {
    const expected = Buffer.from(expectedHex, "hex");
    const actual = crypto.scryptSync(String(password || ""), salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

const cityCenters = {
  Bengaluru: [12.9716, 77.5946],
  Mumbai: [19.076, 72.8777],
  Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867],
  Pune: [18.5204, 73.8567],
  Chennai: [13.0827, 80.2707]
};

export function createUser({ name = "Eval User", email, password, profile = {} } = {}) {
  const id = `U_${crypto.randomUUID()}`;
  const safe = safeProfile(profile);
  const center = cityCenters[safe.city] || cityCenters.Bengaluru;
  const user = {
    id,
    name: String(name),
    email: email ? String(email).toLowerCase() : undefined,
    passwordHash: password ? hashPassword(password) : undefined,
    profile: { ...safe, lat: safe.lat ?? center[0], lng: safe.lng ?? center[1] },
    createdAt: new Date().toISOString()
  };
  state.users.set(id, user);
  if (user.email) state.usersByEmail.set(user.email, user);
  state.carts.set(id, { userId: id, restaurantId: null, items: [], updatedAt: new Date().toISOString() });
  return user;
}

export function issueToken(userId) {
  const token = `twg_${crypto.randomBytes(24).toString("hex")}`;
  state.tokens.set(token, { userId, expiresAt: Date.now() + 1000 * 60 * 60 * 24 });
  return token;
}

export function userForToken(token) {
  const record = state.tokens.get(token);
  if (!record || record.expiresAt <= Date.now()) {
    if (record) state.tokens.delete(token);
    return null;
  }
  return state.users.get(record.userId) || null;
}

export function createEvalUser(profile) {
  const user = createUser({
    name: "Eval User",
    email: `eval-${crypto.randomUUID()}@twiggy.local`,
    password: crypto.randomBytes(16).toString("hex"),
    profile
  });
  return { user, token: issueToken(user.id) };
}

export function getUserCart(userId) {
  if (!state.carts.has(userId)) state.carts.set(userId, { userId, restaurantId: null, items: [], updatedAt: new Date().toISOString() });
  return state.carts.get(userId);
}

export function recordEvent(type, userId, payload = {}) {
  state.events.push({ id: crypto.randomUUID(), type, userId, payload, at: new Date().toISOString() });
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}
