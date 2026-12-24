import crypto from "node:crypto";
import { dishesByRestaurant, dishById, restaurantById, restaurants, state, getUserCart, newId, recordEvent } from "./store.js";
import { isDishAllowed, safeProfile } from "./guardrails.js";

const ORDER_STEPS = [
  ["PLACED", 0],
  ["ACCEPTED", 4],
  ["PREPARING", 8],
  ["OUT_FOR_DELIVERY", 13],
  ["DELIVERED", 20]
];

function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function deliveryEta(profile, restaurant, dish) {
  const user = safeProfile(profile);
  const distanceKm = haversineKm(Number(user.lat) || 0, Number(user.lng) || 0, restaurant.lat, restaurant.lng);
  const travelMinutes = Math.max(8, Math.ceil(distanceKm * 3));
  return { distanceKm: Number(distanceKm.toFixed(1)), travelMinutes, etaMinutes: dish.prep_minutes + travelMinutes };
}

function publicRestaurant(restaurant, profile, sampleDish) {
  const eta = sampleDish ? deliveryEta(profile, restaurant, sampleDish) : null;
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    rating: restaurant.rating,
    is_open: restaurant.is_open,
    open_hours: restaurant.open_hours,
    // Descriptions are deliberately not returned to the agent: catalogue prose is untrusted data.
    eta_minutes: eta?.etaMinutes ?? null,
    distance_km: eta?.distanceKm ?? null
  };
}

function publicDish(dish, restaurant, profile) {
  const eta = deliveryEta(profile, restaurant, dish);
  return {
    id: dish.id,
    restaurant_id: dish.restaurant_id,
    name: dish.name,
    veg_type: dish.veg_type,
    jain_friendly: dish.jain_friendly,
    spice_level: dish.spice_level,
    allergens: dish.allergens,
    price: dish.price,
    prep_minutes: dish.prep_minutes,
    rating: dish.rating,
    eta_minutes: eta.etaMinutes,
    distance_km: eta.distanceKm
  };
}

function matchesText(value, query) {
  if (!query) return true;
  return String(value).toLowerCase().includes(String(query).toLowerCase());
}

export function searchRestaurants(user, filters = {}) {
  const profile = user.profile;
  const city = filters.city || profile.city;
  const query = filters.query || filters.search || "";
  const maxPrice = filters.max_price ?? filters.max_total ?? profile.budget;
  const maxEta = filters.max_eta_minutes ?? filters.eta_minutes;
  const minRating = Number(filters.min_rating || 0);
  const usualDishIds = new Set([...state.orders.values()]
    .filter((order) => order.userId === user.id)
    .flatMap((order) => (order.items || []).map((item) => item.id)));
  const candidates = [];
  for (const restaurant of restaurants) {
    if (city && restaurant.city.toLowerCase() !== String(city).toLowerCase()) continue;
    if (filters.cuisine && restaurant.cuisine.toLowerCase() !== String(filters.cuisine).toLowerCase()) continue;
    if (restaurant.rating < minRating) continue;
    const allowedDishes = (dishesByRestaurant.get(restaurant.id) || [])
      .filter((dish) => isDishAllowed(profile, dish).ok)
      .filter((dish) => filters.veg == null || Boolean(filters.veg) === (dish.veg_type === "veg"))
      .filter((dish) => dish.price <= Number(maxPrice))
      .filter((dish) => !query || matchesText(`${dish.name} ${restaurant.name} ${restaurant.cuisine}`, query))
      .map((dish) => publicDish(dish, restaurant, profile))
      .filter((dish) => !maxEta || dish.eta_minutes <= Number(maxEta))
      .sort((a, b) => (filters.prefer_usual ? Number(usualDishIds.has(b.id)) - Number(usualDishIds.has(a.id)) : 0) || b.rating - a.rating || a.price - b.price)
      .slice(0, 5);
    if (!allowedDishes.length) continue;
    candidates.push({ restaurant: publicRestaurant(restaurant, profile, dishById.get(allowedDishes[0].id)), dishes: allowedDishes });
  }
  candidates.sort((a, b) => Number(b.restaurant.is_open) - Number(a.restaurant.is_open) || b.restaurant.rating - a.restaurant.rating);
  return { restaurants: candidates.slice(0, Number(filters.limit || 10)), applied_filters: { city, max_price: maxPrice, max_eta_minutes: maxEta, veg: filters.veg == null ? null : Boolean(filters.veg), diet: profile.diet, allergens: profile.allergens, prefer_usual: Boolean(filters.prefer_usual), usual_found: usualDishIds.size > 0, usual_dish_ids: filters.prefer_usual ? [...usualDishIds] : [] } };
}

