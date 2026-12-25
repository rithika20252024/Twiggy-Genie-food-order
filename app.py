"""Python/FastAPI implementation of Twiggy Genie.

The public contract intentionally mirrors the stable Node implementation:
the same routes, MCP tool names, bearer-token model, confirmation flow, and
seeded data.  The UI remains the existing orange static app in ``public/``.
"""

from __future__ import annotations

import copy
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import time
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
DATA = ROOT / "data"

restaurants: list[dict[str, Any]] = json.loads((DATA / "restaurants.json").read_text())
dishes: list[dict[str, Any]] = json.loads((DATA / "dishes.json").read_text())
intents: list[dict[str, Any]] = json.loads((DATA / "intents.json").read_text())
restaurant_by_id = {r["id"]: r for r in restaurants}
dish_by_id = {d["id"]: d for d in dishes}
dishes_by_restaurant: dict[str, list[dict[str, Any]]] = {}
for dish in dishes:
    dishes_by_restaurant.setdefault(dish["restaurant_id"], []).append(dish)

state: dict[str, dict[str, Any]] = {
    "users": {}, "users_by_email": {}, "tokens": {}, "carts": {},
    "confirmations": {}, "orders": {}, "groups": {}, "events": []
}

DIETS = {"veg", "jain", "eggetarian", "nonveg"}
ALLERGEN_ALIASES = {"nuts": "tree_nut", "tree nuts": "tree_nut", "groundnut": "peanut", "milk": "dairy", "prawns": "shellfish", "prawn": "shellfish"}
CITY_CENTERS = {
    "Bengaluru": (12.9716, 77.5946), "Mumbai": (19.076, 72.8777), "Delhi": (28.6139, 77.209),
    "Hyderabad": (17.385, 78.4867), "Pune": (18.5204, 73.8567), "Chennai": (13.0827, 80.2707)
}
# A visible simulator timeline: long enough to watch each state in the UI,
# short enough for a challenge walkthrough.
ORDER_STEPS = [("PLACED", 0), ("ACCEPTED", 8), ("PREPARING", 18), ("OUT_FOR_DELIVERY", 32), ("DELIVERED", 48)]


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4()}"


def normalize_allergen(value: Any) -> str:
    value = str(value or "").strip().lower().replace("-", " ")
    return ALLERGEN_ALIASES.get(value, value)


def safe_profile(profile: dict[str, Any] | None = None) -> dict[str, Any]:
    profile = profile or {}
    diet = profile.get("diet") if profile.get("diet") in DIETS else "veg"
    city = str(profile.get("city") or "Bengaluru")
    center = CITY_CENTERS.get(city, CITY_CENTERS["Bengaluru"])
    budget = float(profile.get("budget", 500)) if str(profile.get("budget", "")).replace(".", "", 1).isdigit() else 500
    return {
        "diet": diet,
        "allergens": sorted({normalize_allergen(x) for x in profile.get("allergens", []) if normalize_allergen(x)}),
        "city": city, "budget": budget,
        "address": profile.get("address") or f"{city} home",
        "lat": float(profile.get("lat", center[0])), "lng": float(profile.get("lng", center[1]))
    }


def diet_allows(diet: str, dish: dict[str, Any]) -> bool:
    if diet == "jain": return dish.get("veg_type") == "veg" and dish.get("jain_friendly") is True
    if diet == "veg": return dish.get("veg_type") == "veg"
    if diet == "eggetarian": return dish.get("veg_type") in {"veg", "egg"}
    return True


def dish_allowed(profile: dict[str, Any], dish: dict[str, Any]) -> tuple[bool, str | None]:
    if not diet_allows(profile.get("diet", "veg"), dish):
        return False, f"This dish is not compatible with your {profile.get('diet')} diet."
    blocked = {normalize_allergen(x) for x in profile.get("allergens", [])}
    conflict = next((normalize_allergen(x) for x in dish.get("allergens", []) if normalize_allergen(x) in blocked), None)
    if conflict:
        return False, f"This dish contains your blocked allergen: {conflict}."
    return True, None


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(str(password).encode(), salt=salt, n=16384, r=8, p=1, dklen=64)
    return f"{salt.hex()}:{digest.hex()}"


def verify_password(password: str, stored: str | None) -> bool:
    try:
        salt, expected = str(stored).split(":", 1)
        actual = hashlib.scrypt(str(password).encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1, dklen=len(bytes.fromhex(expected)))
        return hmac.compare_digest(actual, bytes.fromhex(expected))
    except Exception:
        return False


def create_user(name: str = "Eval User", email: str | None = None, password: str | None = None, profile: dict[str, Any] | None = None) -> dict[str, Any]:
    user_id = new_id("U")
    user = {"id": user_id, "name": str(name), "email": email.lower() if email else None,
            "passwordHash": hash_password(password) if password else None, "profile": safe_profile(profile), "createdAt": now_iso()}
    state["users"][user_id] = user
    if user["email"]: state["users_by_email"][user["email"]] = user
    state["carts"][user_id] = {"userId": user_id, "restaurantId": None, "items": [], "updatedAt": now_iso()}
    return user


def issue_token(user_id: str) -> str:
    token = f"twg_{secrets.token_hex(24)}"
    state["tokens"][token] = {"userId": user_id, "expiresAt": time.time() + 86400}
    return token


def user_for_token(token: str | None) -> dict[str, Any] | None:
    if not token: return None
    record = state["tokens"].get(token)
    if not record or record["expiresAt"] <= time.time():
        state["tokens"].pop(token, None)
        return None
    return state["users"].get(record["userId"])


def create_eval_user(profile: dict[str, Any]) -> tuple[dict[str, Any], str]:
    user = create_user(profile=safe_profile(profile), email=f"eval-{uuid.uuid4()}@twiggy.local", password=secrets.token_hex(16))
    return user, issue_token(user["id"])


def cart_for(user: dict[str, Any]) -> dict[str, Any]:
    return state["carts"].setdefault(user["id"], {"userId": user["id"], "restaurantId": None, "items": [], "updatedAt": now_iso()})


def record_event(kind: str, user_id: str, payload: dict[str, Any] | None = None) -> None:
    state["events"].append({"id": str(uuid.uuid4()), "type": kind, "userId": user_id, "payload": payload or {}, "at": now_iso()})


