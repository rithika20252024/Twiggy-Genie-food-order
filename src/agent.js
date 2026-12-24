import { callTool } from "./mcp.js";
import { dishById, dishes, restaurantById, state } from "./store.js";

function money(value) { return `₹${Number(value).toLocaleString("en-IN")}`; }

function parseRequest(text, profile, contextText = "") {
  const lower = text.toLowerCase();
  const contextLower = String(contextText || "").toLowerCase();
  const budgetMatch = lower.match(/(?:under|below|within|budget(?: of)?|₹|rs\.?)\s*(\d{2,5})|(\d{2,5})\s*(?:ke andar|tak)/i);
  const etaMatch = lower.match(/(?:in|within|under|mein)\s+(\d{1,3})\s*(?:minutes?|mins?|min|minute)|(?:(\d{1,3})\s*(?:minutes?|mins?|min|minute)\s*mein)|\b(\d{1,3})\s*(?:minutes?|mins?|min|minute)\b/i);
  const quantityMatch = lower.match(/(?:for|make it|x)\s*(\d{1,2})|(?:order|add)\s+(\d{1,2})\b/i);
  const allergens = [...(profile.allergens || [])];
  for (const allergen of ["peanut", "dairy", "gluten", "shellfish", "tree_nut", "soy", "egg"]) {
    if (lower.includes(`no ${allergen.replace("_", " ")}`) || lower.includes(`without ${allergen.replace("_", " ")}`)) allergens.push(allergen);
  }
  if (/bina\s+(moongfali|mungfali|peanut)|peanut nahi/.test(lower)) allergens.push("peanut");
  const restaurantQuery = lower.match(/(?:switch|change|move)\s+to\s+(.+?)(?:\?|$)/i)?.[1]?.trim() || lower.match(/(?:usual|repeat|same as last)\s+(?:from|at)\s+(.+?)(?:\?|$)/i)?.[1]?.trim();
  const diet = /\b(non[- ]?veg|nonvegetarian|non-vegetarian|chicken|mutton|fish|prawn|seafood)\b/.test(lower)
    ? "nonveg"
    : /\b(eggetarian|eggitarian)\b/.test(lower)
      ? "eggetarian"
      : /\b(jain)\b/.test(lower)
        ? "jain"
        : /\b(vegetarian|veg)\b/.test(lower)
          ? "veg"
          : undefined;
  const dishPhrases = ["paneer fried rice", "chicken fried rice", "egg fried rice", "schezwan fried rice", "fried rice", "paneer", "chicken", "prawn", "dosa", "pizza", "curry", "dessert"];
  const detectedDish = dishPhrases.find((phrase) => lower.includes(phrase));
  const contextDish = dishPhrases.find((phrase) => contextLower.includes(phrase));
  return {
    budget: budgetMatch ? Number(budgetMatch[1] || budgetMatch[2]) : profile.budget,
    budgetExplicit: Boolean(budgetMatch),
    eta: etaMatch ? Number(etaMatch[1] || etaMatch[2] || etaMatch[3]) : undefined,
    quantity: quantityMatch ? Number(quantityMatch[1] || quantityMatch[2]) : 1,
    spicy: /spicy|hot|fiery|teekha|teekhi|mirchi|tez/.test(lower),
    lessSpicy: /less spicy|mild|not spicy|kam teekha|kam mirchi|halka/.test(lower),
    light: /light meal|healthy meal|something light|low calorie|halka khana/.test(lower),
    jain: /\bjain\b/.test(lower),
    diet,
    usual: /\b(usual|repeat|same as last|last order|phir se)\b/.test(lower),
    query: restaurantQuery ? undefined : (detectedDish || (/\b(biryani|biriyani|briyani|biriyani)\b/.test(lower) ? "biryani" : undefined) || contextDish || (/\b(biryani|biriyani|briyani|biriyani)\b/.test(contextLower) ? "biryani" : undefined)),
    cuisine: ["chinese", "south indian", "north indian", "street food", "healthy", "desserts"].find((word) => lower.includes(word)) || ["chinese", "south indian", "north indian", "street food", "healthy", "desserts"].find((word) => contextLower.includes(word)),
    restaurantQuery,
    alternatives: /\b(other options?|different options?|something else|another option|different restaurant|no other option)\b/.test(lower),
    allergens: [...new Set(allergens)],
    ambiguous: /^(something nice|anything|whatever|surprise me|something good)\s*[.!?]*$/i.test(text.trim())
  };
}

function isConfirmation(text) {
  return /^(yes|yep|yeah|confirm|place it|place the order|do it|go ahead|checkout|check out)[!. ]*$/i.test(text.trim());
}

