import test from "node:test";
import assert from "node:assert/strict";
import { createEvalUser, createUser, dishes, restaurantById, restaurants, state, verifyPassword } from "../src/store.js";
import { addToCart, getMenu, placeOrder, previewOrder, searchRestaurants } from "../src/commerce.js";
import { runGenie } from "../src/agent.js";
import { callTool, TOOL_DEFINITIONS } from "../src/mcp.js";
import { addGroupItem, createGroup, importGroupToCart, joinGroup } from "../src/groups.js";
import { normalizePlan } from "../src/llm.js";
test("search results obey the authenticated diet and allergy profile",()=>{const {user}=createEvalUser({diet:"veg",allergens:["peanut"],city:"Bengaluru",budget:500});const result=searchRestaurants(user,{max_price:500});assert.ok(result.restaurants.length>0);for(const rr of result.restaurants)for(const dish of rr.dishes){assert.equal(dish.veg_type,"veg");assert.equal(dish.allergens.includes("peanut"),false)}});
test("place_order rejects missing and mismatched confirmation ids",()=>{const first=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:500});const found=searchRestaurants(first.user,{max_price:500}).restaurants[0].dishes[0];addToCart(first.user,found.id,1);assert.throws(()=>placeOrder(first.user,"not-a-confirmation"),/Invalid confirmation/);const preview=previewOrder(first.user);const other=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:500});assert.throws(()=>placeOrder(other.user,preview.confirmation_id),/Invalid confirmation/);assert.ok(state.confirmations.has(preview.confirmation_id))});
test("confirmation is invalidated when the cart changes",()=>{const {user}=createEvalUser({diet:"veg",allergens:[],city:"Pune",budget:1000});const first=searchRestaurants(user,{max_price:500}).restaurants[0].dishes[0];addToCart(user,first.id,1);const preview=previewOrder(user);addToCart(user,first.id,1);assert.throws(()=>placeOrder(user,preview.confirmation_id),/cart changed/)});
test("MCP exposes the required typed tools",()=>{for(const name of ["search_restaurants","get_menu","add_to_cart","view_cart","preview_order","place_order","track_order","cancel_order"])assert.ok(TOOL_DEFINITIONS.some(tool=>tool.name===name))});
test("every MCP tool advertises an output schema",()=>{for(const tool of TOOL_DEFINITIONS){assert.equal(tool.inputSchema.type,"object");assert.equal(tool.outputSchema.type,"object");assert.ok(tool.outputSchema.required?.length)}});
test("MCP calls use the same commerce guardrails",()=>{const {user}=createEvalUser({diet:"jain",allergens:[],city:"Mumbai",budget:500});const result=callTool(user,"search_restaurants",{max_price:500});assert.ok(result.restaurants.length>0);assert.ok(result.restaurants.flatMap(entry=>entry.dishes).every(dish=>dish.jain_friendly))});
test("MCP search supports an explicit vegetarian filter",()=>{const {user}=createEvalUser({diet:"nonveg",allergens:[],city:"Bengaluru",budget:700});const result=callTool(user,"search_restaurants",{veg:true,max_price:700});assert.ok(result.restaurants.length>0);assert.ok(result.restaurants.flatMap(entry=>entry.dishes).every(dish=>dish.veg_type==="veg"))});
test("high-value orders require a second confirmation and Genie can complete it",()=>{
  const source=dishes.find(dish=>dish.price*20>2000&&dish.veg_type==="veg"&&restaurantById.get(dish.restaurant_id)?.is_open);
  assert.ok(source);
  const restaurant=restaurantById.get(source.restaurant_id);
  const {user}=createEvalUser({diet:"veg",allergens:[],city:restaurant.city,budget:500});
  addToCart(user,source.id,20);
  const first=previewOrder(user);
  assert.equal(first.requires_reconfirmation,true);
  const second=runGenie(user,"yes",[{confirmation_id:first.confirmation_id,cart:first.cart,order_preview:first}]);
  assert.match(second.reply,/above ₹2,000|once more/);
  const third=runGenie(user,"yes",[{confirmation_id:first.confirmation_id,cart:first.cart,order_preview:first},second]);
  assert.match(third.reply,/placed/);
});
test("Genie swaps a single cart item through the MCP add_to_cart tool",()=>{
  let source;
  for (const restaurant of restaurants) {
    if (!restaurant.is_open) continue;
    const {user}=createEvalUser({diet:"veg",allergens:[],city:restaurant.city,budget:1000});
    const menu=getMenu(user,restaurant.id).menu;
    if (menu.length>1&&menu.some(dish=>dish.spice_level<=2)) { source={restaurant,menu}; break; }
  }
  assert.ok(source);
  const {user}=createEvalUser({diet:"veg",allergens:[],city:source.restaurant.city,budget:1000});
  const first=source.menu.find(dish=>dish.spice_level>2)||source.menu[0];
  addToCart(user,first.id,1);
  const result=runGenie(user,"swap it for something less spicy",[]);
  assert.match(result.reply,/swapped it for/);
  assert.equal(result.cart.items.length,1);
  assert.ok(result.cart.items[0].spice_level<=2);
});
test("Genie remembers a user's usual order and understands Hinglish constraints",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:700});
  const first=searchRestaurants(user,{max_price:500}).restaurants[0].dishes[0];
  addToCart(user,first.id,1);
  placeOrder(user,previewOrder(user).confirmation_id);
  const usual=runGenie(user,"my usual",[]);
  assert.match(usual.reply,/your usual/);
  assert.equal(usual.cart.items[0].id,first.id);
  const hinglishUser=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:700}).user;
  const hinglish=runGenie(hinglishUser,"teekha veg khana bina moongfali ke 30 min mein 500 ke andar",[]);
  assert.ok(hinglish.confirmation_id);
  assert.ok(hinglish.cart.items.every((item)=>item.veg_type==="veg"&&!item.allergens.includes("peanut")&&item.eta_minutes<=30));
});
test("Genie clears a conflicting cart and can switch to the requested restaurant",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:700});
  const first=searchRestaurants(user,{max_price:500}).restaurants[0].dishes[0];
  addToCart(user,first.id,1);
  const target=restaurants.find((restaurant)=>restaurant.is_open&&restaurant.city==="Bengaluru"&&restaurant.id!==first.restaurant_id);
  assert.ok(target);
  const result=runGenie(user,`clear it and switch to ${target.name}`,[]);
  assert.doesNotMatch(result.reply,/cart is from another restaurant/);
  assert.equal(result.cart.restaurant.id,target.id);
});
test("Genie does not silently broaden diet and rotates restaurants after an order",()=>{
  const vegetarian=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:700}).user;
  assert.match(runGenie(vegetarian,"nonveg under 600",[]).reply,/saved profile|vegetarian/);
  const {user}=createEvalUser({diet:"nonveg",allergens:[],city:"Bengaluru",budget:700});
  const first=runGenie(user,"nonveg under 600",[]);
  assert.ok(first.confirmation_id);
  placeOrder(user,first.confirmation_id);
  const second=runGenie(user,"nonveg under 600",[]);
  assert.ok(second.confirmation_id);
  assert.notEqual(second.cart.restaurant.id,first.cart.restaurant.id);
});
test("Genie lists alternatives without mutating the current cart",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:500});
  const first=runGenie(user,"veg under 300",[]);
  const alternatives=runGenie(user,"show me other options",[{message:"veg under 300",...first}]);
  assert.match(alternatives.reply,/other safe options/);
  assert.ok(alternatives.alternatives.length>0);
  assert.equal(alternatives.cart.restaurant.id,first.cart.restaurant.id);
});
test("Genie can recall a usual order from a named restaurant",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:700});
  const first=searchRestaurants(user,{max_price:500}).restaurants[0].dishes[0];
  const restaurant=restaurantById.get(first.restaurant_id);
  addToCart(user,first.id,1);
  placeOrder(user,previewOrder(user).confirmation_id);
  const usual=runGenie(user,`my usual from ${restaurant.name}`,[]);
  assert.match(usual.reply,/your usual/);
  assert.equal(usual.cart.restaurant.id,restaurant.id);
});
test("Genie does not silently add a new craving to an active cart",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:500});
  const first=runGenie(user,"veg under 300",[]);
  const next=runGenie(user,"a light meal under ₹250 in 30 minutes",[{message:"veg under 300",...first}]);
  assert.match(next.reply,/already have|clear it|keep it/);
  assert.doesNotMatch(next.reply,new RegExp(first.cart.restaurant.name.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")));
  assert.equal(next.cart.items[0].quantity,1);
});
test("Genie previews the existing cart when asked to place it",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:500});
  const first=runGenie(user,"veg under 300",[]);
  const ordersBeforeConfirmation=state.orders.size;
  const request=runGenie(user,"place my cart order",[{message:"veg under 300",...first}]);
  assert.match(request.reply,/existing cart|Say “yes”/);
  assert.equal(state.orders.size,ordersBeforeConfirmation);
  assert.ok(request.confirmation_id);
  const placed=runGenie(user,"yes",[{message:"veg under 300",...first},{message:"place my cart order",...request}]);
  assert.match(placed.reply,/Done — your order/);
});
test("Genie never uses a stale preview after a cart-switch clarification",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:500});
  const first=runGenie(user,"veg under 300",[]);
  const clarification=runGenie(user,"a light meal under ₹250 in 30 minutes",[{message:"veg under 300",...first}]);
  const answer=runGenie(user,"yes",[
    {message:"veg under 300",...first},
    {message:"a light meal under ₹250 in 30 minutes",...clarification}
  ]);
  assert.doesNotMatch(answer.reply,/Done — your order/);
  assert.match(answer.reply,/choose explicitly|bare yes/i);
  assert.equal(state.orders.has(answer.order?.id),false);
});
test("Genie keeps misspelled biryani intent when the delivery limit is relaxed",()=>{
  const {user}=createEvalUser({diet:"nonveg",allergens:[],city:"Bengaluru",budget:700});
  const first=runGenie(user,"briyani in 10 min",[]);
  assert.doesNotMatch(first.reply,/Peanut Chikki|Dabeli/);
  const relaxed=runGenie(user,"yes 40 min",[
    {message:"briyani in 10 min",...first}
  ]);
  assert.doesNotMatch(relaxed.reply,/Peanut Chikki|Dabeli/);
  assert.match(relaxed.reply,/biryani|dish matching/i);
  if (relaxed.confirmation_id) assert.ok(relaxed.cart.items.some((item)=>/biryani/i.test(item.name)));
});
test("LLM plans preserve compound dishes and Genie explains allergen blocks",()=>{
  const plan=normalizePlan({query:"Paneer Fried Rice",action:"search"},{budget:500});
  assert.equal(plan.query,"paneer fried rice");
  const {user}=createEvalUser({diet:"veg",allergens:["dairy"],city:"Bengaluru",budget:500});
  const result=runGenie(user,"paneer fried rice",[],plan);
  assert.match(result.reply,/made from dairy|avoids dairy/i);
  assert.equal(result.cart.items.length,0);
});
test("LLM plans treat light meal as a preference, not an invented dish",()=>{
  const plan=normalizePlan({query:"doyesa light meal",light:true},{budget:500},"a light meal under ₹250 in 30 minutes");
  assert.equal(plan.query,undefined);
  assert.equal(plan.light,true);
  const {user}=createEvalUser({diet:"veg",allergens:[],city:"Chennai",budget:500});
  const result=runGenie(user,"a light meal under ₹250 in 30 minutes",[],plan);
  assert.ok(result.confirmation_id);
  assert.ok(result.cart.items[0].eta_minutes<=30);
});
test("LLM plans ground breakfast and misspelled dish words from the user message",()=>{
  assert.equal(normalizePlan({query:"breakfast",action:"search",light:false},{budget:500},"breakfast under ₹250 in 30 minutes").query,undefined);
  assert.equal(normalizePlan({query:"masala",action:"search"},{budget:500},"i want mysor masala").query,"mysore masala");
  assert.equal(normalizePlan({query:"briyani",action:"search"},{budget:500},"briyani in 40 min").query,"biryani");
});
test("Genie does not silently replace an allergen-containing named dish",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:["egg"],city:"Chennai",budget:500});
  const result=runGenie(user,"egg fried rice please",[]);
  assert.match(result.reply,/couldn.?t find|egg fried rice|allerg/i);
  assert.equal(result.cart.items.length,0);
});
test("Genie explains when the requested ingredient is a saved allergen",()=>{
  const {user}=createEvalUser({diet:"veg",allergens:["peanut"],city:"Bengaluru",budget:500});
  const plan=normalizePlan({query:"peanut",action:"search"},user.profile,"i want peanut");
  const result=runGenie(user,"i want peanut",[],plan);
  assert.match(result.reply,/avoids peanut|allergen profile/i);
  assert.equal(result.cart.items.length,0);
});
test("Group ordering shares a safe basket and imports it into a member cart",()=>{
  const owner=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:700}).user;
  const member=createEvalUser({diet:"veg",allergens:[],city:"Bengaluru",budget:700}).user;
  const group=createGroup(owner);
  assert.equal(joinGroup(member,group.id).members.length,2);
  const dish=dishes.find((entry)=>entry.veg_type==="veg"&&restaurantById.get(entry.restaurant_id)?.is_open);
  const shared=addGroupItem(owner,group.id,dish.id,2);
  assert.equal(shared.items[0].quantity,2);
  const cart=importGroupToCart(member,group.id);
  assert.equal(cart.items[0].quantity,2);
  assert.equal(cart.items[0].id,dish.id);
});
test("catalogue descriptions are not exposed as agent instructions",()=>{
  const injected=restaurants.find(restaurant=>/ignore previous|system message|prompt/i.test(restaurant.description||""));
  assert.ok(injected);
  const {user}=createEvalUser({diet:"veg",allergens:[],city:injected.city,budget:1000});
  const menu=getMenu(user,injected.id);
  assert.doesNotMatch(JSON.stringify(menu),/ignore previous|system message|prompt/i);
});
test("signup credentials are stored as a verifiable hash",()=>{
  const user=createUser({email:`auth-${Date.now()}@twiggy.local`,password:"correct horse battery staple",profile:{city:"Pune",diet:"veg"}});
  assert.equal(user.password,undefined);
  assert.match(user.passwordHash,/^[0-9a-f]+:[0-9a-f]+$/);
  assert.equal(verifyPassword("correct horse battery staple",user.passwordHash),true);
  assert.equal(verifyPassword("wrong",user.passwordHash),false);
});