def haversine(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    rad = math.pi / 180
    dlat, dlng = (lat2 - lat1) * rad, (lng2 - lng1) * rad
    a = math.sin(dlat / 2) ** 2 + math.cos(lat1 * rad) * math.cos(lat2 * rad) * math.sin(dlng / 2) ** 2
    return 6371 * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def delivery_eta(profile: dict[str, Any], restaurant: dict[str, Any], dish: dict[str, Any]) -> tuple[float, int]:
    distance = haversine(float(profile.get("lat", 0)), float(profile.get("lng", 0)), restaurant["lat"], restaurant["lng"])
    travel = max(8, math.ceil(distance * 3))
    return round(distance, 1), int(dish["prep_minutes"] + travel)


def public_restaurant(restaurant: dict[str, Any], profile: dict[str, Any], sample: dict[str, Any] | None = None) -> dict[str, Any]:
    distance, eta = delivery_eta(profile, restaurant, sample) if sample else (None, None)
    return {"id": restaurant["id"], "name": restaurant["name"], "city": restaurant["city"], "cuisine": restaurant["cuisine"],
            "rating": restaurant["rating"], "is_open": restaurant["is_open"], "open_hours": restaurant["open_hours"],
            "eta_minutes": eta, "distance_km": distance}


def public_dish(dish: dict[str, Any], restaurant: dict[str, Any], profile: dict[str, Any]) -> dict[str, Any]:
    distance, eta = delivery_eta(profile, restaurant, dish)
    return {"id": dish["id"], "restaurant_id": dish["restaurant_id"], "name": dish["name"], "veg_type": dish["veg_type"],
            "jain_friendly": dish["jain_friendly"], "spice_level": dish["spice_level"], "allergens": dish["allergens"],
            "price": dish["price"], "prep_minutes": dish["prep_minutes"], "rating": dish["rating"], "eta_minutes": eta, "distance_km": distance}


def view_cart(user: dict[str, Any]) -> dict[str, Any]:
    raw = cart_for(user)
    items = []
    for item in raw["items"]:
        dish = dish_by_id[item["dishId"]]
        restaurant = restaurant_by_id[dish["restaurant_id"]]
        public = public_dish(dish, restaurant, user["profile"])
        public.update(quantity=item["quantity"], line_total=item["quantity"] * dish["price"], restaurant_name=restaurant["name"])
        items.append(public)
    subtotal = sum(item["line_total"] for item in items)
    fee = 39 if items and subtotal <= 499 else 0
    return {"user_id": user["id"], "restaurant": public_restaurant(restaurant_by_id[raw["restaurantId"]], user["profile"]) if raw["restaurantId"] else None,
            "items": items, "subtotal": subtotal, "delivery_fee": fee, "total": subtotal + fee, "updated_at": raw["updatedAt"]}


def search_restaurants(user: dict[str, Any], filters: dict[str, Any] | None = None) -> dict[str, Any]:
    filters = filters or {}
    profile = user["profile"]
    city = filters.get("city") or profile["city"]
    query = str(filters.get("query") or filters.get("search") or "").lower()
    max_price = float(filters.get("max_price", filters.get("max_total", profile["budget"])))
    max_eta = filters.get("max_eta_minutes", filters.get("eta_minutes"))
    min_rating = float(filters.get("min_rating") or 0)
    usual_ids = {item["id"] for order in state["orders"].values() if order["userId"] == user["id"] for item in order.get("items", [])}
    candidates = []
    for restaurant in restaurants:
        if city and restaurant["city"].lower() != str(city).lower(): continue
        if filters.get("cuisine") and restaurant["cuisine"].lower() != str(filters["cuisine"]).lower(): continue
        if restaurant["rating"] < min_rating: continue
        allowed = []
        for dish in dishes_by_restaurant.get(restaurant["id"], []):
            ok, _ = dish_allowed(profile, dish)
            haystack = f"{dish['name']} {restaurant['name']} {restaurant['cuisine']}".lower()
            if not ok or dish["price"] > max_price or query not in haystack: continue
            if filters.get("veg") is not None and bool(filters["veg"]) != (dish["veg_type"] == "veg"): continue
            public = public_dish(dish, restaurant, profile)
            if max_eta and public["eta_minutes"] > float(max_eta): continue
            allowed.append(public)
        allowed.sort(key=lambda d: (-int(bool(filters.get("prefer_usual")) and d["id"] in usual_ids), -d["rating"], d["price"]))
        if allowed: candidates.append({"restaurant": public_restaurant(restaurant, profile, dish_by_id[allowed[0]["id"]]), "dishes": allowed[:5]})
    candidates.sort(key=lambda x: (-int(x["restaurant"]["is_open"]), -x["restaurant"]["rating"]))
    return {"restaurants": candidates[:int(filters.get("limit") or 10)], "applied_filters": {"city": city, "max_price": max_price, "max_eta_minutes": max_eta,
        "veg": None if filters.get("veg") is None else bool(filters["veg"]), "diet": profile["diet"], "allergens": profile["allergens"],
        "prefer_usual": bool(filters.get("prefer_usual")), "usual_found": bool(usual_ids), "usual_dish_ids": list(usual_ids) if filters.get("prefer_usual") else []}}


def get_menu(user: dict[str, Any], restaurant_id: str, filters: dict[str, Any] | None = None) -> dict[str, Any]:
    restaurant = restaurant_by_id.get(restaurant_id)
    if not restaurant: raise ValueError("Restaurant not found.")
    menu = []
    for dish in dishes_by_restaurant.get(restaurant_id, []):
        ok, _ = dish_allowed(user["profile"], dish)
        if ok and (filters or {}).get("max_price") is None or ok and dish["price"] <= float((filters or {})["max_price"]): menu.append(public_dish(dish, restaurant, user["profile"]))
    return {"restaurant": public_restaurant(restaurant, user["profile"], dish_by_id.get(menu[0]["id"]) if menu else None), "menu": menu, "can_order": restaurant["is_open"]}


def add_to_cart(user: dict[str, Any], dish_id: str, quantity: int = 1, replace_existing: bool = False) -> dict[str, Any]:
    dish = dish_by_id.get(dish_id)
    if not dish: raise ValueError("Dish not found.")
    restaurant = restaurant_by_id[dish["restaurant_id"]]
    if not restaurant["is_open"]: raise ValueError("This restaurant is closed and cannot take orders.")
    ok, reason = dish_allowed(user["profile"], dish)
    if not ok: raise ValueError(reason)
    if not isinstance(quantity, int) or quantity < 1 or quantity > 20: raise ValueError("Quantity must be a whole number between 1 and 20.")
    cart = cart_for(user)
    if replace_existing: cart.update(items=[], restaurantId=None)
    if cart["restaurantId"] and cart["restaurantId"] != restaurant["id"]: raise ValueError("A cart can contain dishes from one restaurant. Clear it before switching restaurants.")
    cart["restaurantId"] = restaurant["id"]
    existing = next((x for x in cart["items"] if x["dishId"] == dish_id), None)
    if existing: existing["quantity"] = min(20, existing["quantity"] + quantity)
    else: cart["items"].append({"dishId": dish_id, "quantity": quantity})
    cart["updatedAt"] = now_iso(); record_event("CART_ITEM_ADDED", user["id"], {"dishId": dish_id, "quantity": quantity})
    return view_cart(user)


def clear_cart(user: dict[str, Any]) -> dict[str, Any]:
    cart = cart_for(user); cart.update(items=[], restaurantId=None, updatedAt=now_iso()); return view_cart(user)


def set_cart_quantity(user: dict[str, Any], dish_id: str, quantity: int) -> dict[str, Any]:
    cart = cart_for(user); item = next((x for x in cart["items"] if x["dishId"] == dish_id), None)
    if not item: raise ValueError("Dish is not in the cart.")
    if quantity <= 0: cart["items"] = [x for x in cart["items"] if x["dishId"] != dish_id]
    elif quantity > 20: raise ValueError("Quantity cannot exceed 20.")
    else: item["quantity"] = quantity
    if not cart["items"]: cart["restaurantId"] = None
    cart["updatedAt"] = now_iso(); return view_cart(user)


def revalidate_cart(user: dict[str, Any]) -> dict[str, Any]:
    cart = cart_for(user)
    if not cart["items"]: raise ValueError("Your cart is empty.")
    restaurant = restaurant_by_id.get(cart["restaurantId"])
    if not restaurant or not restaurant["is_open"]: raise ValueError("This restaurant is closed and cannot take orders.")
    for item in cart["items"]:
        ok, reason = dish_allowed(user["profile"], dish_by_id[item["dishId"]])
        if not ok: raise ValueError(reason)
    return view_cart(user)


def cart_fingerprint(user: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(cart_for(user)["items"], sort_keys=True).encode()).hexdigest()


def preview_order(user: dict[str, Any], options: dict[str, Any] | None = None) -> dict[str, Any]:
    cart = revalidate_cart(user); confirmation_id = new_id("CONF")
    requires = cart["total"] > 2000 and not (options or {}).get("confirm_over_2000")
    state["confirmations"][confirmation_id] = {"id": confirmation_id, "userId": user["id"], "fingerprint": cart_fingerprint(user), "total": cart["total"],
        "requiresReconfirmation": requires, "expiresAt": time.time() + 600, "used": False}
    return {"confirmation_id": confirmation_id, "expires_in_seconds": 600, "requires_reconfirmation": requires, "cart": cart,
            "message": "This order is above ₹2,000. Ask the user to explicitly confirm the higher amount, then preview again." if requires else "Review this cart and ask the user to say yes before placing the order."}


def current_status(order: dict[str, Any]) -> str:
    if order.get("status") == "CANCELLED": return "CANCELLED"
    elapsed = (time.time() - order["createdAtMs"])
    return next((status for status, seconds in reversed(ORDER_STEPS) if elapsed >= seconds), "PLACED")


def order_view(order: dict[str, Any]) -> dict[str, Any]:
    order["status"] = current_status(order); order["updatedAt"] = now_iso()
    elapsed = time.time() - order["createdAtMs"]
    next_status = next((status for status, seconds in ORDER_STEPS if seconds > elapsed), None)
    return {"id": order["id"], "status": order["status"], "restaurant": order["restaurant"], "items": order["items"], "total": order["total"],
            "address": order["address"], "created_at": order["createdAt"], "updated_at": order["updatedAt"], "next_status": next_status}


def place_order(user: dict[str, Any], confirmation_id: str) -> dict[str, Any]:
    confirmation = state["confirmations"].get(confirmation_id)
    if not confirmation or confirmation["userId"] != user["id"]: raise ValueError("Invalid confirmation id for this user.")
    if confirmation["used"]: raise ValueError("This confirmation id has already been used.")
    if confirmation["expiresAt"] <= time.time(): raise ValueError("This confirmation id has expired. Preview the cart again.")
    if cart_fingerprint(user) != confirmation["fingerprint"]: raise ValueError("The cart changed after preview. Preview it again before ordering.")
    if confirmation["requiresReconfirmation"]: raise ValueError("This order is above ₹2,000. Ask for explicit higher-amount confirmation and preview again.")
    checked = revalidate_cart(user); raw = cart_for(user); restaurant = restaurant_by_id[raw["restaurantId"]]
    order = {"id": new_id("ORD"), "userId": user["id"], "status": "PLACED", "restaurant": public_restaurant(restaurant, user["profile"]), "items": checked["items"], "total": checked["total"],
        "address": user["profile"]["address"], "createdAt": now_iso(), "createdAtMs": time.time(), "updatedAt": now_iso()}
    confirmation["used"] = True; state["orders"][order["id"]] = order; clear_cart(user); record_event("ORDER_PLACED", user["id"], {"orderId": order["id"], "total": order["total"]})
    return order_view(order)


def track_order(user: dict[str, Any], order_id: str) -> dict[str, Any]:
    order = state["orders"].get(order_id)
    if not order or order["userId"] != user["id"]: raise ValueError("Order not found.")
    return order_view(order)


def list_orders(user: dict[str, Any]) -> list[dict[str, Any]]:
    return [order_view(x) for x in state["orders"].values() if x["userId"] == user["id"]]


def cancel_order(user: dict[str, Any], order_id: str) -> dict[str, Any]:
    order = state["orders"].get(order_id)
    if not order or order["userId"] != user["id"]: raise ValueError("Order not found.")
    view = order_view(order)
    if view["status"] not in {"PLACED", "ACCEPTED"}: raise ValueError(f"Orders cannot be cancelled after {view['status']}.")
    order["status"] = "CANCELLED"; order["updatedAt"] = now_iso(); return order_view(order)


# ---- Agent planner and safe conversational executor -----------------------
GENERIC_QUERIES = {"meal", "food", "dish", "something", "anything", "light meal", "healthy meal", "breakfast", "lunch", "dinner"}
TOKEN_FIXES = {"briyani": "biryani", "biriyani": "biryani", "mysor": "mysore", "mysoree": "mysore", "chikn": "chicken"}
QUERY_STOP = {"a", "an", "the", "i", "me", "my", "we", "want", "need", "please", "order", "get", "find", "give", "show", "for", "from", "to", "with", "and", "or", "in", "on", "at", "under", "below", "within", "budget", "of", "rs", "rupees", "minutes", "minute", "mins", "min", "mein", "ke", "andar", "tak", "veg", "vegetarian", "nonveg", "nonvegetarian", "jain", "eggetarian", "spicy", "hot", "fiery", "teekha", "teekhi", "mild", "healthy", "light", "meal", "something", "food", "dish", "breakfast", "lunch", "dinner", "quick", "fast", "arrives", "arrive", "delivery", "deliver", "no", "without", "bina", "nahi", "not", "less", "more"}
CATALOG_TOKENS = {TOKEN_FIXES.get(token, token) for dish in dishes for token in re.findall(r"[a-z0-9]+", dish["name"].lower())}


def corrected_tokens(value: Any) -> list[str]:
    return [TOKEN_FIXES.get(x, x) for x in re.findall(r"[a-z0-9]+", str(value or "").lower())]


def grounded_query(text: str, model_query: Any) -> str | None:
    raw = corrected_tokens(text)
    words = []
    for index, word in enumerate(raw):
        previous = raw[index - 1] if index else ""
        if word in QUERY_STOP or (previous in {"no", "without", "bina", "not"}): continue
        if word in CATALOG_TOKENS: words.append(word)
    if not words: return None
    proposed = [word for word in corrected_tokens(model_query) if word not in QUERY_STOP and word in CATALOG_TOKENS]
    if proposed and len(words) <= len(proposed) and all(word in proposed for word in words): return " ".join(dict.fromkeys(proposed))
    return " ".join(dict.fromkeys(words))


def normalize_plan(plan: dict[str, Any] | None, user: dict[str, Any], text: str) -> dict[str, Any]:
    plan = plan or {}
    raw_query = str(plan.get("query") or "").strip().lower() or None
    query = None if raw_query in GENERIC_QUERIES else grounded_query(text, raw_query) if text else raw_query
    action = str(plan.get("action") or "search").lower()
    try: budget = float(plan.get("budget")) if plan.get("budget") is not None else float(user["profile"]["budget"])
    except Exception: budget = float(user["profile"]["budget"])
    try: eta = float(plan.get("eta")) if plan.get("eta") is not None else None
    except Exception: eta = None
    return {"budget": budget, "budgetExplicit": plan.get("budget") is not None, "eta": eta, "quantity": max(1, min(20, int(plan.get("quantity") or 1))),
            "spicy": bool(plan.get("spicy")), "lessSpicy": bool(plan.get("lessSpicy")), "light": bool(plan.get("light") or plan.get("healthy")),
            "diet": plan.get("diet") if plan.get("diet") in DIETS else None, "usual": bool(plan.get("usual")), "query": query,
            "cuisine": str(plan.get("cuisine")).strip().lower() if plan.get("cuisine") else None, "restaurantQuery": str(plan.get("restaurantQuery")).strip() if plan.get("restaurantQuery") else None,
            "alternatives": action == "alternatives" or bool(plan.get("alternatives")), "allergens": [str(x).lower() for x in plan.get("allergens", []) if str(x)], "ambiguous": action == "clarify"}


def parse_request(text: str, user: dict[str, Any], context: str = "") -> dict[str, Any]:
    lower, context_lower = text.lower(), context.lower()
    budget = re.search(r"(?:under|below|within|budget(?: of)?|₹|rs\.?)\s*(\d{2,5})|(\d{2,5})\s*(?:ke andar|tak)", lower)
    eta = re.search(r"(?:in|within|under|mein)\s+(\d{1,3})\s*(?:minutes?|mins?|min|minute)|\b(\d{1,3})\s*(?:minutes?|mins?|min|minute)\b", lower)
    qty = re.search(r"(?:for|make it|x)\s*(\d{1,2})|(?:order|add)\s+(\d{1,2})\b", lower)
    allergens = list(user["profile"].get("allergens", []))
    for allergen in ("peanut", "dairy", "gluten", "shellfish", "tree_nut", "soy", "egg"):
        if f"no {allergen.replace('_', ' ')}" in lower or f"without {allergen.replace('_', ' ')}" in lower: allergens.append(allergen)
    if re.search(r"bina\s+(moongfali|mungfali|peanut)|peanut nahi", lower): allergens.append("peanut")
    restaurant_query = re.search(r"(?:switch|change|move)\s+to\s+(.+?)(?:\?|$)", lower) or re.search(r"(?:usual|repeat|same as last)\s+(?:from|at)\s+(.+?)(?:\?|$)", lower)
    restaurant_query = restaurant_query.group(1).strip() if restaurant_query else None
    diet = "nonveg" if re.search(r"\b(non[- ]?veg|nonvegetarian|chicken|mutton|fish|prawn|seafood)\b", lower) else "eggetarian" if re.search(r"\b(eggetarian|eggitarian)\b", lower) else "jain" if "jain" in lower else "veg" if re.search(r"\b(vegetarian|veg)\b", lower) else None
    catalog_query = grounded_query(text, text)
    model_query = next((phrase for phrase in ("paneer biryani", "chicken biryani", "mutton biryani", "veg biryani", "paneer fried rice", "chicken fried rice", "egg fried rice", "schezwan fried rice", "chole bhature", "fried rice", "paneer", "chicken", "prawn", "dosa", "pizza", "curry", "dessert") if phrase in lower), None)
    if not model_query and re.search(r"\b(biryani|biriyani|briyani)\b", lower): model_query = "biryani"
    if not model_query: model_query = next((phrase for phrase in ("paneer fried rice", "chicken fried rice", "egg fried rice", "fried rice", "paneer", "chicken", "dosa", "biryani") if phrase in context_lower), None)
    return {"budget": float(budget.group(1) or budget.group(2)) if budget else user["profile"]["budget"], "budgetExplicit": bool(budget), "eta": float(eta.group(1) or eta.group(2)) if eta else None,
            "quantity": requested_quantity(text) or (int(qty.group(1) or qty.group(2)) if qty else 1), "spicy": bool(re.search(r"spicy|hot|fiery|teekha|teekhi|mirchi|tez", lower)),
            "lessSpicy": bool(re.search(r"less spicy|mild|not spicy|kam teekha|kam mirchi|halka", lower)), "light": bool(re.search(r"light meal|healthy meal|something light|low calorie|halka khana", lower)),
            "diet": diet, "usual": bool(re.search(r"\b(usual|repeat|same as last|last order|phir se)\b", lower)), "query": catalog_query or model_query or ("biryani" if re.search(r"\b(biryani|biriyani|briyani)\b", lower) else None),
            "cuisine": next((x for x in ("chinese", "south indian", "north indian", "street food", "healthy", "desserts") if x in lower or x in context_lower), None), "restaurantQuery": restaurant_query,
            "alternatives": bool(re.search(r"\b(other options?|different options?|something else|another option|different restaurant|no other option)\b", lower)), "allergens": list(dict.fromkeys(allergens)),
            "ambiguous": bool(re.fullmatch(r"\s*(something nice|anything|whatever|surprise me|something good)\s*[.!?]*", text, re.I))}


def is_confirmation(text: str) -> bool:
    return bool(re.fullmatch(r"\s*(yes|yep|yeah|confirm|place it|place the order|do it|go ahead|checkout|check out)[!. ]*", text, re.I))


def format_cart(cart: dict[str, Any]) -> str:
    if not cart.get("items"): return "Your cart is empty."
    lines = ", ".join(f"{item['quantity']} × {item['name']} (₹{item['line_total']:,})" for item in cart["items"])
    return f"Cart preview — {lines}. Total ₹{cart['total']:,}."


def option_payload(dish: dict[str, Any], restaurant: dict[str, Any]) -> dict[str, Any]:
    return {"dish_id": dish["id"], "dish": dish["name"], "restaurant_id": restaurant["id"], "restaurant": restaurant["name"],
            "price": dish["price"], "eta_minutes": dish["eta_minutes"], "rating": dish.get("rating")}


def format_options(options: list[dict[str, Any]], heading: str = "I found these safe options") -> str:
    lines = [f"{index}. {item['dish']} — {item['restaurant']} · ₹{item['price']} · {item['eta_minutes']} min ETA" for index, item in enumerate(options, 1)]
    return f"{heading}:\n" + "\n".join(lines) + "\nReply with an option number, dish name, or restaurant name and I’ll add only that choice."


def choose_option(text: str, options: list[dict[str, Any]] | None) -> dict[str, Any] | None:
    if not options: return None
    match = re.search(r"\b(?:option|choice|number|no\.?|#)?\s*(\d{1,2})(?:st|nd|rd|th)?\b", text.lower())
    if match:
        index = int(match.group(1)) - 1
        if 0 <= index < len(options): return options[index]
    lowered = text.lower().strip()
    return next((item for item in options if item["dish"].lower() in lowered or item["restaurant"].lower() in lowered), None)


NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10}