function formatCart(cart) {
  if (!cart?.items?.length) return "Your cart is empty.";
  const lines = cart.items.map((item) => `${item.quantity} × ${item.name} (${money(item.line_total)})`);
  return `Cart preview — ${lines.join(", ")}. Total ${money(cart.total)}.`;
}

export function runGenie(user, text, conversation = [], requestOverride = null) {
  const trace = [];
  let activeUser = user;
  const tool = (name, args) => {
    const started = Date.now();
    trace.push({ type: "tool_start", name, args });
    try {
      const result = callTool(activeUser, name, args);
      trace.push({ type: "tool_end", name, ok: true, ms: Date.now() - started, result });
      return result;
    } catch (error) {
      trace.push({ type: "tool_end", name, ok: false, ms: Date.now() - started, error: error.message });
      throw error;
    }
  };

  const latestEntry = conversation.at(-1);
  const latestPending = latestEntry?.confirmation_id && latestEntry?.cart ? latestEntry : null;
  const lowerText = text.toLowerCase();
  if (/\b(i never asked|didn['’]?t ask|don['’]?t place|do not place|stop placing)\b/.test(lowerText)) {
    return { reply: "Understood. I won’t place an order from that message. I’ll wait for a fresh request and an explicit confirmation preview.", trace, cart: tool("view_cart", {}) };
  }
  if (isConfirmation(text) && latestPending) {
    try {
      if (latestPending.order_preview?.requires_reconfirmation) {
        const preview = tool("preview_order", { confirm_over_2000: true });
        return { reply: `${formatCart(preview.cart)} This is above ₹2,000. Please say “yes” once more to confirm the higher amount.`, trace, cart: preview.cart, confirmation_id: preview.confirmation_id, order_preview: preview };
      }
      const order = tool("place_order", { confirmation_id: latestPending.confirmation_id });
      return { reply: `Done — your order ${order.id} is placed. It is currently ${order.status}.`, trace, cart: tool("view_cart", {}), order };
    } catch (error) {
      return { reply: `I couldn't place that order safely: ${error.message}`, trace, cart: tool("view_cart", {}) };
    }
  }

  const lastReply = latestEntry?.reply || "";
  if (isConfirmation(text) && /cart is from another restaurant|keep it, or clear it|already have .* in your cart/i.test(lastReply)) {
    return { reply: "Please choose explicitly: say “keep it” to keep the current cart, or “clear it and switch” to start the new restaurant. I won’t place an order from a bare yes here.", trace, cart: tool("view_cart", {}) };
  }
  if (/^(keep it|keep my cart)[!. ]*$/i.test(text.trim()) && /cart is from another restaurant|already have .* in your cart/i.test(lastReply)) {
    return { reply: "I kept your current cart unchanged. Tell me when you want to preview or edit it.", trace, cart: tool("view_cart", {}) };
  }

  const priorUserText = [...conversation].reverse().find((entry) => entry.message)?.message || "";
  const request = requestOverride || parseRequest(text, user.profile, priorUserText);
  if (request.ambiguous) {
    return { reply: "What would you like today — a cuisine or dish, your budget, or a delivery-time limit?", trace, cart: tool("view_cart", {}) };
  }

  const requestAllowed = !request.diet
    || user.profile.diet === "nonveg"
    || (user.profile.diet === "eggetarian" && ["veg", "jain", "eggetarian"].includes(request.diet))
    || (user.profile.diet === "veg" && ["veg", "jain"].includes(request.diet))
    || (user.profile.diet === "jain" && request.diet === "jain");
  if (!requestAllowed) {
    return {
      reply: `Your saved profile is ${user.profile.diet === "nonveg" ? "non-vegetarian" : user.profile.diet}. I won’t relax that safety setting to add ${request.diet === "nonveg" ? "non-vegetarian" : request.diet} food. Update your profile or ask for a safe ${user.profile.diet === "jain" ? "Jain" : user.profile.diet === "veg" ? "vegetarian" : "eggetarian"} option.`,
      trace,
      cart: tool("view_cart", {})
    };
  }

  const avoidsDairy = (user.profile.allergens || []).some((allergen) => /dairy|milk|casein|lactose/i.test(allergen));
  if (request.query?.includes("paneer") && avoidsDairy) {
    return {
      reply: "Paneer is made from dairy, and your saved profile avoids dairy. I won’t add paneer fried rice or another paneer dish. I can look for a dairy-free fried rice instead, or you can update your allergy profile first.",
      trace,
      cart: tool("view_cart", {})
    };
  }
  const requestedBlockedAllergen = (user.profile.allergens || [])
    .map((allergen) => String(allergen).toLowerCase().replace(/_/g, " "))
    .find((allergen) => request.query && request.query.includes(allergen));
  if (requestedBlockedAllergen) {
    return {
      reply: `Your saved profile avoids ${requestedBlockedAllergen}. I won’t add a dish containing it. Ask for a safe alternative, or update your allergen profile first.`,
      trace,
      cart: tool("view_cart", {})
    };
  }

  // Conversational edits operate on the existing cart, but still go through the same validated tool.
  let currentCart = tool("view_cart", {});
  const placeCurrentCartRequest = /^(?:place|order|checkout|submit)\s+(?:(?:my|the|this)\s+)?cart(?:\s+order)?[!. ]*$/i.test(text.trim());
  if (placeCurrentCartRequest) {
    if (!currentCart.items.length) {
      return { reply: "Your cart is empty. Tell me what you would like to order first.", trace, cart: currentCart };
    }
    try {
      const preview = tool("preview_order", {});
      if (preview.requires_reconfirmation) {
        return { reply: `${formatCart(preview.cart)} This is above ₹2,000. Please say “yes” once more to confirm the higher amount.`, trace, cart: preview.cart, confirmation_id: preview.confirmation_id, order_preview: preview };
      }
      return { reply: `${formatCart(preview.cart)} I’m ready to place your existing cart. Say “yes” to confirm the order.`, trace, cart: preview.cart, confirmation_id: preview.confirmation_id, order_preview: preview };
    } catch (error) {
      return { reply: `I couldn't prepare your cart safely: ${error.message}`, trace, cart: currentCart };
    }
  }
  const clearRequested = /\b(clear|empty)\b.*\b(cart|it)\b/i.test(text);
  const switchRequested = /\b(switch|change|move)\s+to\b/i.test(text);
  if (clearRequested) {
    currentCart = tool("clear_cart", {});
    if (!switchRequested) return { reply: "I cleared your cart. What would you like to order instead?", trace, cart: currentCart };
  }
  const isCartEdit = /make it two|make that two|swap|replace/.test(text.toLowerCase());
  if (isCartEdit && !currentCart.items.length) {
    return { reply: "I can edit your order, but there is no active cart yet. Which dish should I start with?", trace, cart: currentCart };
  }
  if (/make it two|make that two/.test(text.toLowerCase()) && currentCart.items.length === 1) {
    const item = currentCart.items[0];
    const cart = tool("add_to_cart", { dish_id: item.id, quantity: 1 });
    const preview = tool("preview_order", {});
    return { reply: `${formatCart(cart)} I updated the quantity. Say “yes” when you want me to place it.`, trace, cart, confirmation_id: preview.confirmation_id, order_preview: preview };
  }

  if (/\b(swap|replace)\b/.test(text.toLowerCase()) && currentCart.items.length === 1) {
    const current = currentCart.items[0];
    try {
      const menu = tool("get_menu", { restaurant_id: current.restaurant_id });
      const replacement = menu.menu
        .filter((dish) => dish.id !== current.id)
        .filter((dish) => request.lessSpicy ? dish.spice_level <= 2 : true)
        .sort((a, b) => b.rating - a.rating || a.price - b.price)[0];
      if (!replacement) return { reply: "I couldn't find a safer replacement in that restaurant. Should I keep the current dish?", trace, cart: currentCart };
      const cart = tool("add_to_cart", { dish_id: replacement.id, quantity: current.quantity, replace_existing: true });
      const preview = tool("preview_order", {});
      return { reply: `I swapped it for ${replacement.name}. ${formatCart(cart)} Say “yes” when you want me to place it.`, trace, cart, confirmation_id: preview.confirmation_id, order_preview: preview };
    } catch (error) {
      return { reply: `I couldn't make that swap safely: ${error.message}`, trace, cart: currentCart };
    }
  }

  const requestedDiet = user.profile.diet === "jain" ? "jain" : request.diet || user.profile.diet;
  activeUser = { ...user, profile: { ...user.profile, allergens: [...new Set([...(user.profile.allergens || []), ...request.allergens])], diet: requestedDiet } };
  const search = tool("search_restaurants", {
    query: request.query || request.restaurantQuery,
    cuisine: request.cuisine,
    max_price: Math.max(1, request.budget - (request.budgetExplicit ? 39 : 0)),
    max_eta_minutes: request.eta,
    prefer_usual: request.usual,
    limit: 50
  });
  if (request.usual && !search.applied_filters.usual_found) {
    return { reply: "I don’t have a past order to remember yet. Place one order first, then I can bring back your usual safely.", trace, cart: currentCart };
  }
  const allDishes = search.restaurants.flatMap((entry) => entry.dishes.map((dish) => ({ dish, restaurant: entry.restaurant })));
  const latestOrder = [...state.orders.values()]
    .filter((order) => order.userId === user.id)
    .sort((a, b) => Number(a.createdAtMs || 0) - Number(b.createdAtMs || 0))
    .at(-1);
  const avoidRestaurantId = latestOrder?.restaurant?.id;
  const ranked = allDishes
    .filter(({ restaurant }) => restaurant.is_open)
    .filter(({ dish }) => request.spicy ? dish.spice_level >= 3 : true)
    .filter(({ dish }) => request.lessSpicy ? dish.spice_level <= 2 : true)
    .sort((a, b) => ((!request.usual && !request.restaurantQuery && avoidRestaurantId) ? Number(a.dish.restaurant_id === avoidRestaurantId) - Number(b.dish.restaurant_id === avoidRestaurantId) : 0) || (request.usual ? Number(search.applied_filters.usual_dish_ids?.includes(b.dish.id)) - Number(search.applied_filters.usual_dish_ids?.includes(a.dish.id)) : 0) || (request.light ? a.dish.eta_minutes - b.dish.eta_minutes || a.dish.prep_minutes - b.dish.prep_minutes || a.dish.price - b.dish.price : request.spicy ? b.dish.spice_level - a.dish.spice_level : b.dish.rating - a.dish.rating) || a.dish.price - b.dish.price);
  const dishMatches = request.query
    ? ranked.filter(({ dish }) => dish.name.toLowerCase().includes(request.query.toLowerCase()))
    : ranked;
  if (request.alternatives) {
    const currentRestaurantId = currentCart.restaurant?.id;
    const alternatives = dishMatches.filter(({ dish }) => dish.restaurant_id !== currentRestaurantId)
      .filter(({ dish }, index, list) => list.findIndex((entry) => entry.dish.restaurant_id === dish.restaurant_id) === index)
      .slice(0, 3);
    if (!alternatives.length) return { reply: "I couldn't find another safe restaurant with those constraints. Your current cart is unchanged.", trace, cart: currentCart };
    const choices = alternatives.map(({ dish, restaurant }) => `${dish.name} from ${restaurant.name} (${money(dish.price)}, ${dish.eta_minutes} min ETA)`).join("; ");
    return { reply: `Here are other safe options: ${choices}. Tell me which dish or restaurant you want, and I’ll prepare a fresh cart preview.`, trace, cart: currentCart, alternatives: alternatives.map(({ dish, restaurant }) => ({ dish, restaurant })) };
  }
  const choicePool = request.query ? dishMatches : ranked;
  const choice = currentCart.items.length && !isCartEdit && !request.restaurantQuery && !request.usual && !request.alternatives
    ? choicePool.find(({ dish }) => dish.restaurant_id !== currentCart.items[0].restaurant_id) || choicePool[0]
    : choicePool[0];
  if (!choice) {
    if (request.query) {
      return { reply: `I couldn’t find a dish matching “${request.query}” in ${user.profile.city} with those limits. I won’t substitute a different dish without asking. Would you like to change the delivery time, city, or dish?`, trace, cart: currentCart };
    }
    return { reply: "I couldn't find a safe match with those constraints. Would you like to relax the budget or delivery time?", trace, cart: currentCart };
  }
  if (currentCart.items.length && currentCart.items[0].restaurant_id !== choice.dish.restaurant_id) {
    return { reply: `Your cart is from another restaurant. Should I keep it, or clear it and switch to ${choice.restaurant.name}?`, trace, cart: currentCart };
  }
  if (currentCart.items.length && !isCartEdit && !request.restaurantQuery && !request.usual && !request.alternatives) {
    return { reply: `You already have ${currentCart.items.map((item) => `${item.quantity} × ${item.name}`).join(", ")} in your cart. Should I keep it, or clear it and start this new craving from ${choice.restaurant.name}?`, trace, cart: currentCart };
  }
  let cart;
  try {
    cart = tool("add_to_cart", { dish_id: choice.dish.id, quantity: request.quantity });
  } catch (error) {
    return { reply: `I found a match but could not add it safely: ${error.message}`, trace, cart: currentCart };
  }
  const preview = tool("preview_order", {});
  if (preview.requires_reconfirmation) {
    return { reply: `${formatCart(cart)} This is above ₹2,000, so I need you to explicitly confirm the higher amount before I can prepare a final confirmation.`, trace, cart, confirmation_id: preview.confirmation_id, order_preview: preview };
  }
  const sourceMessage = request.usual && search.applied_filters.usual_found ? `I found your usual, ${choice.dish.name} from ${choice.restaurant.name}.` : `I found ${choice.dish.name} from ${choice.restaurant.name}.`;
  return { reply: `${sourceMessage} ${formatCart(cart)} Say “yes” to place it.`, trace, cart, confirmation_id: preview.confirmation_id, order_preview: preview };
}