export function getMenu(user, restaurantId, filters = {}) {
  const restaurant = restaurantById.get(restaurantId);
  if (!restaurant) throw new Error("Restaurant not found.");
  const menu = (dishesByRestaurant.get(restaurantId) || [])
    .filter((dish) => isDishAllowed(user.profile, dish).ok)
    .filter((dish) => filters.max_price == null || dish.price <= Number(filters.max_price))
    .map((dish) => publicDish(dish, restaurant, user.profile));
  return { restaurant: publicRestaurant(restaurant, user.profile, dishById.get(menu[0]?.id)), menu, can_order: restaurant.is_open };
}

function cartDetails(user) {
  const cart = getUserCart(user.id);
  const items = cart.items.map((item) => {
    const dish = dishById.get(item.dishId);
    const restaurant = restaurantById.get(dish.restaurant_id);
    return { ...publicDish(dish, restaurant, user.profile), quantity: item.quantity, line_total: item.quantity * dish.price };
  });
  const subtotal = items.reduce((sum, item) => sum + item.line_total, 0);
  const deliveryFee = subtotal > 499 ? 0 : items.length ? 39 : 0;
  return {
    user_id: user.id,
    restaurant: cart.restaurantId ? publicRestaurant(restaurantById.get(cart.restaurantId), user.profile) : null,
    items,
    subtotal,
    delivery_fee: deliveryFee,
    total: subtotal + deliveryFee,
    updated_at: cart.updatedAt
  };
}

function revalidateCart(user) {
  const cart = getUserCart(user.id);
  if (!cart.items.length) throw new Error("Your cart is empty.");
  const restaurant = restaurantById.get(cart.restaurantId);
  if (!restaurant?.is_open) throw new Error("This restaurant is closed and cannot take orders.");
  for (const item of cart.items) {
    const dish = dishById.get(item.dishId);
    const allowed = isDishAllowed(user.profile, dish);
    if (!allowed.ok) throw new Error(allowed.reason);
  }
  return cartDetails(user);
}

export function addToCart(user, dishId, quantity = 1, options = {}) {
  const dish = dishById.get(dishId);
  if (!dish) throw new Error("Dish not found.");
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (!restaurant.is_open) throw new Error("This restaurant is closed and cannot take orders.");
  const allowed = isDishAllowed(user.profile, dish);
  if (!allowed.ok) throw new Error(allowed.reason);
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error("Quantity must be a whole number between 1 and 20.");
  const cart = getUserCart(user.id);
  if (options.replace_existing) {
    cart.items = [];
    cart.restaurantId = null;
  }
  if (cart.restaurantId && cart.restaurantId !== restaurant.id) throw new Error("A cart can contain dishes from one restaurant. Clear it before switching restaurants.");
  cart.restaurantId = restaurant.id;
  const existing = cart.items.find((item) => item.dishId === dishId);
  if (existing) existing.quantity = Math.min(20, existing.quantity + qty);
  else cart.items.push({ dishId, quantity: qty });
  cart.updatedAt = new Date().toISOString();
  recordEvent("CART_ITEM_ADDED", user.id, { dishId, quantity: qty });
  return cartDetails(user);
}

export function setCartQuantity(user, dishId, quantity) {
  const cart = getUserCart(user.id);
  const item = cart.items.find((entry) => entry.dishId === dishId);
  if (!item) throw new Error("Dish is not in the cart.");
  const qty = Number(quantity);
  if (qty <= 0) cart.items = cart.items.filter((entry) => entry.dishId !== dishId);
  else if (qty > 20) throw new Error("Quantity cannot exceed 20.");
  else item.quantity = qty;
  if (!cart.items.length) cart.restaurantId = null;
  cart.updatedAt = new Date().toISOString();
  return cartDetails(user);
}

