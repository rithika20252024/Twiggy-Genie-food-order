# Architecture

```text
browser / Claude / Cursor / MCP Inspector
                 |
        Bearer-authenticated HTTP
       /api/*  /api/chat/stream  /mcp
                 |
      src/server.js (routing + auth)
          |                 |
      src/agent.js      src/mcp.js
          |                 |
          +------ src/commerce.js ------+
                 |                      |
          guardrails.js             store.js
                 |                      |
        seeded JSON catalogue     Neon Postgres + process cache
```

## Boundaries

`server.js` owns HTTP concerns: bearer token extraction, signup/login, the required `/api/eval/token` contract, JSON routing, and the static web shell.

`mcp.js` is the protocol adapter. It owns JSON-RPC envelopes and typed tool definitions, but delegates every tool call to `commerce.js`. This prevents the web agent and external MCP clients from getting different business rules.

`/api/chat/stream` wraps the same synchronous agent result in Server-Sent Events. Tool-start events are emitted before the final result event, which lets the web shell render a readable trace without creating a second business-logic path. `/api/orders/:id/stream` emits status changes from the simulator until `DELIVERED` or `CANCELLED`, and the web shell adds those events to the conversation.

`commerce.js` is the source of truth for search, delivery ETA, menus, carts, previews, placement, lifecycle simulation, tracking, cancellation, and past-order preference ranking. It revalidates safety-sensitive state at every mutation boundary.

`guardrails.js` contains pure diet/allergen functions and normalizes common aliases such as `groundnut → peanut`, `milk → dairy`, and `prawn → shellfish`.

`store.js` loads the 120 restaurants, 3,000 dishes, and 40 intents, then provides the fast process-local maps used by commerce. `persistence.js` uses the pooled `DATABASE_URL` for application traffic, hydrates a user's state after bearer-token authentication, and commits user-scoped tokens, carts, confirmations, orders, and events to Neon. `DATABASE_URL_UNPOOLED` is reserved for the migration script.

## Order lifecycle

`place_order` creates `PLACED`. The simulator advances the order based on elapsed time: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. The order is updated whenever it is tracked or listed. Cancellation is accepted only before preparation begins.

## Deliberate non-goals

The demo does not pretend to have a paid model or payment gateway. Neon provides durable application state, while the seeded catalogue remains a checked-in dataset. The challenge-critical properties—per-user isolation, MCP interoperability, typed tools, confirmation semantics, catalogue injection resistance, and repeatable evals—are implemented without depending on a model's compliance.
