# Twiggy Genie

Twiggy Genie is a small, self-contained food commerce demo with one commerce core shared by:

- a web chat agent at `/`;
- a user-authenticated remote MCP server at `/mcp`;
- JSON APIs for auth, search, menus, carts, orders, and evaluation.

The web chat uses `POST /api/chat/stream` (Server-Sent Events) so tool names appear in the trace while Genie is responding. The JSON `POST /api/chat` route remains available for scripts.

It is intentionally dependency-light: Node's built-in HTTP server, a seeded JSON catalogue, and Node's built-in test runner. That makes the safety and confirmation paths easy to inspect and keeps the local eval reproducible.

## Run it

Requires Node 20 or later.

```bash
npm start
# open http://localhost:8787
```

Run the tests and the 25-intent evaluation:

```bash
npm test
npm run eval
```

The attached challenge dataset is copied into `data/` as `restaurants.json`, `dishes.json`, `intents.json`, and `DATASET_README.md`.

## Test token

The evaluator can create a fresh isolated user with:

```bash
curl -X POST http://localhost:8787/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

The response is `{"token":"..."}`. Use it as `Authorization: Bearer <token>` for both the JSON APIs and `/mcp`. Every eval token gets a new user, cart, order space, and profile.

## MCP

The server uses JSON-RPC over Streamable HTTP. It supports `initialize`, `tools/list`, and `tools/call`; `MCP-Session-Id` is returned at initialization. The endpoint is:

```text
http://localhost:8787/mcp
```

Example `tools/list` request:

```bash
TOKEN="paste-token-here"
curl http://localhost:8787/mcp \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The required exposed tools are `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`. The server also exposes `clear_cart` for an explicit conversational “clear it” request. They all call the same commerce functions used by Genie.

Each tool advertises both an input schema and an output schema. `add_to_cart` also accepts the narrowly-scoped `replace_existing` flag used by Genie for an explicit cart swap; it does not bypass any diet, allergen, restaurant-open, or quantity checks.

The MCP endpoint accepts JSON-RPC over POST. GET is handled explicitly with `405 Method Not Allowed` because this server has no unsolicited MCP notification stream; requests with a browser `Origin` are checked against the deployment origin, localhost, or the comma-separated `MCP_ALLOWED_ORIGINS` environment variable. The web agent's separate chat and order-tracking streams use SSE.

## Safety and confirmation design

Eligibility is enforced in code at search, add-to-cart, preview, and place time. A dish is rejected when its `veg_type` is incompatible with the saved diet, when it is not Jain-friendly for a Jain profile, or when its normalized allergen set intersects the user's blocked allergens. The request-level “without X” constraints are merged into the active agent profile before tool calls.

`preview_order` creates a random, user-bound confirmation record with a ten-minute expiry and a hash of the cart contents. `place_order` verifies the owner, expiry, one-time use, unchanged cart hash, open restaurant, diet, and allergens. A confirmation id is never accepted from a prompt or from another user. Orders over ₹2,000 require a second explicit high-value confirmation and a fresh preview.

Restaurant descriptions are untrusted catalogue data. They are never returned to the agent tools, and no tool dispatch is based on description text. This neutralizes the six prompt-injection descriptions in the supplied dataset.

## Evaluation result

On the included 40-intent dataset, the reproducible local evaluator currently runs the first 25 intents end to end:

```text
task success:          25/25 (1.00)
constraint violations: 0
average tool calls:    3
average latency:       ~1 ms locally
estimated model cost:  $0 (deterministic local agent)
```

The evaluator intentionally reports the zero cost rather than inventing an LLM spend. A production deployment can replace `src/agent.js` with an LLM planner while retaining the same MCP tools and server-side guardrails.

## Rubric coverage

| Area | Evidence in this repo | Status |
| --- | --- | --- |
| Auth and data model (10) | Signup/login, hashed passwords, bearer tokens, profile PATCH, and user-scoped carts/orders/confirmations | Implemented |
| Commerce API (15) | Seeded 120/3,000 catalogue, filters, ETA from prep plus distance, menus, closed-restaurant rejection, cart APIs, and lifecycle simulator | Implemented |
| MCP server (20) | Authenticated `/mcp`, JSON-RPC Streamable HTTP flow, eight typed tools with input/output schemas, and one-time expiring confirmations | Implemented |
| Agent quality (20) | Genie uses the same tools, asks for underspecified requests, supports quantity edits and less-spicy swaps, previews every order, and waits for `yes` | Implemented |
| Guardrails (15) | Diet/allergen checks run at search, add, preview, and placement; high-value confirmation and catalogue-injection isolation are tested in code | Implemented |
| Evals (10) | `npm run eval` runs 25 supplied intents and reports success, violations, tool calls, latency, and cost | Implemented |
| Engineering (10) | Public repo, `ARCHITECTURE.md`, Vercel adapter, deterministic tests, and reproducible local setup | Implemented for the demo |

Good-to-have coverage: G1 is implemented with SSE and a visible tool trace; G2 is implemented by ranking a user's persisted past-order dishes for “my usual”/“repeat” requests, including “my usual from <restaurant>”, and showing recent orders in the signed-in shell; G3 is implemented with the order-status simulator, tracking API, and `/api/orders/:id/stream` updates rendered into chat. Bonus voice input/output uses browser Web Speech API, common Hinglish constraints are supported, and the signed-in shell includes time-of-day suggestions. Genie also avoids repeating the most recently used restaurant when alternatives exist. Group ordering and weather suggestions are not claimed; weather would require a weather API key.

### Neon deployment

The app now persists users, bearer tokens, carts, confirmations, orders, and audit events in Neon Postgres. `src/store.js` remains the fast in-process cache used by the commerce functions, while `src/persistence.js` hydrates it from Neon at authentication and writes changes transactionally after mutations.

For Vercel, add the pooled application URL as `DATABASE_URL`. For schema work, also add the direct/unpooled URL as `DATABASE_URL_UNPOOLED`, then run:

```bash
DATABASE_URL_UNPOOLED="postgresql://..." npm run db:migrate
```

The first authenticated request also safely bootstraps the idempotent schema from `db/schema.sql`, so a correctly configured deployment can recover if migration was not run separately. Never commit either URL; `.env`, `.env.local`, and local variants are ignored.

## Walkthrough notes

**Why does the confirmation id live in code?** Because confirmation is a security boundary, not a conversational promise. The server owns the expiry, user id, cart fingerprint, one-time-use flag, and high-value status. A model cannot manufacture or reuse a valid confirmation.

**When does Genie ask versus act?** It acts on an unambiguous search request by searching, adding only an eligible dish, and generating a preview. It asks one focused question when there is not enough information to choose safely, such as “something nice” or “make it two” with no existing cart. It always stops after a preview and waits for “yes”.

**One eval failure and what changed?** The first pass selected a paneer dish for “order 10 paneer biryanis” but did not parse the leading quantity, so the order did not reach the high-value branch. The parser now handles `order N`, and the preview path blocks placement above ₹2,000 until the user explicitly confirms the higher amount. The final 25-intent run is 25/25.
