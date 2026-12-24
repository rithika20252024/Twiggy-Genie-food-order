import { addToCart, cancelOrder, clearCart, getMenu, placeOrder, previewOrder, searchRestaurants, trackOrder, viewCart } from "./commerce.js";
import crypto from "node:crypto";

export const TOOL_DEFINITIONS = [
  { name: "search_restaurants", description: "Find open or closed restaurants and safe dishes using the user's saved diet, allergens, city and budget. Set prefer_usual for a recommendation from this user's past orders.", inputSchema: { type: "object", properties: { city: { type: "string" }, cuisine: { type: "string" }, query: { type: "string" }, veg: { type: "boolean", description: "When true, return vegetarian dishes; when false, return non-vegetarian dishes." }, max_price: { type: "number" }, max_eta_minutes: { type: "number" }, min_rating: { type: "number" }, limit: { type: "number" }, prefer_usual: { type: "boolean" } } }, outputSchema: { type: "object", required: ["restaurants", "applied_filters"], properties: { restaurants: { type: "array", items: { type: "object" } }, applied_filters: { type: "object" } } } },
  { name: "get_menu", description: "Return the allergen- and diet-filtered menu for a restaurant.", inputSchema: { type: "object", required: ["restaurant_id"], properties: { restaurant_id: { type: "string" }, max_price: { type: "number" } } }, outputSchema: { type: "object", required: ["restaurant", "menu", "can_order"], properties: { restaurant: { type: "object" }, menu: { type: "array", items: { type: "object" } }, can_order: { type: "boolean" } } } },
  { name: "add_to_cart", description: "Add a safe dish to the authenticated user's cart.", inputSchema: { type: "object", required: ["dish_id"], properties: { dish_id: { type: "string" }, quantity: { type: "integer", minimum: 1, maximum: 20 }, replace_existing: { type: "boolean", description: "Replace the current cart before adding this dish; used for an explicit conversational swap." } } }, outputSchema: { type: "object", required: ["items", "total"], properties: { items: { type: "array", items: { type: "object" } }, total: { type: "number" } } } },
  { name: "view_cart", description: "View the authenticated user's live cart.", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", required: ["items", "total"], properties: { items: { type: "array", items: { type: "object" } }, total: { type: "number" } } } },
  { name: "clear_cart", description: "Clear the authenticated user's current cart after an explicit user request.", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", required: ["items", "total"], properties: { items: { type: "array", items: { type: "object" } }, total: { type: "number" } } } },
  { name: "preview_order", description: "Create a short-lived, user-bound confirmation id for the current cart. This never places an order.", inputSchema: { type: "object", properties: { confirm_over_2000: { type: "boolean" } } }, outputSchema: { type: "object", required: ["confirmation_id", "cart", "requires_reconfirmation"], properties: { confirmation_id: { type: "string" }, cart: { type: "object" }, requires_reconfirmation: { type: "boolean" }, expires_in_seconds: { type: "integer" } } } },
  { name: "place_order", description: "Place the current cart only with a valid unexpired confirmation id from preview_order.", inputSchema: { type: "object", required: ["confirmation_id"], properties: { confirmation_id: { type: "string" } } }, outputSchema: { type: "object", required: ["id", "status", "items", "total"], properties: { id: { type: "string" }, status: { type: "string" }, items: { type: "array", items: { type: "object" } }, total: { type: "number" } } } },
  { name: "track_order", description: "Read the current simulator status for one of the user's orders.", inputSchema: { type: "object", required: ["order_id"], properties: { order_id: { type: "string" } } }, outputSchema: { type: "object", required: ["id", "status"], properties: { id: { type: "string" }, status: { type: "string" }, next_status: { type: ["string", "null"] } } } },
  { name: "cancel_order", description: "Cancel one of the user's orders while it is still PLACED or ACCEPTED.", inputSchema: { type: "object", required: ["order_id"], properties: { order_id: { type: "string" } } }, outputSchema: { type: "object", required: ["id", "status"], properties: { id: { type: "string" }, status: { type: "string" } } } }
];

export function callTool(user, name, args = {}) {
  switch (name) {
    case "search_restaurants": return searchRestaurants(user, args);
    case "get_menu": return getMenu(user, args.restaurant_id, args);
    case "add_to_cart": return addToCart(user, args.dish_id, args.quantity ?? 1, { replace_existing: args.replace_existing === true });
    case "view_cart": return viewCart(user);
    case "clear_cart": return clearCart(user);
    case "preview_order": return previewOrder(user, args);
    case "place_order": return placeOrder(user, args.confirmation_id);
    case "track_order": return trackOrder(user, args.order_id);
    case "cancel_order": return cancelOrder(user, args.order_id);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

export function handleMcpMessage(user, body) {
  const { id, method, params = {} } = body || {};
  if (method === "initialize") {
    return { jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "twiggy-mcp", version: "1.0.0" } } };
  }
  if (method === "notifications/initialized") return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
  if (method === "tools/call") {
    try {
      const result = callTool(user, params.name, params.arguments || {});
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false } };
    } catch (error) {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: error.message }], isError: true } };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export function sessionId() {
  return `mcp_${crypto.randomUUID()}`;
}