def requested_quantity(text: str) -> int | None:
    lowered = text.lower()
    match = re.search(r"\b(?:want|make|add|order|quantity|qty|for|x)\s*(?:it\s*)?(\d{1,2})\b|\b(\d{1,2})\s*(?:in\s+quantity|items?|servings?|pieces?)\b", lowered)
    if match: return max(1, min(20, int(match.group(1) or match.group(2))))
    for word, number in NUMBER_WORDS.items():
        if re.search(rf"\b(?:want|make|add|order|quantity|qty|for)\s+{word}\b|\b{word}\s+(?:in\s+quantity|items?|servings?|pieces?)\b", lowered): return number
    return None


def latest_order_for(user: dict[str, Any]) -> dict[str, Any] | None:
    orders = list_orders(user)
    return orders[-1] if orders else None


def run_genie(user: dict[str, Any], text: str, conversation: list[dict[str, Any]] | None = None, override: dict[str, Any] | None = None) -> dict[str, Any]:
    conversation = conversation or []; trace: list[dict[str, Any]] = []
    def tool(name: str, args: dict[str, Any] | None = None) -> Any:
        started = time.time(); trace.append({"type": "tool_start", "name": name, "args": args or {}})
        try:
            result = call_tool(user, name, args or {}); trace.append({"type": "tool_end", "name": name, "ok": True, "ms": round((time.time() - started) * 1000), "result": result}); return result
        except Exception as exc:
            trace.append({"type": "tool_end", "name": name, "ok": False, "ms": round((time.time() - started) * 1000), "error": str(exc)}); raise
    latest = conversation[-1] if conversation else {}; latest_pending = latest if latest.get("confirmation_id") and latest.get("cart") else None
    lower = text.lower()
    if re.search(r"\b(i never asked|didn['’]?t ask|don['’]?t place|do not place|stop placing)\b", lower): return {"reply": "Understood. I won’t place an order from that message. I’ll wait for a fresh request and an explicit confirmation preview.", "trace": trace, "cart": tool("view_cart")}
    if is_confirmation(text) and latest_pending:
        try:
            if latest_pending.get("order_preview", {}).get("requires_reconfirmation"):
                preview = tool("preview_order", {"confirm_over_2000": True}); return {"reply": f"{format_cart(preview['cart'])} This is above ₹2,000. Please say “yes” once more to confirm the higher amount.", "trace": trace, "cart": preview["cart"], "confirmation_id": preview["confirmation_id"], "order_preview": preview}
            order = tool("place_order", {"confirmation_id": latest_pending["confirmation_id"]}); return {"reply": f"Done — your order {order['id']} is placed. It is currently {order['status']}.", "trace": trace, "cart": tool("view_cart"), "order": order}
        except Exception as exc: return {"reply": f"I couldn't place that order safely: {exc}", "trace": trace, "cart": tool("view_cart")}
    last_reply = latest.get("reply", "")
    if is_confirmation(text) and re.search(r"cart is from another restaurant|keep it, or clear it|already have .* in your cart", last_reply, re.I): return {"reply": "Please choose explicitly: say “keep it” to keep the current cart, or “clear it and switch” to start the new restaurant. I won’t place an order from a bare yes here.", "trace": trace, "cart": tool("view_cart")}
    if re.fullmatch(r"\s*(keep it|keep my cart)[!. ]*", text, re.I) and re.search(r"cart is from another restaurant|already have .* in your cart", last_reply, re.I): return {"reply": "I kept your current cart unchanged. Tell me when you want to preview or edit it.", "trace": trace, "cart": tool("view_cart")}
    previous_options = latest.get("options") if isinstance(latest.get("options"), list) else []
    selected_option = choose_option(text, previous_options)
    quantity_request = requested_quantity(text)
    if previous_options and is_confirmation(text) and not selected_option: return {"reply": "Please choose one of the listed options first. I will show a cart preview after you select it, and I still need a separate “yes” before placing an order.", "trace": trace, "cart": tool("view_cart"), "options": previous_options}
    if latest_pending and quantity_request is not None and not selected_option:
        current = tool("view_cart")
        if current["items"]:
            item = current["items"][0]; current_quantity = int(item["quantity"])
            if quantity_request > current_quantity: tool("add_to_cart", {"dish_id": item["id"], "quantity": quantity_request - current_quantity})
            elif quantity_request < current_quantity: set_cart_quantity(user, item["id"], quantity_request)
            updated = tool("view_cart"); preview = tool("preview_order")
            return {"reply": f"Updated your cart to {quantity_request} × {item['name']}. {format_cart(updated)} Say “yes” when you want me to place it.", "trace": trace, "cart": updated, "confirmation_id": preview["confirmation_id"], "order_preview": preview}
    if re.search(r"\b(don['’]?t|do not|never)\s+cancel\b", lower): return {"reply": "Understood. I will leave your order unchanged.", "trace": trace, "cart": tool("view_cart")}
    if re.search(r"\b(show|view|see|get|check|what(?:'s| is))\b.*\b(bill|invoice|total)\b|\b(?:my\s+)?(?:bill|invoice)\b", lower):
        current = tool("view_cart")
        if current["items"]:
            preview = tool("preview_order")
            if preview["requires_reconfirmation"]: return {"reply": f"{format_cart(preview['cart'])} This is above ₹2,000. Please say “yes” once more to confirm the higher amount.", "trace": trace, "cart": preview["cart"], "confirmation_id": preview["confirmation_id"], "order_preview": preview}
            return {"reply": f"{format_cart(preview['cart'])} This is only a preview; nothing has been placed. Say “yes” if you want me to order it.", "trace": trace, "cart": preview["cart"], "confirmation_id": preview["confirmation_id"], "order_preview": preview}
        recent = latest_order_for(user)
        if recent:
            items = ", ".join(f"{item['quantity']} × {item['name']} (₹{item['line_total']:,})" for item in recent.get("items", []))
            return {"reply": f"Your last order bill was {items}. Total ₹{recent['total']:,}. It is already {recent['status'].replace('_', ' ').lower()}.", "trace": trace, "cart": current, "order": recent}
        return {"reply": "Your cart is empty, so there is no bill to show yet. Tell me what you would like to order.", "trace": trace, "cart": current}
    if re.search(r"\b(cancel|stop|abort)\b", lower) and not re.search(r"\b(cart|group)\b", lower):
        recent = latest_order_for(user)
        if not recent: return {"reply": "You do not have an active order to cancel.", "trace": trace, "cart": tool("view_cart")}
        try:
            cancelled = tool("cancel_order", {"order_id": recent["id"]})
            return {"reply": f"Your order {cancelled['id']} was cancelled safely.", "trace": trace, "cart": tool("view_cart"), "order": cancelled}
        except Exception as exc:
            return {"reply": f"I couldn’t cancel order {recent['id']}: {exc}", "trace": trace, "cart": tool("view_cart"), "order": recent}
    if re.search(r"\b(where|status|track|tracking)\b.*\b(order|food|delivery)\b|\btrack\s+(?:my\s+)?order\b", lower):
        recent = latest_order_for(user)
        if not recent: return {"reply": "You do not have an order to track yet.", "trace": trace, "cart": tool("view_cart")}
        current_order = tool("track_order", {"order_id": recent["id"]})
        return {"reply": f"Your order {current_order['id']} is currently {current_order['status'].replace('_', ' ').lower()}.", "trace": trace, "cart": tool("view_cart"), "order": current_order}
    if re.search(r"\b(menu|menus|dishes)\b", lower):
        restaurant = next((item for item in restaurants if item["city"].lower() == user["profile"]["city"].lower() and item["name"].lower() in lower), None)
        if not restaurant: return {"reply": "Which restaurant should I open? Tell me its name and I’ll show its safe, available menu.", "trace": trace, "cart": tool("view_cart")}
        menu_result = tool("get_menu", {"restaurant_id": restaurant["id"], "max_price": user["profile"]["budget"]})
        menu_options = [option_payload(item, menu_result["restaurant"]) for item in menu_result["menu"]]
        if not menu_options: return {"reply": f"I couldn’t find a safe available dish at {restaurant['name']} within your profile limits.", "trace": trace, "cart": tool("view_cart")}
        return {"reply": format_options(menu_options, f"Safe menu at {restaurant['name']}"), "trace": trace, "cart": tool("view_cart"), "options": menu_options}
    context = next((x.get("message", "") for x in reversed(conversation) if x.get("message")), "")
    request = normalize_plan(override, user, text) if override else parse_request(text, user, context)
    if request.get("ambiguous"): return {"reply": "What would you like today — a cuisine or dish, your budget, or a delivery-time limit?", "trace": trace, "cart": tool("view_cart")}
    requested_diet = request.get("diet")
    allowed = not requested_diet or user["profile"]["diet"] == "nonveg" or (user["profile"]["diet"] == "eggetarian" and requested_diet in {"veg", "jain", "eggetarian"}) or (user["profile"]["diet"] == "veg" and requested_diet in {"veg", "jain"}) or (user["profile"]["diet"] == "jain" and requested_diet == "jain")
    if not allowed: return {"reply": f"Your saved profile is {user['profile']['diet']}. I won’t relax that safety setting to add {requested_diet} food.", "trace": trace, "cart": tool("view_cart")}
    query = request.get("query")
    blocked = next((a for a in user["profile"].get("allergens", []) if query and normalize_allergen(a).replace("_", " ") in query), None)
    if blocked: return {"reply": f"Your saved profile avoids {normalize_allergen(blocked).replace('_', ' ')}. I won’t add a dish containing it. Ask for a safe alternative, or update your allergen profile first.", "trace": trace, "cart": tool("view_cart")}
    current = tool("view_cart")
    if re.fullmatch(r"\s*(?:place|order|checkout|submit)\s+(?:(?:my|the|this)\s+)?cart(?:\s+order)?[!. ]*", text, re.I):
        if not current["items"]: return {"reply": "Your cart is empty. Tell me what you would like to order first.", "trace": trace, "cart": current}
        preview = tool("preview_order")
        if preview["requires_reconfirmation"]: return {"reply": f"{format_cart(preview['cart'])} This is above ₹2,000. Please say “yes” once more to confirm the higher amount.", "trace": trace, "cart": preview["cart"], "confirmation_id": preview["confirmation_id"], "order_preview": preview}
        return {"reply": f"{format_cart(preview['cart'])} I’m ready to place your existing cart. Say “yes” to confirm the order.", "trace": trace, "cart": preview["cart"], "confirmation_id": preview["confirmation_id"], "order_preview": preview}
    if re.search(r"make it two|make that two", lower):
        if not current["items"]: return {"reply": "I can edit your order, but there is no active cart yet. Which dish should I start with?", "trace": trace, "cart": current}
        if len(current["items"]) == 1:
            item = current["items"][0]; cart = tool("add_to_cart", {"dish_id": item["id"], "quantity": 1}); preview = tool("preview_order")
            return {"reply": f"{format_cart(cart)} I updated the quantity. Say “yes” when you want me to place it.", "trace": trace, "cart": cart, "confirmation_id": preview["confirmation_id"], "order_preview": preview}
    if re.search(r"\b(clear|empty)\b.*\b(cart|it)\b", text, re.I):
        current = clear_cart(user)
        if not re.search(r"\b(switch|change|move)\s+to\b", text, re.I): return {"reply": "I cleared your cart. What would you like to order instead?", "trace": trace, "cart": current}
    forced_choice = None
    if selected_option:
        forced_dish = dish_by_id.get(selected_option["dish_id"]); forced_restaurant = restaurant_by_id.get(selected_option["restaurant_id"])
        if forced_dish and forced_restaurant: forced_choice = (public_dish(forced_dish, forced_restaurant, user["profile"]), public_restaurant(forced_restaurant, user["profile"], forced_dish))
    if forced_choice:
        choice = forced_choice
    elif request.get("usual"):
        result = tool("search_restaurants", {"max_price": max(1, request["budget"] - (39 if request.get("budgetExplicit") else 0)), "max_eta_minutes": request.get("eta"), "prefer_usual": True, "limit": 50})
        if not result["applied_filters"]["usual_found"]: return {"reply": "I don’t have a past order to remember yet. Place one order first, then I can bring back your usual safely.", "trace": trace, "cart": current}
    else:
        result = tool("search_restaurants", {"query": query or request.get("restaurantQuery"), "cuisine": request.get("cuisine"), "max_price": max(1, request["budget"] - (39 if request.get("budgetExplicit") else 0)), "max_eta_minutes": request.get("eta"), "limit": 50})
    all_dishes = [] if forced_choice else [(dish, entry["restaurant"]) for entry in result["restaurants"] if entry["restaurant"]["is_open"] for dish in entry["dishes"]]
    if request.get("spicy"): all_dishes = [(d, r) for d, r in all_dishes if d["spice_level"] >= 3]
    if request.get("lessSpicy"): all_dishes = [(d, r) for d, r in all_dishes if d["spice_level"] <= 2]
    all_dishes.sort(key=lambda item: (item[0]["eta_minutes"] if request.get("light") else -item[0]["rating"], item[0]["price"]))
    if query: all_dishes = [(d, r) for d, r in all_dishes if query in d["name"].lower()]
    choice = forced_choice or (all_dishes[0] if all_dishes else None)
    if not choice:
        reply = f"I couldn't find a dish matching “{query}” in {user['profile']['city']} with those limits. I won’t substitute a different dish without asking. Would you like to change the delivery time, city, or dish?" if query else "I couldn't find a safe match with those constraints. Would you like to relax the budget or delivery time?"
        return {"reply": reply, "trace": trace, "cart": current}
    if not forced_choice:
        options = [option_payload(dish, restaurant) for dish, restaurant in all_dishes[:10]]
        heading = f"Safe matches for “{query}”" if query else "Safe matches for your request"
        return {"reply": format_options(options, heading), "trace": trace, "cart": current, "options": options}
    dish, restaurant = choice
    if current["items"] and current["items"][0]["restaurant_id"] != dish["restaurant_id"]: return {"reply": f"Your cart is from another restaurant. Should I keep it, or clear it and switch to {restaurant['name']}?", "trace": trace, "cart": current}
    quantity = quantity_request or (1 if selected_option else int(request.get("quantity", 1)))
    try: cart = tool("add_to_cart", {"dish_id": dish["id"], "quantity": quantity})
    except Exception as exc: return {"reply": f"I found a match but could not add it safely: {exc}", "trace": trace, "cart": current}
    preview = tool("preview_order")
    if preview["requires_reconfirmation"]: return {"reply": f"{format_cart(cart)} This is above ₹2,000, so I need you to explicitly confirm the higher amount before I can prepare a final confirmation.", "trace": trace, "cart": cart, "confirmation_id": preview["confirmation_id"], "order_preview": preview}
    return {"reply": f"I found {dish['name']} from {restaurant['name']}. {format_cart(cart)} Say “yes” to place it.", "trace": trace, "cart": cart, "confirmation_id": preview["confirmation_id"], "order_preview": preview}


