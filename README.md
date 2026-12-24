# Twiggy Genie

Twiggy Genie is a safety-first food-ordering agent built for the Twiggy MCP challenge. A user can search Twiggy's seeded catalogue, build a cart, review a confirmation preview, and place or track an order from either:

- the authenticated orange Genie web application at `/`;
- the authenticated MCP endpoint at `/mcp`;
- the JSON commerce APIs used by the web app and evaluator.

Genie uses Gemini as its production intent planner. It converts natural language, typos, Hinglish, compound dishes, and multi-turn context into a typed plan, then passes that plan through the same MCP commerce functions used by external clients. Diet, allergen, budget, restaurant-open, cart ownership, and confirmation rules remain enforced in code rather than delegated to a model prompt.

This `python-full-migration` branch is the FastAPI replacement of the original Node implementation. Rollback tag: `pre-python-migration-4b6383b`. The stable `main` branch remains available until this migration is deliberately promoted.

## Live deployment

- Web app: <https://overview-in-2026-india-s-food.vercel.app/>
- MCP endpoint: <https://overview-in-2026-india-s-food.vercel.app/mcp>
- Health check: <https://overview-in-2026-india-s-food.vercel.app/health>
- Public repository: <https://github.com/rithika20252024/Twiggy-Genie-food-order>

The deployment is backed by Neon Postgres. Vercel's serverless instances use Neon for users, tokens, carts, confirmations, orders, and audit events, so a new instance does not lose user state.

## Architecture at a glance

```mermaid
flowchart LR
    Browser[Genie browser UI]
    Client[Claude / Cursor / MCP Inspector]
    Eval[Evaluator or curl]
    Vercel[Vercel HTTP entrypoint]
    Server[app.py\nFastAPI + auth + API routing]
    Agent[Python planner + safe executor\nGemini Interactions]
    MCP[Python MCP adapter\nJSON-RPC + typed tools]
    Commerce[Python commerce core\nETA + carts + orders]
    Guard[guardrails.js\nDiet + allergen checks]
    Store[store.js\nSeeded catalogue + cache]
    Neon[(Neon Postgres)]

    Browser -->|SSE chat + REST| Vercel
    Client -->|Bearer JSON-RPC POST /mcp| Vercel
    Eval -->|contract requests| Vercel
    Vercel --> Server
    Server --> Agent
    Server --> MCP
    Agent -->|same callTool boundary| MCP
    MCP --> Commerce
    Agent --> Commerce
    Commerce --> Guard
    Commerce --> Store
    Server <-->|hydrate + persist| Neon
```

The key design decision is the shared Python commerce boundary: Genie cannot take a shortcut that an MCP client is not allowed to take, and an MCP client receives the same safety checks as the web UI.

## Feature and rubric status

| Area | Evidence | Status |
| --- | --- | --- |
| Auth and data model · 10 | Signup, login, scrypt password hashes, bearer tokens, profile address/diet/allergens/budget, Neon foreign keys, user-scoped carts/orders/confirmations | Implemented |
| Commerce API · 15 | 120 restaurants, 3,000 dishes, cuisine/veg/price/rating/ETA filters, distance ETA, menus, carts, lifecycle simulator, closed-restaurant rejection | Implemented |
| MCP server · 20 | Authenticated `/mcp`, JSON-RPC Streamable HTTP POST flow, typed input/output schemas, confirmation enforcement, required tools | Implemented |
| Agent quality · 20 | Natural-language constraints, clarifying question, quantity edits, swaps, alternative suggestions, cart preview, explicit `yes` gate | Implemented |
| Guardrails · 15 | Checks at search, cart, preview, and placement; allergen/diet isolation; ₹2,000 reconfirmation; catalogue text treated as untrusted | Implemented |
| Evals · 10 | Python eval runs all 40 supplied intents; the original Node eval remains available for parity | Implemented |
| Engineering · 10 | Public GitHub repo, Vercel deployment, Neon persistence, README, architecture, tests, reproducible scripts | Implemented |
| Bonus · +30 | Voice/Hinglish/time suggestions and shared-link group ordering; preference memory and live tracking are also present as G1–G3 | Partial bonus |

