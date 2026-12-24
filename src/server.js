import http from "node:http";
import crypto from "node:crypto";
import { URL } from "node:url";
import fs from "node:fs";
import pathUtil from "node:path";
import { fileURLToPath } from "node:url";
import { createEvalUser, createUser, issueToken, state, userForToken, verifyPassword } from "./store.js";
import { addToCart, cancelOrder, clearCart, getMenu, listOrders, placeOrder, previewOrder, searchRestaurants, setCartQuantity, trackOrder, viewCart } from "./commerce.js";
import { handleMcpMessage, sessionId } from "./mcp.js";
import { runGenie } from "./agent.js";
import { DIETS } from "./guardrails.js";
import { persistUserState, userByPersistedEmail, userForPersistedToken } from "./persistence.js";

const PORT = Number(process.env.PORT || 8787);
const PUBLIC_DIR = pathUtil.join(pathUtil.dirname(pathUtil.dirname(fileURLToPath(import.meta.url))), "public");

function json(res, status, payload, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(payload));
}

function sse(res, event, payload) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let value = "";
    req.on("data", (chunk) => { value += chunk; if (value.length > 2_000_000) reject(new Error("Request too large.")); });
    req.on("end", () => {
      if (!value) return resolve({});
      try { resolve(JSON.parse(value)); } catch { reject(new Error("Body must be valid JSON.")); }
    });
    req.on("error", reject);
  });
}

function tokenFrom(req) {
  const header = req.headers.authorization || "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : null;
}

async function authenticated(req, res) {
  const token = tokenFrom(req);
  const user = await userForPersistedToken(token) || userForToken(token);
  if (!user) { json(res, 401, { error: "Missing or invalid bearer token." }); return null; }
  return user;
}