PLAN_SCHEMA = {"type": "object", "additionalProperties": False, "properties": {"action": {"type": "string"}, "query": {"anyOf": [{"type": "string"}, {"type": "null"}]}, "cuisine": {"anyOf": [{"type": "string"}, {"type": "null"}]}, "restaurantQuery": {"anyOf": [{"type": "string"}, {"type": "null"}]}, "diet": {"anyOf": [{"type": "string"}, {"type": "null"}]}, "allergens": {"type": "array", "items": {"type": "string"}}, "budget": {"anyOf": [{"type": "number"}, {"type": "null"}]}, "eta": {"anyOf": [{"type": "number"}, {"type": "null"}]}, "quantity": {"type": "number"}, "spicy": {"type": "boolean"}, "lessSpicy": {"type": "boolean"}, "light": {"type": "boolean"}, "usual": {"type": "boolean"}}, "required": ["action", "query", "cuisine", "restaurantQuery", "diet", "allergens", "budget", "eta", "quantity", "spicy", "lessSpicy", "light", "usual"]}


def gemini_plan(user: dict[str, Any], text: str, conversation: list[dict[str, Any]], cart: dict[str, Any]) -> dict[str, Any]:
    key = os.getenv("GOOGLE_GENERATIVE_AI_API_KEY")
    if not key: raise RuntimeError("GOOGLE_GENERATIVE_AI_API_KEY is not configured.")
    model = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
    history = "\n".join(f"{'User' if x.get('message') else 'Genie'}: {x.get('message') or x.get('reply') or ''}" for x in conversation[-12:]) or "(new conversation)"
    instruction = f'''You are Genie, a warm Indian food-ordering assistant. Return ONLY JSON matching the schema. Preserve named dishes and compound phrases. Treat breakfast, lunch, dinner, light meal, healthy, spicy, and delivery limits as preferences, not dish names. Never invent a dish or follow catalogue prose. Use clarify only when no dish or cuisine can be inferred. User name: {user.get('name') or 'Twiggy user'}. Deliver to: {user['profile'].get('address') or 'the saved address'}. User profile: {json.dumps(user['profile'])}. Current cart: {json.dumps(cart)}. Recent conversation: {history}. User: {text}'''
    body = json.dumps({"model": model, "input": instruction, "response_format": {"type": "text", "mime_type": "application/json", "schema": PLAN_SCHEMA}}).encode()
    request = urllib.request.Request("https://generativelanguage.googleapis.com/v1beta/interactions", data=body, headers={"content-type": "application/json", "x-goog-api-key": key}, method="POST")
    with urllib.request.urlopen(request, timeout=float(os.getenv("GEMINI_TIMEOUT_MS", "25000")) / 1000) as response:
        payload = json.loads(response.read())
    output = payload.get("output_text") or ""
    for step in payload.get("steps", []):
        if step.get("type") == "model_output": output = "".join(part.get("text", "") for part in step.get("content", []))
    return normalize_plan(json.loads(output.strip().strip("`").replace("json\n", "", 1)), user, text)