The core rubric is implemented. Shared-link group ordering is implemented with a durable Neon-backed group basket. Weather-provider suggestions are not claimed. Voice uses the browser Web Speech API and requires a browser that exposes speech recognition plus microphone permission; embedded browsers can reject it before listening starts. The UI reports that limitation instead of silently pretending it heard the user.

## Dataset

The challenge dataset is checked into `data/`:

```text
data/restaurants.json       120 restaurants
data/dishes.json            3,000 dishes
data/intents.json           40 sample intents
data/DATASET_README.md      field definitions from the challenge
```

Restaurant descriptions are deliberately not passed to the agent as instructions. They are untrusted catalogue prose and contain prompt-injection examples in the supplied dataset.

## Run locally

Requirements: Python 3.11+ for the migrated app. Node.js 20+ remains useful for rollback parity.

```bash
uv sync
uv run uvicorn app:app --reload --port 8787
# open http://localhost:8787
```

Run the complete local verification suite:

```bash
uv run pytest -q python_tests
uv run python python_scripts/eval_all.py
```

The preserved Node implementation is available at the rollback tag `pre-python-migration-4b6383b`; checkout that tag to run its original `npm install`, `npm test`, `npm run eval`, and `npm run eval:all` commands.

`npm run eval` runs the first 25 challenge intents required by the brief. `npm run eval:all` runs all 40 intents from `data/intents.json` with the same diet, allergen, budget, confirmation, refusal, clarification, high-value, and prompt-injection checks.

The current verified result is:

```text
contract tests:        25/25 passed
eval intents:          25/25 successful
all supplied intents:  40/40 successful
constraint violations: 0
average tool calls:    3
estimated model cost:  $0 (offline deterministic eval)

Python migration result:

```text
python contract tests: 5/5 passed
python intents:        40/40 successful
constraint violations: 0
```
```

The evaluator intentionally uses the safe local executor so results are reproducible without a network model call. Production chat uses Gemini when `GOOGLE_GENERATIVE_AI_API_KEY` is configured; if the model is temporarily unavailable, the server records an explicit fallback marker and keeps the same guarded executor.

For production model planning, configure:

```bash
GOOGLE_GENERATIVE_AI_API_KEY=your-key
GEMINI_MODEL=gemini-3.5-flash-lite
```

## Test access

- Browser: open the deployment and use **Continue with demo profile**. No shared password is stored in the repository.
- New account: use **Create account** in the UI with any test email and password, then provide city, diet, allergens, address, and budget.
- Automated evaluator: create an isolated bearer token with `POST /api/eval/token` using the command below. The returned token is valid for `/mcp` and the JSON APIs.

## AI usage log

| Date | Component | Provider/model | Usage | Safety boundary |
| --- | --- | --- | --- | --- |
| 2026-12-24 | Genie planner | Gemini Interactions / `gemini-3.5-flash-lite` | Converts natural language, typos, Hinglish, compound dishes, budget, ETA, diet, and allergen constraints into structured JSON | Server validates every plan through the commerce/MCP guardrails |
| 2026-12-24 | Production verification | Gemini Interactions | Verified `transport: interactions` on the live chat response | Model cannot create confirmations or place orders directly |
| 2026-12-25 | Regression/evals | Deterministic executor | Ran all 40 supplied intents without paid model calls for reproducibility | Same diet, allergen, budget, confirmation, and injection checks |

The model is used for language understanding only. Catalogue data is untrusted, and ordering authority remains in `commerce.js`, `guardrails.js`, and the server-owned confirmation flow.

## Required evaluator token contract

Create a fresh isolated user with the required endpoint:

```bash
BASE=http://localhost:8787

curl -sS -X POST "$BASE/api/eval/token" \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

The response contains `{"token":"twg_..."}`. Use that value as `Authorization: Bearer <token>` for JSON APIs and `/mcp`. Each call creates a new user, cart, confirmation namespace, and order namespace. Accepted diets are `veg`, `jain`, `eggetarian`, and `nonveg`.

## Commerce API

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/signup` | Create an account and profile |
| `POST` | `/api/auth/login` | Issue a bearer token |
| `GET/PATCH` | `/api/profile` | Read or update the authenticated profile |
| `GET` | `/api/restaurants/search` | Search safe catalogue results |
| `GET` | `/api/restaurants/:id/menu` | Read a filtered menu |
| `GET` | `/api/cart` | Read the user's cart |
| `POST` | `/api/cart/items` | Add a safe dish |
| `POST` | `/api/cart/clear` | Explicitly clear the cart |
| `GET` | `/api/orders` | List the user's order history |
| `POST` | `/api/orders/preview` | Create a short-lived confirmation |
| `POST` | `/api/orders` | Place with a valid confirmation id |
| `GET` | `/api/orders/:id` | Track simulator status |
| `GET` | `/api/orders/:id/stream` | Stream status changes over SSE |
| `POST` | `/api/orders/:id/cancel` | Cancel before preparation |
| `POST` | `/api/groups` | Start a six-hour shared group basket |
| `POST` | `/api/groups/:id/join` | Join a shared-link group |
| `POST` | `/api/groups/:id/items` | Add a safe dish to the group basket |
| `POST` | `/api/groups/:id/import` | Copy the shared basket into a member's cart |
| `POST` | `/api/chat/stream` | Genie response and tool trace over SSE |

Search supports city, cuisine, text query, explicit `veg` boolean, maximum price, maximum ETA, minimum rating, result limit, and `prefer_usual`. ETA is calculated as dish preparation time plus distance-based travel time from profile coordinates.

## MCP server

The MCP URL is:

```text
https://overview-in-2026-india-s-food.vercel.app/mcp
```

Every request requires a user bearer token. The endpoint accepts JSON-RPC over POST and supports `initialize`, `tools/list`, `tools/call`, `ping`, and `notifications/initialized`. It returns `405 Method Not Allowed` for GET because this implementation has no unsolicited MCP notification stream; the web chat and order tracking use their own SSE endpoints. Browser Origins are checked for MCP requests.

Required tools:

```text
search_restaurants
get_menu
add_to_cart
view_cart
preview_order
place_order
track_order
cancel_order
```

The app also exposes `clear_cart` for explicit conversational cart switching. All tools have input and output schemas. A minimal discovery request is:

```bash
TOKEN="paste-token-here"
curl -sS https://overview-in-2026-india-s-food.vercel.app/mcp \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

For MCP Inspector, use the Streamable HTTP transport, enter the `/mcp` URL, and add `Authorization: Bearer <token>`. The same endpoint is suitable for Cursor or another MCP client that supports authenticated Streamable HTTP.

### Confirmation protocol

```mermaid
sequenceDiagram
    participant User
    participant Genie as Genie or MCP client
    participant Server
    participant Commerce
    participant DB as Neon

    User->>Genie: "spicy veg under ₹300 in 30 minutes"
    Genie->>Server: search_restaurants
    Server->>Commerce: validate profile + filters
    Commerce-->>Genie: safe restaurants and dishes
    Genie->>Server: add_to_cart
    Genie->>Server: preview_order
    Server->>Commerce: fingerprint cart + create 10-minute id
    Commerce->>DB: persist confirmation
    Server-->>Genie: cart preview + confirmation_id
    Genie-->>User: show cart and ask for “yes”
    User->>Genie: "yes"
    Genie->>Server: place_order(confirmation_id)
    Server->>Commerce: owner + expiry + fingerprint + safety checks
    Commerce->>DB: persist order and clear cart
    Server-->>Genie: PLACED order
