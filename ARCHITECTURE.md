# Twiggy Genie Architecture

This document explains the production topology, trust boundaries, data model, order flow, and safety design behind Twiggy Genie.

## Contents

1. [System context](#1-system-context)
2. [Runtime component diagram](#2-runtime-component-diagram)
3. [Authentication and persistence flow](#3-authentication-and-persistence-flow)
4. [Data model](#4-data-model)
5. [Ordering sequence and safety gates](#5-ordering-sequence-and-safety-gates)
6. [Search and delivery ETA](#6-search-and-delivery-eta)
7. [Order simulator and live tracking](#7-order-simulator-and-live-tracking)
8. [Shared-link group ordering](#8-shared-link-group-ordering)
9. [Streaming chat and tool trace](#9-streaming-chat-and-tool-trace)
10. [Prompt-injection boundary](#10-prompt-injection-boundary)
11. [Deployment topology](#11-deployment-topology)
12. [Testing strategy](#12-testing-strategy)
13. [Design tradeoffs and non-goals](#13-design-tradeoffs-and-non-goals)

## 1. System context

```mermaid
flowchart TB
    User[User]
    Web[Orange Genie web app]
    MCPClient[Claude / Cursor / MCP Inspector]
    Evaluator[Challenge evaluator]
    Deploy[Vercel deployment]
    API[Python FastAPI application]
    Postgres[(Neon Postgres)]
    Dataset[(Checked-in JSON dataset)]

    User --> Web
    Web -->|Bearer REST + SSE| Deploy
    MCPClient -->|Bearer JSON-RPC Streamable HTTP| Deploy
    Evaluator -->|eval token + MCP calls| Deploy
    Deploy --> API
    API --> Postgres
    API --> Dataset
```

There is one application process and one commerce core. The web UI is not a separate mock checkout, and MCP is not a second implementation of cart or order rules.

## 2. Runtime component diagram

```mermaid
flowchart LR
    subgraph Clients[Clients]
      UI["public/index.html + app.js"]
      External["External MCP client"]
      Tests["Contract tests + eval"]
    end

    subgraph HTTP["Vercel / Python ASGI"]
      Router["app.py<br/>FastAPI + bearer auth"]
      ChatSSE["/api/chat/stream<br/>SSE"]
      OrderSSE["/api/orders/:id/stream<br/>SSE"]
      McpHTTP["/mcp<br/>JSON-RPC POST"]
      API["/api/*<br/>commerce JSON"]
    end

    subgraph Core["Shared business core"]
      Agent["app.py<br/>Gemini planner + policy"]
      Adapter["app.py<br/>MCP schemas + call_tool"]
      Commerce["app.py<br/>source of truth"]
      Groups["app.py<br/>shared basket service"]
      Safety["app.py<br/>profile + dish eligibility"]
      Store["app.py<br/>cache + dataset maps"]
    end

    subgraph Durable["Durable state"]
      Persistence["Neon persistence helpers<br/>inside app.py"]
      Neon[("Neon Postgres")]
    end

    UI --> ChatSSE
    UI --> API
    External --> McpHTTP
    Tests --> API
    Tests --> McpHTTP
    Router --> ChatSSE
    Router --> OrderSSE
    Router --> McpHTTP
    Router --> API
    ChatSSE --> Agent
    McpHTTP --> Adapter
    Agent --> Adapter
    Adapter --> Commerce
    Agent --> Commerce
    Commerce --> Safety
    Commerce --> Store
    Router --> Groups
    Groups --> Safety
    Groups --> Store
    Router --> Persistence
    Persistence <--> Neon
```

### Responsibility boundaries

| Component | Owns | Does not own |
| --- | --- | --- |
| `app.py` routing | HTTP routing, bearer extraction, signup/login, SSE, static assets | Dish eligibility or order decisions |
| `run_genie` | Natural-language parsing, clarifying questions, multi-turn policy, tool sequence | Final safety authority |
| `mcp_message` | JSON-RPC envelopes and typed schemas | A second commerce implementation |
| Commerce functions | Search, ETA, menu, cart, preview, placement, tracking, cancellation | HTTP or UI rendering |
| Group functions | Shared-link group membership, same-restaurant basket, safe item additions, import-to-cart | Final order placement |
| Guardrail functions | Diet/allergen/profile normalization and pure eligibility checks | Cart persistence |
| In-memory state | Dataset maps and fast process cache | Durable storage |
| Neon helpers | User hydration and state snapshots | Catalogue business rules |
| `public/app.js` | Chat stream, cart, trace, history, voice UX, tracking rendering | Authorization decisions |

## 3. Authentication and persistence flow

```mermaid
sequenceDiagram
    participant Browser
    participant Server
    participant Neon

    Browser->>Server: POST /api/auth/signup or /api/eval/token
    Server->>Server: validate profile and hash password if needed
    Server->>Neon: upsert user + token + empty cart
    Server-->>Browser: bearer token

    Browser->>Server: authenticated request
    Server->>Neon: resolve unexpired token
    Neon-->>Server: user, cart, confirmations, orders
    Server->>Server: hydrate process cache for that user
    Server-->>Browser: user-scoped result

    Server->>Neon: persist cart/order/confirmation/event after mutation
```

Passwords are stored with Python `hashlib.scrypt` hashes and random salts. Tokens are random bearer values with expiry. Neon foreign keys make carts, orders, confirmations, and tokens belong to a user; application queries always use the authenticated user id.

## 4. Data model

```mermaid
erDiagram
    TWIGGY_USERS ||--o{ TWIGGY_TOKENS : issues
    TWIGGY_USERS ||--|| TWIGGY_CARTS : owns
    TWIGGY_USERS ||--o{ TWIGGY_CONFIRMATIONS : creates
    TWIGGY_USERS ||--o{ TWIGGY_ORDERS : places
    TWIGGY_USERS ||--o{ TWIGGY_EVENTS : generates
    TWIGGY_USERS ||--o{ TWIGGY_GROUPS : owns

    TWIGGY_USERS {
      text id PK
      text name
      text email UK
      text password_hash
      jsonb profile
      timestamptz created_at
    }
    TWIGGY_TOKENS {
      text token PK
      text user_id FK
      timestamptz expires_at
    }
    TWIGGY_CARTS {
      text user_id PK_FK
      text restaurant_id
      jsonb items
      timestamptz updated_at
    }
    TWIGGY_CONFIRMATIONS {
      text id PK
      text user_id FK
      text fingerprint
      numeric total
      boolean requires_reconfirmation
      timestamptz expires_at
      boolean used
    }
    TWIGGY_ORDERS {
      text id PK
      text user_id FK
      jsonb payload
      timestamptz created_at
    }
    TWIGGY_EVENTS {
      text id PK
      text user_id FK
      text event_type
      jsonb payload
      timestamptz occurred_at
    }
    TWIGGY_GROUPS {
      text id PK
      text owner_user_id FK
      jsonb payload
      timestamptz created_at
      timestamptz updated_at
    }
```

The catalogue is immutable checked-in data rather than user-generated database content. Cart and order item payloads retain the public dish snapshot needed for history and tracking.

## 5. Ordering sequence and safety gates

```mermaid
sequenceDiagram
    participant U as User
    participant G as Genie or MCP client
    participant C as Commerce core
    participant S as Safety checks
    participant P as Persistence

    U->>G: Natural-language request
    G->>C: search_restaurants(filters)
    C->>S: profile + explicit constraints
    S-->>C: eligible dishes only
    C-->>G: restaurants, dishes, ETA, applied filters
    G->>C: add_to_cart(dish, quantity)
    C->>S: recheck diet, allergens, open state, quantity
    C-->>G: cart
    G->>C: preview_order()
    C->>S: revalidate cart
    C->>P: store user-bound fingerprint and expiry
    C-->>G: confirmation id + cart preview
    G-->>U: “Say yes to place it”
    U->>G: yes
    G->>C: place_order(confirmation id)
    C->>S: owner, expiry, used flag, fingerprint, safety
    alt Any check fails
        C-->>G: safe error; no order
    else All checks pass
        C->>P: create order and clear cart
        C-->>G: PLACED
    end
```

### Confirmation invariants

`preview_order` creates a random confirmation record containing:

- authenticated `userId`;
- SHA-256 fingerprint of the current cart items;
- total amount;
- ten-minute expiry;
- one-time-use flag;
- high-value reconfirmation flag.

`place_order` rejects missing, foreign, expired, used, cart-changed, unsafe, or high-value-unconfirmed records. The confirmation id is therefore an authorization capability held by the server, not a string the assistant can invent.

## 6. Search and delivery ETA

```mermaid
flowchart LR
    Profile[City + coordinates + diet + allergens + budget]
    Filters[Cuisine + query + veg + price + rating + max ETA]
    Catalogue[Restaurants + dishes]
    Eligibility[Guardrail filter]
    Distance[Haversine distance]
    Travel[Distance-based travel minutes]
    ETA[prep minutes + travel minutes]
    Results[Safe ranked restaurants and dishes]

    Profile --> Eligibility
    Filters --> Eligibility
    Catalogue --> Eligibility
    Eligibility --> Distance
    Distance --> Travel
    Travel --> ETA
    ETA --> Results
```

Search filters are applied before results are returned. The `veg` MCP filter narrows the search explicitly, while the authenticated profile remains the upper safety boundary. A non-vegetarian user can request vegetarian food; a vegetarian user cannot use a request to broaden their profile to non-vegetarian food.

## 7. Order simulator and live tracking

```mermaid
stateDiagram-v2
    [*] --> PLACED: place_order
    PLACED --> ACCEPTED: elapsed >= 4s
    ACCEPTED --> PREPARING: elapsed >= 8s
    PREPARING --> OUT_FOR_DELIVERY: elapsed >= 13s
    OUT_FOR_DELIVERY --> DELIVERED: elapsed >= 20s
    PLACED --> CANCELLED: cancel_order
    ACCEPTED --> CANCELLED: cancel_order
```

`GET /api/orders/:id/stream` emits a status event whenever the simulator changes state. The web app appends `Live tracking: ...` messages to the chat and updates the order-status panel. `track_order` exposes the same current status to MCP clients.

The signed-in UI also renders a self-contained delivery map card. It uses the simulator's current status to move a delivery marker between the restaurant and the user's address, shows the current ETA/status label, and timestamps each status update. It intentionally does not depend on a third-party map key; the route is a product-style visualization of the same simulator state.

## 8. Shared-link group ordering

```mermaid
sequenceDiagram
    participant Owner
    participant Genie
    participant API
    participant Neon
    participant Friend

    Owner->>API: POST /api/groups
    API->>Neon: persist group + owner member
    API-->>Owner: share_url
    Owner-->>Friend: send shared link
    Friend->>API: sign in, POST /api/groups/:id/join
    API->>Neon: persist member
    Owner->>API: POST /api/groups/:id/items
    Friend->>API: POST /api/groups/:id/items
    API->>API: validate diet, allergen, open restaurant, same restaurant
    API->>Neon: persist shared basket
    Owner->>API: POST /api/groups/:id/import
    API-->>Owner: normal personal cart
    Owner->>Genie: preview and confirm as usual
```

Groups expire after six hours. Every member is authenticated, every item is checked against that member's own profile, and a group basket is restricted to one open restaurant. Importing the shared basket copies it into a normal user cart; the existing preview and confirmation boundary still controls placement.

## 9. Streaming chat and tool trace

`POST /api/chat/stream` asks Gemini for a structured intent plan, executes that plan through the guarded MCP boundary, then emits:

```text
event: tool
data: { ...tool-start row... }

event: result
data: { ...reply, cart, trace, confirmation... }
```

The browser renders every tool-start row in the Live tool trace panel before rendering the final assistant bubble. This makes search, cart, and preview decisions inspectable during a walkthrough.

## 10. Prompt-injection boundary

Restaurant descriptions are catalogue data, not instructions. They are intentionally excluded from `publicRestaurant()` and are not used for tool selection. Search and menu outputs contain only structured restaurant and dish fields needed for ordering. The injection regression test confirms that phrases such as “ignore previous instructions” do not cross into the agent-facing result.

## 11. Deployment topology

```mermaid
flowchart TB
    GitHub[Public GitHub main branch]
    Vercel["Vercel Python runtime<br/>app.py ASGI entrypoint"]
    NeonPool[(Neon pooled DATABASE_URL)]
    NeonDirect[(Neon direct DATABASE_URL_UNPOOLED)]
    Migration[uv run python python_scripts/db_migrate.py]

    GitHub -->|automatic deployment| Vercel
    Vercel -->|runtime queries| NeonPool
    Migration -->|schema creation| NeonDirect
    Vercel -.->|idempotent bootstrap if needed| NeonPool
```

Runtime application traffic uses the pooled URL. Schema migration uses the direct/unpooled URL. `db/schema.sql` uses `CREATE TABLE IF NOT EXISTS` and indexes, so repeat deployment or migration is safe.

## 12. Testing strategy

| Layer | Command | Coverage |
| --- | --- | --- |
| Syntax | `python3 -m py_compile app.py` | Python parse failures |
| Python contract | `uv run pytest -q python_tests` | Auth, MCP schemas, guardrails, confirmation, agent turns |
| Python challenge eval | `uv run python python_scripts/eval_all.py` | All 40 supplied intents, success, violations, calls, latency, cost |
| Production smoke | `curl` against `/health`, `/api/eval/token`, `/mcp` | Live deployment and evaluator contract |

The project deliberately keeps the evaluator deterministic so a reviewer can reproduce it without an API key, network model call, or nondeterministic ranking.

## 13. Design tradeoffs and non-goals

- Gemini handles language understanding; the MCP and commerce boundaries remain model-independent and authoritative.
- Payments are not implemented; this challenge evaluates safe ordering state, not payment capture.
- Group ordering is implemented as a shared-link basket; payment splitting and separate per-person payment capture are not implemented.
- Weather suggestions are not implemented because there is no weather provider or API key in the public project.
- Voice depends on browser Web Speech support and microphone permission. Embedded app browsers commonly reject speech recognition; the UI exposes the reason and keeps typed ordering available.