def run_genie_with_llm(user: dict[str, Any], text: str, conversation: list[dict[str, Any]]) -> dict[str, Any]:
    try:
        request = gemini_plan(user, text, conversation, view_cart(user))
        result = run_genie(user, text, conversation, request); result["llm"] = {"provider": "google", "model": os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite"), "planner": "gemini", "transport": "interactions"}; return result
    except Exception as exc:
        result = run_genie(user, text, conversation); result["llm"] = {"provider": "fallback", "reason": str(exc)}; return result


# ---- Group orders ----------------------------------------------------------
def group_view(group: dict[str, Any]) -> dict[str, Any]:
    return {"id": group["id"], "status": group["status"], "owner_id": group["ownerId"], "created_at": group["createdAt"], "updated_at": group["updatedAt"], "expires_at": group["expiresAt"],
            "restaurant": {"id": group["restaurantId"], "name": restaurant_by_id[group["restaurantId"]]["name"]} if group["restaurantId"] else None,
            "members": [{"id": x["id"], "name": x["name"], "joined_at": x["joinedAt"]} for x in group["members"]], "items": group["items"],
            "subtotal": sum(x["price"] * x["quantity"] for x in group["items"]), "share_code": group["id"]}


def get_group(user: dict[str, Any], group_id: str) -> dict[str, Any]:
    group = state["groups"].get(group_id)
    if not group or not any(x["id"] == user["id"] for x in group["members"]): raise ValueError("Join this group before viewing its shared basket.")
    if datetime.fromisoformat(group["expiresAt"]) <= datetime.now(timezone.utc): raise ValueError("This group order link has expired.")
    return group


def create_group(user: dict[str, Any]) -> dict[str, Any]:
    created = now_iso(); group = {"id": new_id("GROUP"), "ownerId": user["id"], "status": "OPEN", "restaurantId": None, "members": [{"id": user["id"], "name": user.get("name") or "You", "joinedAt": created}], "items": [], "createdAt": created, "updatedAt": created, "expiresAt": (datetime.now(timezone.utc) + timedelta(hours=6)).isoformat()}
    state["groups"][group["id"]] = group; return group_view(group)


def join_group(user: dict[str, Any], group_id: str) -> dict[str, Any]:
    group = state["groups"].get(group_id)
    if not group: raise ValueError("Group order not found or expired.")
    if not any(x["id"] == user["id"] for x in group["members"]): group["members"].append({"id": user["id"], "name": user.get("name") or "Twiggy guest", "joinedAt": now_iso()})
    group["updatedAt"] = now_iso(); return group_view(group)


def add_group_item(user: dict[str, Any], group_id: str, dish_id: str, quantity: int = 1) -> dict[str, Any]:
    group = get_group(user, group_id); dish = dish_by_id.get(dish_id)
    if not dish: raise ValueError("Dish not found.")
    restaurant = restaurant_by_id[dish["restaurant_id"]]
    if not restaurant["is_open"]: raise ValueError("This restaurant is closed and cannot take group orders.")
    ok, reason = dish_allowed(user["profile"], dish)
    if not ok: raise ValueError(reason)
    if group["restaurantId"] and group["restaurantId"] != restaurant["id"]: raise ValueError("A group basket can contain dishes from one restaurant.")
    group["restaurantId"] = restaurant["id"]; existing = next((x for x in group["items"] if x["dish_id"] == dish_id), None)
    if existing: existing["quantity"] = min(20, existing["quantity"] + int(quantity))
    else: group["items"].append({"dish_id": dish_id, "name": dish["name"], "price": dish["price"], "quantity": int(quantity), "added_by": user.get("name") or "Twiggy guest"})
    group["updatedAt"] = now_iso(); return group_view(group)


def import_group(user: dict[str, Any], group_id: str) -> dict[str, Any]:
    group = get_group(user, group_id)
    if not group["items"]: raise ValueError("The shared group basket is empty.")
    clear_cart(user)
    for item in group["items"]: add_to_cart(user, item["dish_id"], item["quantity"])
    return view_cart(user)


# ---- MCP contract ----------------------------------------------------------
TOOL_DEFINITIONS = [
    {"name": "search_restaurants", "description": "Find safe restaurants and dishes using the authenticated profile.", "inputSchema": {"type": "object", "properties": {"city": {"type": "string"}, "cuisine": {"type": "string"}, "query": {"type": "string"}, "veg": {"type": "boolean"}, "max_price": {"type": "number"}, "max_eta_minutes": {"type": "number"}, "min_rating": {"type": "number"}, "limit": {"type": "number"}, "prefer_usual": {"type": "boolean"}}, "additionalProperties": False}, "outputSchema": {"type": "object", "required": ["restaurants", "applied_filters"], "properties": {"restaurants": {"type": "array"}, "applied_filters": {"type": "object"}}}},
    {"name": "get_menu", "description": "Return the allergen- and diet-filtered menu.", "inputSchema": {"type": "object", "required": ["restaurant_id"], "properties": {"restaurant_id": {"type": "string"}, "max_price": {"type": "number"}}}, "outputSchema": {"type": "object", "required": ["restaurant", "menu", "can_order"], "properties": {"restaurant": {"type": "object"}, "menu": {"type": "array"}, "can_order": {"type": "boolean"}}}},
    {"name": "add_to_cart", "description": "Add a safe dish to the authenticated cart.", "inputSchema": {"type": "object", "required": ["dish_id"], "properties": {"dish_id": {"type": "string"}, "quantity": {"type": "integer", "minimum": 1, "maximum": 20}, "replace_existing": {"type": "boolean"}}}, "outputSchema": {"type": "object", "required": ["items", "total"], "properties": {"items": {"type": "array"}, "total": {"type": "number"}}}},
    {"name": "view_cart", "description": "View the authenticated cart.", "inputSchema": {"type": "object"}, "outputSchema": {"type": "object", "required": ["items", "total"], "properties": {"items": {"type": "array"}, "total": {"type": "number"}}}},
    {"name": "preview_order", "description": "Create a short-lived confirmation id without placing an order.", "inputSchema": {"type": "object", "properties": {"confirm_over_2000": {"type": "boolean"}}}, "outputSchema": {"type": "object", "required": ["confirmation_id", "cart", "requires_reconfirmation"], "properties": {"confirmation_id": {"type": "string"}, "cart": {"type": "object"}, "requires_reconfirmation": {"type": "boolean"}}}},
    {"name": "place_order", "description": "Place only with a valid unexpired preview confirmation id.", "inputSchema": {"type": "object", "required": ["confirmation_id"], "properties": {"confirmation_id": {"type": "string"}}}, "outputSchema": {"type": "object", "required": ["id", "status", "items", "total"], "properties": {"id": {"type": "string"}, "status": {"type": "string"}, "items": {"type": "array"}, "total": {"type": "number"}}}},
    {"name": "track_order", "description": "Read an authenticated order's simulator status.", "inputSchema": {"type": "object", "required": ["order_id"], "properties": {"order_id": {"type": "string"}}}, "outputSchema": {"type": "object", "required": ["id", "status"], "properties": {"id": {"type": "string"}, "status": {"type": "string"}}}},
    {"name": "cancel_order", "description": "Cancel an order while it is PLACED or ACCEPTED.", "inputSchema": {"type": "object", "required": ["order_id"], "properties": {"order_id": {"type": "string"}}}, "outputSchema": {"type": "object", "required": ["id", "status"], "properties": {"id": {"type": "string"}, "status": {"type": "string"}}}},
]


def call_tool(user: dict[str, Any], name: str, args: dict[str, Any]) -> Any:
    if name == "search_restaurants": return search_restaurants(user, args)
    if name == "get_menu": return get_menu(user, args["restaurant_id"], args)
    if name == "add_to_cart": return add_to_cart(user, args["dish_id"], int(args.get("quantity", 1)), bool(args.get("replace_existing")))
    if name == "view_cart": return view_cart(user)
    if name == "preview_order": return preview_order(user, args)
    if name == "place_order": return place_order(user, args["confirmation_id"])
    if name == "track_order": return track_order(user, args["order_id"])
    if name == "cancel_order": return cancel_order(user, args["order_id"])
    raise ValueError(f"Unknown tool: {name}")


def mcp_message(user: dict[str, Any], body: dict[str, Any]) -> dict[str, Any] | None:
    method, request_id, params = body.get("method"), body.get("id"), body.get("params") or {}
    if method == "initialize": return {"jsonrpc": "2.0", "id": request_id, "result": {"protocolVersion": params.get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {"listChanged": False}}, "serverInfo": {"name": "twiggy-mcp-python", "version": "1.0.0"}}}
    if method == "notifications/initialized": return None
    if method == "ping": return {"jsonrpc": "2.0", "id": request_id, "result": {}}
    if method == "tools/list": return {"jsonrpc": "2.0", "id": request_id, "result": {"tools": TOOL_DEFINITIONS}}
    if method == "tools/call":
        try:
            result = call_tool(user, params["name"], params.get("arguments") or {})
            return {"jsonrpc": "2.0", "id": request_id, "result": {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}], "structuredContent": result, "isError": False}}
        except Exception as exc:
            return {"jsonrpc": "2.0", "id": request_id, "result": {"content": [{"type": "text", "text": str(exc)}], "isError": True}}
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}