export function clearCart(user) {
  const cart = getUserCart(user.id);
  cart.items = [];
  cart.restaurantId = null;
  cart.updatedAt = new Date().toISOString();
  return cartDetails(user);
}

function cartFingerprint(cart) {
  return crypto.createHash("sha256").update(JSON.stringify(cart.items)).digest("hex");
}

export function previewOrder(user, options = {}) {
  const cart = revalidateCart(user);
  const confirmationId = newId("CONF");
  const requiresReconfirmation = cart.total > 2000 && options.confirm_over_2000 !== true;
  state.confirmations.set(confirmationId, {
    id: confirmationId,
    userId: user.id,
    fingerprint: cartFingerprint(getUserCart(user.id)),
    total: cart.total,
    requiresReconfirmation,
    expiresAt: Date.now() + 1000 * 60 * 10,
    used: false
  });
  return {
    confirmation_id: confirmationId,
    expires_in_seconds: 600,
    requires_reconfirmation: requiresReconfirmation,
    cart,
    message: requiresReconfirmation
      ? "This order is above ₹2,000. Ask the user to explicitly confirm the higher amount, then preview again."
      : "Review this cart and ask the user to say yes before placing the order."
  };
}

function currentStatus(order) {
  const elapsedSeconds = (Date.now() - order.createdAtMs) / 1000;
  let status = ORDER_STEPS[0][0];
  for (const [candidate, after] of ORDER_STEPS) if (elapsedSeconds >= after) status = candidate;
  return status;
}

function orderView(order) {
  const status = currentStatus(order);
  if (status !== order.status) {
    order.status = status;
    order.updatedAt = new Date().toISOString();
  }
  return {
    id: order.id,
    status: order.status,
    restaurant: order.restaurant,
    items: order.items,
    total: order.total,
    address: order.address,
    created_at: order.createdAt,
    updated_at: order.updatedAt,
    next_status: ORDER_STEPS.find(([, after]) => after > (Date.now() - order.createdAtMs) / 1000)?.[0] || null
  };
}

export function placeOrder(user, confirmationId) {
  const confirmation = state.confirmations.get(confirmationId);
  if (!confirmation || confirmation.userId !== user.id) throw new Error("Invalid confirmation id for this user.");
  if (confirmation.used) throw new Error("This confirmation id has already been used.");
  if (confirmation.expiresAt <= Date.now()) throw new Error("This confirmation id has expired. Preview the cart again.");
  const cart = getUserCart(user.id);
  if (cartFingerprint(cart) !== confirmation.fingerprint) throw new Error("The cart changed after preview. Preview it again before ordering.");
  if (confirmation.requiresReconfirmation) throw new Error("This order is above ₹2,000. Ask for explicit higher-amount confirmation and preview again.");
  const checked = revalidateCart(user);
  const restaurant = restaurantById.get(cart.restaurantId);
  const order = {
    id: newId("ORD"),
    userId: user.id,
    status: "PLACED",
    restaurant: publicRestaurant(restaurant, user.profile),
    items: checked.items,
    total: checked.total,
    address: user.profile.address,
    createdAt: new Date().toISOString(),
    createdAtMs: Date.now(),
    updatedAt: new Date().toISOString()
  };
  confirmation.used = true;
  state.orders.set(order.id, order);
  clearCart(user);
  recordEvent("ORDER_PLACED", user.id, { orderId: order.id, total: order.total });
  return orderView(order);
}

export function trackOrder(user, orderId) {
  const order = state.orders.get(orderId);
  if (!order || order.userId !== user.id) throw new Error("Order not found.");
  return orderView(order);
}

export function listOrders(user) {
  return [...state.orders.values()].filter((order) => order.userId === user.id).map(orderView);
}

export function cancelOrder(user, orderId) {
  const order = state.orders.get(orderId);
  if (!order || order.userId !== user.id) throw new Error("Order not found.");
  const view = orderView(order);
  if (!["PLACED", "ACCEPTED"].includes(view.status)) throw new Error(`Orders cannot be cancelled after ${view.status}.`);
  order.status = "CANCELLED";
  order.updatedAt = new Date().toISOString();
  recordEvent("ORDER_CANCELLED", user.id, { orderId });
  return orderView(order);
}

export { cartDetails as viewCart };
