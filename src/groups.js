import { addToCart, clearCart, viewCart } from "./commerce.js";
import { dishById, newId, restaurantById, state } from "./store.js";
import { isDishAllowed } from "./guardrails.js";

function groupView(group) {
  return {
    id: group.id,
    status: group.status,
    owner_id: group.ownerId,
    created_at: group.createdAt,
    updated_at: group.updatedAt,
    expires_at: group.expiresAt,
    restaurant: group.restaurantId ? { id: group.restaurantId, name: restaurantById.get(group.restaurantId)?.name } : null,
    members: group.members.map((member) => ({ id: member.id, name: member.name, joined_at: member.joinedAt })),
    items: group.items.map((item) => ({ ...item })),
    subtotal: group.items.reduce((sum, item) => sum + item.price * item.quantity, 0),
    share_code: group.id
  };
}

function getGroupForUser(user, groupId) {
  const group = state.groups.get(groupId);
  if (!group) throw new Error("Group order not found or expired.");
  if (!group.members.some((member) => member.id === user.id)) throw new Error("Join this group before viewing its shared basket.");
  if (new Date(group.expiresAt).getTime() <= Date.now()) throw new Error("This group order link has expired.");
  return group;
}

export function createGroup(user) {
  const now = new Date().toISOString();
  const group = {
    id: newId("GROUP"),
    ownerId: user.id,
    status: "OPEN",
    restaurantId: null,
    members: [{ id: user.id, name: user.name || "You", joinedAt: now }],
    items: [],
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 6).toISOString()
  };
  state.groups.set(group.id, group);
  return groupView(group);
}

export function joinGroup(user, groupId) {
  const group = state.groups.get(groupId);
  if (!group) throw new Error("Group order not found or expired.");
  if (new Date(group.expiresAt).getTime() <= Date.now()) throw new Error("This group order link has expired.");
  if (!group.members.some((member) => member.id === user.id)) group.members.push({ id: user.id, name: user.name || "Twiggy guest", joinedAt: new Date().toISOString() });
  group.updatedAt = new Date().toISOString();
  return groupView(group);
}

export function addGroupItem(user, groupId, dishId, quantity = 1) {
  const group = getGroupForUser(user, groupId);
  const dish = dishById.get(dishId);
  if (!dish) throw new Error("Dish not found.");
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (!restaurant?.is_open) throw new Error("This restaurant is closed and cannot take group orders.");
  const allowed = isDishAllowed(user.profile, dish);
  if (!allowed.ok) throw new Error(allowed.reason);
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error("Quantity must be a whole number between 1 and 20.");
  if (group.restaurantId && group.restaurantId !== restaurant.id) throw new Error("A group basket can contain dishes from one restaurant.");
  group.restaurantId = restaurant.id;
  const existing = group.items.find((item) => item.dish_id === dishId);
  if (existing) existing.quantity = Math.min(20, existing.quantity + qty);
  else group.items.push({ dish_id: dishId, name: dish.name, price: dish.price, quantity: qty, added_by: user.name || "Twiggy guest" });
  group.updatedAt = new Date().toISOString();
  return groupView(group);
}

export function importGroupToCart(user, groupId) {
  const group = getGroupForUser(user, groupId);
  if (!group.items.length) throw new Error("The shared group basket is empty.");
  clearCart(user);
  for (const item of group.items) addToCart(user, item.dish_id, item.quantity);
  return viewCart(user);
}

export function groupForUser(user, groupId) {
  return groupView(getGroupForUser(user, groupId));
}