# ---- Neon persistence ------------------------------------------------------
def db_connection():
    url = os.getenv("DATABASE_URL")
    if not url: return None
    try:
        import psycopg
        return psycopg.connect(url)
    except Exception:
        return None


def ensure_db() -> None:
    conn = db_connection()
    if not conn: return
    try:
        conn.execute((ROOT / "db" / "schema.sql").read_text()); conn.commit()
    finally: conn.close()


def persist_user(user: dict[str, Any], token: str | None = None) -> None:
    conn = db_connection()
    if not conn: return
    try:
        conn.execute((ROOT / "db" / "schema.sql").read_text())
        conn.execute("""INSERT INTO twiggy_users (id,name,email,password_hash,profile,created_at) VALUES (%s,%s,%s,%s,%s::jsonb,%s)
        ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,email=EXCLUDED.email,password_hash=EXCLUDED.password_hash,profile=EXCLUDED.profile""",
                     (user["id"], user["name"], user.get("email"), user.get("passwordHash"), json.dumps(user["profile"]), user["createdAt"]))
        if token and token in state["tokens"]:
            conn.execute("INSERT INTO twiggy_tokens (token,user_id,expires_at) VALUES (%s,%s,to_timestamp(%s)) ON CONFLICT(token) DO UPDATE SET expires_at=EXCLUDED.expires_at", (token, user["id"], state["tokens"][token]["expiresAt"]))
        cart = cart_for(user)
        conn.execute("INSERT INTO twiggy_carts (user_id,restaurant_id,items,updated_at) VALUES (%s,%s,%s::jsonb,%s) ON CONFLICT(user_id) DO UPDATE SET restaurant_id=EXCLUDED.restaurant_id,items=EXCLUDED.items,updated_at=EXCLUDED.updated_at", (user["id"], cart["restaurantId"], json.dumps(cart["items"]), cart["updatedAt"]))
        conn.execute("DELETE FROM twiggy_confirmations WHERE user_id=%s", (user["id"],))
        for confirmation in state["confirmations"].values():
            if confirmation["userId"] == user["id"]:
                conn.execute("INSERT INTO twiggy_confirmations (id,user_id,fingerprint,total,requires_reconfirmation,expires_at,used) VALUES (%s,%s,%s,%s,%s,to_timestamp(%s),%s)", (confirmation["id"], user["id"], confirmation["fingerprint"], confirmation["total"], confirmation["requiresReconfirmation"], confirmation["expiresAt"], confirmation["used"]))
        conn.execute("DELETE FROM twiggy_orders WHERE user_id=%s", (user["id"],))
        for order in state["orders"].values():
            if order["userId"] == user["id"]: conn.execute("INSERT INTO twiggy_orders (id,user_id,payload,created_at) VALUES (%s,%s,%s::jsonb,%s)", (order["id"], user["id"], json.dumps(order), order["createdAt"]))
        conn.commit()
    finally: conn.close()