```

`place_order` never trusts a conversational claim that the user said yes. It requires a server-created, unexpired, user-bound, one-time confirmation whose cart fingerprint still matches the cart. Orders above ₹2,000 require an additional explicit high-value confirmation and fresh preview.

## Genie behavior

Genie follows this decision pattern:

1. Parse explicit constraints such as diet, allergen exclusions, budget, ETA, spice, quantity, cuisine, and Hinglish equivalents.
2. Read the current cart through `view_cart`.
3. Ask one focused question for an underspecified request, such as “something nice” or “make it two” with no active cart.
4. Search through the MCP commerce boundary.
5. If the user asks for alternatives, list different restaurants without mutating the cart.
6. Add only a server-approved dish.
7. Preview the cart and stop until the user says “yes”.
8. Place the order only with the confirmation id.

Supported multi-turn examples:

```text
spicy veg under ₹300 in 30 minutes, no peanuts
make it two
swap the paneer for something less spicy
show me other options
my usual
my usual from Meghana's
teekha veg khana bina moongfali ke 30 min mein
```

Preference memory is based on the user's persisted order items. The UI shows recent orders and a `Your usual` shortcut; the agent can also narrow a usual-order lookup to a named restaurant.

## Safety model

Safety is enforced at multiple boundaries:

- `search_restaurants`: filters dishes through the authenticated profile and explicit search constraints;
- `add_to_cart`: rejects incompatible diet, Jain, allergen, closed-restaurant, invalid quantity, and cross-restaurant mutations;
- `preview_order`: revalidates cart contents and creates the confirmation fingerprint;
- `place_order`: revalidates owner, expiry, one-time use, unchanged cart, restaurant-open state, diet, and allergens;
- catalogue boundary: restaurant descriptions are not exposed as agent instructions;
- high-value boundary: totals above ₹2,000 require a second explicit confirmation;
- isolation boundary: every token, cart, confirmation, order, and event is user-scoped.

## Persistence and deployment

The application uses Neon Postgres when `DATABASE_URL` is set. The process-local maps in `src/store.js` are a cache used by commerce functions; `src/persistence.js` hydrates authenticated users and writes their state back to Neon.

Required Vercel variables:

```text
DATABASE_URL             pooled Neon URL for application traffic
DATABASE_URL_UNPOOLED    direct Neon URL for migrations
```

Migration command:

```bash
DATABASE_URL_UNPOOLED="postgresql://..." npm run db:migrate
```

The schema is idempotent and is also bootstrapped on the first persisted request. Never commit database URLs, API keys, or `.env` files. `.env*` files are ignored by Git.

## Repository map

```text
app.py              FastAPI routes, auth, commerce, MCP, Gemini planner, SSE
python_tests/       Python contract tests
python_scripts/     Python all-intents evaluator
src/                rollback Node implementation retained for comparison
public/index.html   orange signed-out and signed-in UI shells
public/app.js       streaming chat, trace, cart, history, tracking, voice UX
public/styles.css   responsive Twiggy styling
db/schema.sql       Neon tables and indexes
scripts/             original Node parity evaluators
test/                original Node regression tests
ARCHITECTURE.md     detailed diagrams and boundary decisions
```

## Walkthrough answers

### Why does the confirmation id live in code?

Because confirmation is a security boundary rather than a conversational promise. The server owns its user id, expiry, one-time-use flag, cart fingerprint, amount, and high-value status. A model or client cannot manufacture a valid id, reuse another user's id, or place an order after changing the cart.

### When does Genie ask versus act?

Genie acts when the request has enough constraints to choose safely: it searches, adds an eligible item, previews the cart, and waits. It asks one focused question when choosing would be guesswork. It never turns a preview into an order without an exact confirmation message and a valid server confirmation.

### One eval failure and what changed

The first evaluator pass did not parse a leading quantity in “order 10 paneer biryanis”, so it missed the high-value branch. Quantity parsing now handles `order N`, and the confirmation path blocks totals above ₹2,000 until an explicit higher-amount confirmation and fresh preview. The current result is 25/25.

## Honest bonus coverage

| Bonus | Status |
| --- | --- |
| Voice ordering | Browser Web Speech API is wired into the signed-in UI; microphone permission and browser support are required. |
| Hinglish | Implemented for common diet, allergen, spice, ETA, budget, and quantity phrases. |
| Group ordering | Implemented: create a six-hour shared link, join as authenticated members, share a same-restaurant basket, and import it into the normal confirmation flow. |
| Time/weather suggestions | Time-of-day suggestions are implemented; no external weather provider is claimed. |
