const messages = document.querySelector("#messages");
const API_BASE = window.location.protocol === "file:" ? "https://overview-in-2026-india-s-food.vercel.app" : "";
const api = (path, options) => fetch(`${API_BASE}${path}`, options);
const authScreen = document.querySelector("#auth-screen");
const appShell = document.querySelector("#app-shell");
const authForm = document.querySelector("#auth-form");
const authTitle = document.querySelector("#auth-title");
const authSubtitle = document.querySelector("#auth-subtitle");
const authError = document.querySelector("#auth-error");
const authSubmit = document.querySelector("#auth-submit");
const nameField = document.querySelector("#name-field");
const profileFields = document.querySelector("#profile-fields");
const loginTab = document.querySelector("#login-tab");
const signupTab = document.querySelector("#signup-tab");
const demoButton = document.querySelector("#demo-button");
const logoutButton = document.querySelector("#logout-button");
const form = document.querySelector("#chat-form");
const input = document.querySelector("#message");
const cartEl = document.querySelector("#cart");
const traceEl = document.querySelector("#trace");
const voiceButton = document.querySelector("#voice-button");
const profileSummary = document.querySelector("#profile-summary");
const orderSummary = document.querySelector("#order-summary");
const refreshOrderButton = document.querySelector("#refresh-order");
const cancelOrderButton = document.querySelector("#cancel-order");
const suggestionChips = document.querySelector("#suggestion-chips");
let conversation = [];
let token = localStorage.getItem("twiggy_token");
let authMode = "login";
let initialized = false;
let voiceMode = false;
let latestOrderId = null;
function setAuthMode(mode){authMode=mode;const signup=mode==="signup";authTitle.textContent=signup?"Create your Twiggy account":"Welcome back";authSubtitle.textContent=signup?"Save your diet, allergens, city, and budget for safer ordering.":"Sign in to continue ordering with your saved profile.";authSubmit.textContent=signup?"Create account":"Sign in";nameField.classList.toggle("hidden",!signup);profileFields.classList.toggle("hidden",!signup);loginTab.classList.toggle("active",!signup);signupTab.classList.toggle("active",signup);document.querySelector("#auth-password").autocomplete=signup?"new-password":"current-password";authError.textContent=""}
function showApp(){if(initialized)return;initialized=true;authScreen.classList.add("hidden");appShell.classList.remove("hidden");addBubble("I can search the catalogue, protect your diet and allergens, and show a confirmation preview before any order is placed.");loadAccountPanel()}
function showAuth(){initialized=false;appShell.classList.add("hidden");authScreen.classList.remove("hidden");setAuthMode("login")}
async function createDemoToken(){const r=await api("/api/eval/token",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({diet:"veg",allergens:[],city:"Bengaluru",budget:500})});const b=await r.json();if(!r.ok||!b.token)throw new Error(b.error||"Could not create a demo session.");token=b.token;localStorage.setItem("twiggy_token",token);return token}
async function ensureToken(){if(token)return token;return createDemoToken()}
function addBubble(text,kind="assistant"){const b=document.createElement("div");b.className=`bubble ${kind}`;b.textContent=text;messages.appendChild(b);messages.scrollTop=messages.scrollHeight}
function renderCart(cart){if(!cart?.items?.length){cartEl.className="cart-empty";cartEl.textContent="Your cart is waiting for a craving.";document.querySelector("#cart-count").textContent="0";return}document.querySelector("#cart-count").textContent=cart.items.reduce((n,i)=>n+i.quantity,0);cartEl.className="";cartEl.innerHTML=cart.items.map(i=>`<div class="cart-item"><strong>${i.quantity} × ${i.name}</strong><small>₹${i.line_total.toLocaleString("en-IN")} · ${i.eta_minutes} min ETA</small></div>`).join("")+`<div class="cart-total"><span>Total</span><span>₹${cart.total.toLocaleString("en-IN")}</span></div>`}
function renderTrace(trace=[]){traceEl.innerHTML=trace.filter(row=>row.type==="tool_start").map(row=>`<div class="trace-row"><span>↗</span> ${row.name}</div>`).join("")||"No calls yet."}
function renderOrder(order){if(!order){latestOrderId=null;orderSummary.textContent="No recent order.";cancelOrderButton.classList.add("hidden");return}latestOrderId=order.id;orderSummary.textContent=`${order.restaurant?.name||"Order"} · ${order.status.replaceAll("_"," ").toLowerCase()} · ₹${Number(order.total).toLocaleString("en-IN")}`;cancelOrderButton.classList.toggle("hidden",!["PLACED","ACCEPTED"].includes(order.status))}
function renderSuggestions(profile){const hour=new Date().getHours();const suggestion=hour<11?"breakfast under ₹250 in 30 minutes":hour<16?"a quick lunch under ₹300 in 30 minutes":hour<20?"spicy dinner under ₹400 in 35 minutes":"a light meal under ₹250 in 30 minutes";suggestionChips.innerHTML=`<button type="button" data-suggestion="${suggestion}">✦ ${suggestion}</button><button type="button" data-suggestion="teekha veg khana bina moongfali ke 30 min mein">Hinglish safe pick</button>`;suggestionChips.querySelectorAll("button").forEach(button=>button.addEventListener("click",()=>{input.value=button.dataset.suggestion;input.focus()}))}
async function refreshOrder(){try{const response=await api("/api/orders",{headers:{authorization:`Bearer ${await ensureToken()}`}});const body=await response.json();renderOrder(body.orders?.at(-1));return body.orders?.at(-1)}catch{return null}}
async function loadAccountPanel(){try{const response=await api("/api/profile",{headers:{authorization:`Bearer ${await ensureToken()}`}});const body=await response.json();const profile=body.profile||{};profileSummary.textContent=`${profile.city} · ${profile.diet} · ₹${Number(profile.budget||0).toLocaleString("en-IN")} budget${profile.allergens?.length?` · avoids ${profile.allergens.join(", ")}`:""}${profile.address?` · ${profile.address}`:""}`;renderSuggestions(profile);await refreshOrder()}catch{profileSummary.textContent="Profile unavailable."}}
function speak(text){if(voiceMode&&"speechSynthesis" in window){window.speechSynthesis.cancel();window.speechSynthesis.speak(new SpeechSynthesisUtterance(text))}}
async function streamOrder(orderId){const response=await api(`/api/orders/${encodeURIComponent(orderId)}/stream`,{headers:{authorization:`Bearer ${await ensureToken()}`}});if(!response.ok)return;const reader=response.body.getReader();const decoder=new TextDecoder();let buffer="";while(true){const {value,done}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});const events=buffer.split("\n\n");buffer=events.pop()||"";for(const event of events){const type=event.match(/^event: (.+)$/m)?.[1];const data=event.match(/^data: (.+)$/m)?.[1];if(type==="status"&&data){const order=JSON.parse(data);if(order.id===latestOrderId)renderOrder(order);addBubble(`Live tracking: ${order.status.replaceAll("_"," ").toLowerCase()}.`);if(order.status==="DELIVERED")return}}}}
async function streamChat(message,retried=false){
  const response=await api("/api/chat/stream",{method:"POST",headers:{"content-type":"application/json",authorization:`Bearer ${await ensureToken()}`},body:JSON.stringify({message,conversation})});
  if(response.status===401&&!retried){localStorage.removeItem("twiggy_token");token=null;showAuth();return {error:"Your session expired. Please sign in again."}}
  if(!response.ok){try{return await response.json()}catch{return {error:"Genie could not respond."}}}
  const reader=response.body.getReader();const decoder=new TextDecoder();let buffer="";let result;let liveTrace=[];
  const consume=(chunk)=>{
    buffer+=chunk;
    const events=buffer.split("\n\n");buffer=events.pop()||"";
    for(const event of events){
      const type=event.match(/^event: (.+)$/m)?.[1];const data=event.match(/^data: (.+)$/m)?.[1];if(!data)continue;
      const payload=JSON.parse(data);
      if(type==="tool"){liveTrace.push(payload);renderTrace(liveTrace)}
      if(type==="result"){result=payload;renderTrace(result.trace||liveTrace)}
    }
  };
  while(true){const {value,done}=await reader.read();if(done)break;consume(decoder.decode(value,{stream:true}))}
  return result||{error:"Genie ended without a result."};
}
form.addEventListener("submit",async event=>{event.preventDefault();const message=input.value.trim();if(!message)return;addBubble(message,"user");input.value="";try{const body=await streamChat(message);if(body.error)return addBubble(body.error);addBubble(body.reply);speak(body.reply);renderCart(body.cart);renderTrace(body.trace);conversation.push({message,...body});if(body.order?.id){renderOrder(body.order);streamOrder(body.order.id).catch(()=>{})}}catch(error){addBubble(`Genie could not respond: ${error.message}`)}});
voiceButton.addEventListener("click",()=>{const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;if(!Recognition){addBubble("Voice input is not available in this browser. You can still type your order.");return}voiceMode=true;const recognition=new Recognition();recognition.lang="en-IN";recognition.interimResults=false;recognition.maxAlternatives=1;voiceButton.classList.add("listening");recognition.onresult=event=>{input.value=event.results[0][0].transcript;input.focus()};recognition.onerror=()=>addBubble("I couldn't hear that clearly. Please try again or type your order.");recognition.onend=()=>voiceButton.classList.remove("listening");recognition.start()});
loginTab.addEventListener("click",()=>setAuthMode("login"));signupTab.addEventListener("click",()=>setAuthMode("signup"));
demoButton.addEventListener("click",async()=>{authError.textContent="";try{await createDemoToken();showApp()}catch(error){authError.textContent=error.message}});
authForm.addEventListener("submit",async event=>{event.preventDefault();authError.textContent="";const body={email:document.querySelector("#auth-email").value,password:document.querySelector("#auth-password").value};if(authMode==="signup"){body.name=document.querySelector("#auth-name").value||"Twiggy user";body.profile={city:document.querySelector("#auth-city").value,diet:document.querySelector("#auth-diet").value,address:document.querySelector("#auth-address").value,allergens:document.querySelector("#auth-allergens").value.split(",").map(value=>value.trim()).filter(Boolean),budget:Number(document.querySelector("#auth-budget").value)||500}}try{const response=await api(authMode==="signup"?"/api/auth/signup":"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw new Error(result.error||"Authentication failed.");token=result.token;localStorage.setItem("twiggy_token",token);showApp()}catch(error){authError.textContent=error.message}});
logoutButton.addEventListener("click",()=>{localStorage.removeItem("twiggy_token");token=null;conversation=[];messages.innerHTML="";renderCart({items:[]});renderTrace([]);showAuth()});
refreshOrderButton.addEventListener("click",async()=>{const order=await refreshOrder();if(order)addBubble(`Order status: ${order.status.replaceAll("_"," ").toLowerCase()}.`)});
cancelOrderButton.addEventListener("click",async()=>{if(!latestOrderId)return;try{const response=await api(`/api/orders/${encodeURIComponent(latestOrderId)}/cancel`,{method:"POST",headers:{authorization:`Bearer ${await ensureToken()}`}});const order=await response.json();if(!response.ok)throw new Error(order.error||"Could not cancel this order.");renderOrder(order);addBubble("Your order was cancelled safely.")}catch(error){addBubble(error.message)}});
async function bootstrap(){if(!token){showAuth();return}try{const response=await api("/api/profile",{headers:{authorization:`Bearer ${token}`}});const profile=await response.json();if(!response.ok||profile.email?.endsWith("@twiggy.local")){localStorage.removeItem("twiggy_token");token=null;showAuth();return}showApp()}catch{localStorage.removeItem("twiggy_token");token=null;showAuth()}}
setAuthMode("login");bootstrap();