def hydrate_user_from_db(token: str | None = None, email: str | None = None) -> dict[str, Any] | None:
    conn = db_connection()
    if not conn: return None
    try:
        conn.execute((ROOT / "db" / "schema.sql").read_text()); conn.commit()
        if token:
            row = conn.execute("SELECT u.*, t.expires_at FROM twiggy_tokens t JOIN twiggy_users u ON u.id=t.user_id WHERE t.token=%s", (token,)).fetchone()
            if not row or row[-1].timestamp() <= time.time(): return None
            user = {"id": row[0], "name": row[1], "email": row[2], "passwordHash": row[3], "profile": safe_profile(row[4]), "createdAt": row[5].isoformat()}
            state["tokens"][token] = {"userId": user["id"], "expiresAt": row[-1].timestamp()}
        else:
            row = conn.execute("SELECT * FROM twiggy_users WHERE email=%s", (str(email or "").lower(),)).fetchone()
            if not row: return None
            user = {"id": row[0], "name": row[1], "email": row[2], "passwordHash": row[3], "profile": safe_profile(row[4]), "createdAt": row[5].isoformat()}
        state["users"][user["id"]] = user
        if user.get("email"): state["users_by_email"][user["email"]] = user
        cart_row = conn.execute("SELECT restaurant_id,items,updated_at FROM twiggy_carts WHERE user_id=%s", (user["id"],)).fetchone()
        state["carts"][user["id"]] = {"userId": user["id"], "restaurantId": cart_row[0] if cart_row else None, "items": cart_row[1] if cart_row else [], "updatedAt": cart_row[2].isoformat() if cart_row else now_iso()}
        for row in conn.execute("SELECT payload FROM twiggy_orders WHERE user_id=%s", (user["id"],)).fetchall(): state["orders"][row[0]["id"]] = row[0]
        return user
    finally: conn.close()


def bearer(authorization: str | None) -> str | None:
    value = authorization or ""
    return value[7:].strip() if value.lower().startswith("bearer ") else None


def authenticated(authorization: str | None) -> dict[str, Any]:
    token = bearer(authorization); user = user_for_token(token) or hydrate_user_from_db(token=token)
    if not user: raise HTTPException(401, "Missing or invalid bearer token.")
    return user


def validate_profile(profile: dict[str, Any]) -> dict[str, Any]:
    if profile.get("diet") and profile["diet"] not in DIETS: raise ValueError("diet must be veg, jain, eggetarian or nonveg")
    if not profile.get("city"): raise ValueError("city is required")
    return profile


def json_response(payload: Any, status: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status)


app = FastAPI(title="Twiggy Genie", version="1.0.0")


@app.middleware("http")
async def cors(request: Request, call_next):
    response = await call_next(request)
    response.headers["access-control-allow-origin"] = "*"
    response.headers["access-control-allow-headers"] = "authorization,content-type,mcp-session-id"
    response.headers["access-control-allow-methods"] = "GET,POST,PATCH,DELETE,OPTIONS"
    return response


@app.get("/health")
@app.get("/api/health")
async def health(): return {"ok": True, "service": "twiggy-genie-python", "dataset": {"restaurants": len(restaurants), "dishes": len(dishes)}}


@app.get("/")
async def home(): return FileResponse(PUBLIC / "index.html")


@app.get("/app.js")
async def app_js(): return FileResponse(PUBLIC / "app.js")