function validateProfile(profile = {}) {
  if (profile.diet && !DIETS.has(profile.diet)) throw new Error("diet must be veg, jain, eggetarian or nonveg");
  if (!profile.city) throw new Error("city is required");
  return profile;
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = url.pathname;
  const method = req.method;

  if (method === "OPTIONS") { res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization,content-type,mcp-session-id", "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS" }); return res.end(); }
  if (path === "/health" || path === "/api/health") return json(res, 200, { ok: true, service: "twiggy-genie", dataset: { restaurants: 120, dishes: 3000 } });
  if (method === "GET" && !path.startsWith("/api/") && path !== "/mcp") {
    const requested = path === "/" ? "/index.html" : path;
    const file = pathUtil.join(PUBLIC_DIR, requested);
    if (file.startsWith(PUBLIC_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
      res.writeHead(200, { "content-type": types[pathUtil.extname(file)] || "application/octet-stream" });
      return res.end(fs.readFileSync(file));
    }
  }

  if (path === "/api/eval/token" && method === "POST") {
    try { const body = await readBody(req); validateProfile(body); const { token, user } = createEvalUser(body); await persistUserState(user, token); return json(res, 200, { token, user: { id: user.id, profile: user.profile } }); }
    catch (error) { return json(res, 400, { error: error.message }); }
  }

  if (path === "/api/auth/signup" && method === "POST") {
    try {
      const body = await readBody(req);
      if (!body.email || !body.password) throw new Error("email and password are required");
      if (state.usersByEmail.has(String(body.email).toLowerCase()) || await userByPersistedEmail(body.email)) throw new Error("An account with that email already exists.");
      validateProfile(body.profile || {});
      const user = createUser({ name: body.name || "Twiggy user", email: body.email, password: body.password, profile: body.profile });
      const token = issueToken(user.id);
      await persistUserState(user, token);
      return json(res, 201, { token, user: { id: user.id, name: user.name, email: user.email, profile: user.profile } });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (path === "/api/auth/login" && method === "POST") {
    try { const body = await readBody(req); const user = state.usersByEmail.get(String(body.email || "").toLowerCase()) || await userByPersistedEmail(body.email); if (!user || !verifyPassword(body.password, user.passwordHash)) return json(res, 401, { error: "Invalid email or password." }); const token = issueToken(user.id); await persistUserState(user, token); return json(res, 200, { token, user: { id: user.id, name: user.name, email: user.email, profile: user.profile } }); }
    catch (error) { return json(res, 400, { error: error.message }); }
  }

  if ((path === "/mcp" || path === "/api/mcp") && method === "POST") {
    const user = await authenticated(req, res); if (!user) return;
    try {
      const body = await readBody(req);
      const result = handleMcpMessage(user, body);
      if (body.method === "tools/call") await persistUserState(user);
      if (!result) { res.writeHead(202); return res.end(); }
      const headers = body.method === "initialize" ? { "MCP-Session-Id": sessionId(), "access-control-expose-headers": "MCP-Session-Id" } : {};
      return json(res, 200, result, headers);
    } catch (error) { return json(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: error.message } }); }
  }

  const user = await authenticated(req, res); if (!user) return;
  try {
    if (path === "/api/profile" && method === "GET") return json(res, 200, { id: user.id, name: user.name, email: user.email, profile: user.profile });
    if (path === "/api/profile" && method === "PATCH") { const body = await readBody(req); validateProfile({ ...user.profile, ...body }); user.profile = { ...user.profile, ...body }; await persistUserState(user); return json(res, 200, { profile: user.profile }); }
    if (path === "/api/restaurants/search" && method === "GET") return json(res, 200, searchRestaurants(user, Object.fromEntries(url.searchParams.entries())));
    const menuMatch = path.match(/^\/api\/restaurants\/([^/]+)\/menu$/);
    if (menuMatch && method === "GET") return json(res, 200, getMenu(user, menuMatch[1], Object.fromEntries(url.searchParams.entries())));
    if (path === "/api/cart" && method === "GET") return json(res, 200, viewCart(user));
    if (path === "/api/cart/items" && method === "POST") { const body = await readBody(req); const result = addToCart(user, body.dish_id, body.quantity ?? 1); await persistUserState(user); return json(res, 200, result); }
    if (path === "/api/cart/clear" && method === "POST") { const result = clearCart(user); await persistUserState(user); return json(res, 200, result); }
    const cartItemMatch = path.match(/^\/api\/cart\/items\/([^/]+)$/);
    if (cartItemMatch && method === "PATCH") { const body = await readBody(req); const result = setCartQuantity(user, cartItemMatch[1], body.quantity); await persistUserState(user); return json(res, 200, result); }
    if (path === "/api/orders" && method === "GET") return json(res, 200, { orders: listOrders(user) });
    if (path === "/api/orders/preview" && method === "POST") { const body = await readBody(req); const result = previewOrder(user, body); await persistUserState(user); return json(res, 200, result); }
    if (path === "/api/orders" && method === "POST") { const body = await readBody(req); const result = placeOrder(user, body.confirmation_id); await persistUserState(user); return json(res, 201, result); }
    if (path === "/api/chat/stream" && method === "POST") {
      const body = await readBody(req);
      const result = runGenie(user, String(body.message || ""), Array.isArray(body.conversation) ? body.conversation : []);
      await persistUserState(user);
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
      for (const row of result.trace || []) if (row.type === "tool_start") sse(res, "tool", row);
      sse(res, "result", result);
      return res.end();
    }
    if (path === "/api/chat" && method === "POST") { const body = await readBody(req); const result = runGenie(user, String(body.message || ""), Array.isArray(body.conversation) ? body.conversation : []); await persistUserState(user); return json(res, 200, result); }
    const trackMatch = path.match(/^\/api\/orders\/([^/]+)$/);
    if (trackMatch && method === "GET") return json(res, 200, trackOrder(user, trackMatch[1]));
    const cancelMatch = path.match(/^\/api\/orders\/([^/]+)\/cancel$/);
    if (cancelMatch && method === "POST") { const result = cancelOrder(user, cancelMatch[1]); await persistUserState(user); return json(res, 200, result); }
    return json(res, 404, { error: "Not found." });
  } catch (error) { return json(res, 400, { error: error.message }); }
}

const server = http.createServer((req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  route(req, res).catch((error) => json(res, 500, { error: error.message }));
});

if (process.argv[1] === new URL(import.meta.url).pathname) {
  server.listen(PORT, () => console.log(`Twiggy Genie listening on http://localhost:${PORT}`));
}

export { server };
export { route };
export default server;
