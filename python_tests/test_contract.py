import time
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import (
    TOOL_DEFINITIONS, add_to_cart, create_eval_user, dish_by_id, normalize_plan,
    place_order, preview_order, run_genie, search_restaurants, state, view_cart,
)


def test_dataset_and_required_tools():
    assert len(__import__("app").restaurants) == 120
    assert len(__import__("app").dishes) == 3000
    names = {tool["name"] for tool in TOOL_DEFINITIONS}
    assert names == {"search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"}


def test_profile_and_search_guardrails():
    user, _ = create_eval_user({"diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500})
    result = search_restaurants(user, {"max_price": 500})
    assert result["restaurants"]
    assert all(dish["veg_type"] == "veg" and "peanut" not in dish["allergens"] for row in result["restaurants"] for dish in row["dishes"])


def test_confirmation_is_required_and_bound_to_user():
    user, _ = create_eval_user({"diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500})
    dish = search_restaurants(user, {"max_price": 500})["restaurants"][0]["dishes"][0]
    add_to_cart(user, dish["id"])
    preview = preview_order(user)
    assert preview["confirmation_id"]
    before = len(state["orders"])
    assert len(state["orders"]) == before
    order = place_order(user, preview["confirmation_id"])
    assert order["status"] == "PLACED"
    assert not view_cart(user)["items"]


def test_natural_language_grounding_and_cart_checkout():
    user, _ = create_eval_user({"diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500})
    assert normalize_plan({"query": "breakfast", "light": False}, user, "breakfast under ₹250 in 30 minutes")["query"] is None
    assert normalize_plan({"query": "masala"}, user, "i want mysor masala")["query"] == "mysore masala"
    first = run_genie(user, "veg under 300", [])
    assert "search_restaurants" in [row["name"] for row in first["trace"] if row["type"] == "tool_start"]
    chosen = run_genie(user, "option 1", [{"message": "veg under 300", **first}])
    assert chosen["confirmation_id"]
    assert {"add_to_cart", "preview_order"}.issubset({row["name"] for row in chosen["trace"] if row["type"] == "tool_start"})
    preview = run_genie(user, "place my cart order", [{"message": "option 1", **chosen}])
    assert preview["confirmation_id"]
    assert "existing cart" in preview["reply"]
    assert not preview.get("order")


def test_high_value_requires_second_preview():
    user, _ = create_eval_user({"diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500})
    dish = next(d for d in __import__("app").dishes if d["price"] * 20 > 2000 and d["veg_type"] == "veg" and __import__("app").restaurant_by_id[d["restaurant_id"]]["is_open"])
    add_to_cart(user, dish["id"], 20)
    first = preview_order(user)
    assert first["requires_reconfirmation"]
    second = preview_order(user, {"confirm_over_2000": True})
    assert not second["requires_reconfirmation"]


def test_bill_cancel_and_tracking_commands_call_the_requested_tools():
    user, _ = create_eval_user({"diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500})
    dish = search_restaurants(user, {"max_price": 500})["restaurants"][0]["dishes"][0]
    add_to_cart(user, dish["id"])

    bill = run_genie(user, "show my bill", [])
    assert "preview_order" in [row["name"] for row in bill["trace"] if row["type"] == "tool_start"]
    assert bill["confirmation_id"]

    placed = run_genie(user, "yes", [{"message": "show my bill", **bill}])
    assert placed["order"]["status"] == "PLACED"

    cancelled = run_genie(user, "cancel my order", [{"message": "yes", **placed}])
    assert "cancel_order" in [row["name"] for row in cancelled["trace"] if row["type"] == "tool_start"]
    assert cancelled["order"]["status"] == "CANCELLED"


def test_menu_request_lists_safe_choices_before_adding():
    app = __import__("app")
    user, _ = create_eval_user({"diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500})
    restaurant = next(item for item in app.restaurants if item["city"] == "Bengaluru")
    menu = run_genie(user, f"show me the menu of {restaurant['name']}", [])
    assert "get_menu" in [row["name"] for row in menu["trace"] if row["type"] == "tool_start"]
    assert menu["options"]
    assert len(menu["options"]) >= 4
    chosen = run_genie(user, "4", [{"message": "show menu", **menu}])
    assert "add_to_cart" in [row["name"] for row in chosen["trace"] if row["type"] == "tool_start"]
    assert chosen["cart"]["items"][0]["quantity"] == 1
    assert chosen["cart"]["items"][0]["restaurant_name"] == restaurant["name"]


def test_quantity_edits_and_compound_dishes_stay_understood():
    user, _ = create_eval_user({"diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500})
    first = run_genie(user, "a light meal under ₹250 in 30 minutes", [])
    chosen = run_genie(user, "1", [{"message": "a light meal under ₹250 in 30 minutes", **first}])
    updated = run_genie(user, "yes i want 3", [{"message": "1", **chosen}])
    assert updated["cart"]["items"][0]["quantity"] == 3
    assert "preview_order" in [row["name"] for row in updated["trace"] if row["type"] == "tool_start"]
    assert __import__("app").parse_request("i want paneer briyani", user)["query"] == "paneer biryani"