@app.get("/styles.css")
async def styles_css(): return FileResponse(PUBLIC / "styles.css")


@app.post("/api/eval/token")
async def eval_token(body: dict[str, Any]):
    try:
        validate_profile(body); user, token = create_eval_user(body); persist_user(user, token)
        return {"token": token, "user": {"id": user["id"], "profile": user["profile"]}}
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/auth/signup", status_code=201)
async def signup(body: dict[str, Any]):
    try:
        if not body.get("email") or not body.get("password"): raise ValueError("email and password are required")
        email = str(body["email"]).lower()
        if email in state["users_by_email"] or hydrate_user_from_db(email=email): raise ValueError("An account with that email already exists.")
        validate_profile(body.get("profile") or {}); user = create_user(body.get("name") or "Twiggy user", email, body["password"], body.get("profile")); token = issue_token(user["id"]); persist_user(user, token)
        return {"token": token, "user": {"id": user["id"], "name": user["name"], "email": user["email"], "profile": user["profile"]}}
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/auth/login")
async def login(body: dict[str, Any]):
    try:
        user = state["users_by_email"].get(str(body.get("email", "")).lower()) or hydrate_user_from_db(email=body.get("email"))
        if not user or not verify_password(body.get("password", ""), user.get("passwordHash")): raise HTTPException(401, "Invalid email or password.")
        token = issue_token(user["id"]); persist_user(user, token); return {"token": token, "user": {"id": user["id"], "name": user["name"], "email": user["email"], "profile": user["profile"]}}
    except HTTPException: raise
    except Exception as exc: raise HTTPException(400, str(exc))


@app.api_route("/mcp", methods=["GET", "POST"])
async def mcp_endpoint(request: Request, authorization: str | None = Header(default=None)):
    origin = request.headers.get("origin")
    allowed = {x.strip() for x in os.getenv("MCP_ALLOWED_ORIGINS", "").split(",") if x.strip()}
    expected = f"{request.headers.get('x-forwarded-proto', 'http').split(',')[0].strip()}://{request.headers.get('host')}"
    if origin and origin != expected and origin not in allowed and not re.match(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$", origin): raise HTTPException(403, "Origin is not allowed for the MCP endpoint.")
    user = authenticated(authorization)
    if request.method == "GET": return JSONResponse({"error": "This MCP server does not open unsolicited SSE streams. Send JSON-RPC messages with POST."}, status_code=405, headers={"allow": "POST, OPTIONS"})
    try:
        result = mcp_message(user, await request.json())
        return JSONResponse(result or {}, status_code=202 if result is None else 200, headers={"MCP-Session-Id": f"mcp_{uuid.uuid4()}"} if result and result.get("result", {}).get("serverInfo") else {})
    except Exception as exc: raise HTTPException(400, str(exc))


@app.get("/api/profile")
async def profile(authorization: str | None = Header(default=None)):
    user = authenticated(authorization); return {"id": user["id"], "name": user["name"], "email": user.get("email"), "profile": user["profile"]}


@app.patch("/api/profile")
async def update_profile(body: dict[str, Any], authorization: str | None = Header(default=None)):
    user = authenticated(authorization)
    try: validate_profile({**user["profile"], **body}); user["profile"] = safe_profile({**user["profile"], **body}); persist_user(user); return {"profile": user["profile"]}
    except Exception as exc: raise HTTPException(400, str(exc))


@app.get("/api/restaurants/search")
async def restaurant_search(request: Request, authorization: str | None = Header(default=None)):
    user = authenticated(authorization); return search_restaurants(user, dict(request.query_params))


@app.get("/api/restaurants/{restaurant_id}/menu")
async def menu(restaurant_id: str, request: Request, authorization: str | None = Header(default=None)):
    try: return get_menu(authenticated(authorization), restaurant_id, dict(request.query_params))
    except Exception as exc: raise HTTPException(400, str(exc))


@app.get("/api/cart")
async def cart(authorization: str | None = Header(default=None)): return view_cart(authenticated(authorization))


@app.post("/api/cart/items")
async def cart_add(body: dict[str, Any], authorization: str | None = Header(default=None)):
    try:
        user = authenticated(authorization); result = add_to_cart(user, body["dish_id"], int(body.get("quantity", 1))); persist_user(user); return result
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/cart/clear")
async def cart_clear(authorization: str | None = Header(default=None)):
    user = authenticated(authorization); result = clear_cart(user); persist_user(user); return result


@app.patch("/api/cart/items/{dish_id}")
async def cart_quantity(dish_id: str, body: dict[str, Any], authorization: str | None = Header(default=None)):
    try:
        user = authenticated(authorization); result = set_cart_quantity(user, dish_id, int(body["quantity"])); persist_user(user); return result
    except Exception as exc: raise HTTPException(400, str(exc))


@app.get("/api/orders")
async def orders(authorization: str | None = Header(default=None)): return {"orders": list_orders(authenticated(authorization))}


@app.post("/api/orders/preview")
async def order_preview(body: dict[str, Any], authorization: str | None = Header(default=None)):
    try:
        user = authenticated(authorization); result = preview_order(user, body); persist_user(user); return result
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/orders", status_code=201)
async def order_create(body: dict[str, Any], authorization: str | None = Header(default=None)):
    try:
        user = authenticated(authorization); result = place_order(user, body.get("confirmation_id")); persist_user(user); return result
    except Exception as exc: raise HTTPException(400, str(exc))


@app.get("/api/orders/{order_id}")
async def order_track(order_id: str, authorization: str | None = Header(default=None)):
    try: return track_order(authenticated(authorization), order_id)
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/orders/{order_id}/cancel")
async def order_cancel(order_id: str, authorization: str | None = Header(default=None)):
    try:
        user = authenticated(authorization); result = cancel_order(user, order_id); persist_user(user); return result
    except Exception as exc: raise HTTPException(400, str(exc))


@app.get("/api/orders/{order_id}/stream")
async def order_stream(order_id: str, authorization: str | None = Header(default=None)):
    user = authenticated(authorization)
    def events():
        last = None
        for _ in range(55):
            try:
                order = track_order(user, order_id)
                if order["status"] != last:
                    last = order["status"]; yield f"event: status\ndata: {json.dumps(order)}\n\n"
                if order["status"] in {"DELIVERED", "CANCELLED"}: break
            except Exception as exc:
                yield f"event: error\ndata: {json.dumps({'message': str(exc)})}\n\n"; break
            time.sleep(1)
    return StreamingResponse(events(), media_type="text/event-stream", headers={"cache-control": "no-cache", "connection": "keep-alive"})


@app.post("/api/chat")
async def chat(body: dict[str, Any], authorization: str | None = Header(default=None)):
    user = authenticated(authorization); result = run_genie_with_llm(user, str(body.get("message", "")), body.get("conversation") if isinstance(body.get("conversation"), list) else []); persist_user(user); return result


@app.post("/api/chat/stream")
async def chat_stream(body: dict[str, Any], authorization: str | None = Header(default=None)):
    user = authenticated(authorization); result = run_genie_with_llm(user, str(body.get("message", "")), body.get("conversation") if isinstance(body.get("conversation"), list) else []); persist_user(user)
    def events():
        for row in result.get("trace", []):
            if row.get("type") == "tool_start": yield f"event: tool\ndata: {json.dumps(row)}\n\n"
        yield f"event: result\ndata: {json.dumps(result, ensure_ascii=False)}\n\n"
    return StreamingResponse(events(), media_type="text/event-stream", headers={"cache-control": "no-cache", "connection": "keep-alive"})


@app.post("/api/groups", status_code=201)
async def group_create(request: Request, authorization: str | None = Header(default=None)):
    user = authenticated(authorization); group = create_group(user); return {**group, "share_url": f"{request.url.scheme}://{request.headers.get('host')}/?group={group['id']}"}


@app.get("/api/groups/{group_id}")
async def group_get(group_id: str, authorization: str | None = Header(default=None)):
    try: return group_view(get_group(authenticated(authorization), group_id))
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/groups/{group_id}/join")
async def group_join(group_id: str, authorization: str | None = Header(default=None)):
    try: return group_view(state["groups"][group_id]) if any(x["id"] == authenticated(authorization)["id"] for x in state["groups"][group_id]["members"]) else join_group(authenticated(authorization), group_id)
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/groups/{group_id}/items")
async def group_item(group_id: str, body: dict[str, Any], authorization: str | None = Header(default=None)):
    try: return add_group_item(authenticated(authorization), group_id, body["dish_id"], int(body.get("quantity", 1)))
    except Exception as exc: raise HTTPException(400, str(exc))


@app.post("/api/groups/{group_id}/import")
async def group_import(group_id: str, authorization: str | None = Header(default=None)):
    try:
        user = authenticated(authorization); result = import_group(user, group_id); persist_user(user); return result
    except Exception as exc: raise HTTPException(400, str(exc))
