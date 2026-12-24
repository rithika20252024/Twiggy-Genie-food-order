const messages = document.querySelector("#messages");
const form = document.querySelector("#chat-form");
const input = document.querySelector("#message");
const cartEl = document.querySelector("#cart");
const traceEl = document.querySelector("#trace");
let conversation = [];
let token = localStorage.getItem("twiggy_token");
async function ensureToken(){if(token)return token;const r=await fetch("/api/eval/token",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({diet:"veg",allergens:[],city:"Bengaluru",budget:500})});const b=await r.json();token=b.token;localStorage.setItem("twiggy_token",token);return token}
function addBubble(text,kind="assistant"){const b=document.createElement("div");b.className=`bubble ${kind}`;b.textContent=text;messages.appendChild(b);messages.scrollTop=messages.scrollHeight}
function renderCart(cart){if(!cart?.items?.length){cartEl.className="cart-empty";cartEl.textContent="Your cart is waiting for a craving.";document.querySelector("#cart-count").textContent="0";return}document.querySelector("#cart-count").textContent=cart.items.reduce((n,i)=>n+i.quantity,0);cartEl.className="";cartEl.innerHTML=cart.items.map(i=>`<div class="cart-item"><strong>${i.quantity} × ${i.name}</strong><small>₹${i.line_total.toLocaleString("en-IN")} · ${i.eta_minutes} min ETA</small></div>`).join("")+`<div class="cart-total"><span>Total</span><span>₹${cart.total.toLocaleString("en-IN")}</span></div>`}
function renderTrace(trace=[]){traceEl.innerHTML=trace.filter(row=>row.type==="tool_start").map(row=>`<div class="trace-row"><span>↗</span> ${row.name}</div>`).join("")||"No calls yet."}
addBubble("I can search the catalogue, protect your diet and allergens, and show a confirmation preview before any order is placed.");
form.addEventListener("submit",async event=>{event.preventDefault();const message=input.value.trim();if(!message)return;addBubble(message,"user");input.value="";const response=await fetch("/api/chat",{method:"POST",headers:{"content-type":"application/json",authorization:`Bearer ${await ensureToken()}`},body:JSON.stringify({message,conversation})});const body=await response.json();if(body.error)return addBubble(body.error);addBubble(body.reply);renderCart(body.cart);renderTrace(body.trace);conversation.push({message,...body})});
