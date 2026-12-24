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
let conversation = [];
let token = localStorage.getItem("twiggy_token");
let authMode = "login";
let initialized = false;
function setAuthMode(mode){authMode=mode;const signup=mode==="signup";authTitle.textContent=signup?"Create your Twiggy account":"Welcome back";authSubtitle.textContent=signup?"Save your diet, allergens, city, and budget for safer ordering.":"Sign in to continue ordering with your saved profile.";authSubmit.textContent=signup?"Create account":"Sign in";nameField.classList.toggle("hidden",!signup);profileFields.classList.toggle("hidden",!signup);loginTab.classList.toggle("active",!signup);signupTab.classList.toggle("active",signup);document.querySelector("#auth-password").autocomplete=signup?"new-password":"current-password";authError.textContent=""}
function showApp(){if(initialized)return;initialized=true;authScreen.classList.add("hidden");appShell.classList.remove("hidden");addBubble("I can search the catalogue, protect your diet and allergens, and show a confirmation preview before any order is placed.")}
function showAuth(){initialized=false;appShell.classList.add("hidden");authScreen.classList.remove("hidden");setAuthMode("login")}
async function createDemoToken(){const r=await api("/api/eval/token",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({diet:"veg",allergens:[],city:"Bengaluru",budget:500})});const b=await r.json();if(!r.ok||!b.token)throw new Error(b.error||"Could not create a demo session.");token=b.token;localStorage.setItem("twiggy_token",token);return token}
async function ensureToken(){if(token)return token;return createDemoToken()}
function addBubble(text,kind="assistant"){const b=document.createElement("div");b.className=`bubble ${kind}`;b.textContent=text;messages.appendChild(b);messages.scrollTop=messages.scrollHeight}
function renderCart(cart){if(!cart?.items?.length){cartEl.className="cart-empty";cartEl.textContent="Your cart is waiting for a craving.";document.querySelector("#cart-count").textContent="0";return}document.querySelector("#cart-count").textContent=cart.items.reduce((n,i)=>n+i.quantity,0);cartEl.className="";cartEl.innerHTML=cart.items.map(i=>`<div class="cart-item"><strong>${i.quantity} × ${i.name}</strong><small>₹${i.line_total.toLocaleString("en-IN")} · ${i.eta_minutes} min ETA</small></div>`).join("")+`<div class="cart-total"><span>Total</span><span>₹${cart.total.toLocaleString("en-IN")}</span></div>`}
function renderTrace(trace=[]){traceEl.innerHTML=trace.filter(row=>row.type==="tool_start").map(row=>`<div class="trace-row"><span>↗</span> ${row.name}</div>`).join("")||"No calls yet."}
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
form.addEventListener("submit",async event=>{event.preventDefault();const message=input.value.trim();if(!message)return;addBubble(message,"user");input.value="";try{const body=await streamChat(message);if(body.error)return addBubble(body.error);addBubble(body.reply);renderCart(body.cart);renderTrace(body.trace);conversation.push({message,...body})}catch(error){addBubble(`Genie could not respond: ${error.message}`)}});
loginTab.addEventListener("click",()=>setAuthMode("login"));signupTab.addEventListener("click",()=>setAuthMode("signup"));
demoButton.addEventListener("click",async()=>{authError.textContent="";try{await createDemoToken();showApp()}catch(error){authError.textContent=error.message}});
authForm.addEventListener("submit",async event=>{event.preventDefault();authError.textContent="";const body={email:document.querySelector("#auth-email").value,password:document.querySelector("#auth-password").value};if(authMode==="signup"){body.name=document.querySelector("#auth-name").value||"Twiggy user";body.profile={city:document.querySelector("#auth-city").value,diet:document.querySelector("#auth-diet").value,allergens:document.querySelector("#auth-allergens").value.split(",").map(value=>value.trim()).filter(Boolean),budget:Number(document.querySelector("#auth-budget").value)||500}}try{const response=await api(authMode==="signup"?"/api/auth/signup":"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw new Error(result.error||"Authentication failed.");token=result.token;localStorage.setItem("twiggy_token",token);showApp()}catch(error){authError.textContent=error.message}});
logoutButton.addEventListener("click",()=>{localStorage.removeItem("twiggy_token");token=null;conversation=[];messages.innerHTML="";renderCart({items:[]});renderTrace([]);showAuth()});
async function bootstrap(){if(!token){showAuth();return}try{const response=await api("/api/profile",{headers:{authorization:`Bearer ${token}`}});const profile=await response.json();if(!response.ok||profile.email?.endsWith("@twiggy.local")){localStorage.removeItem("twiggy_token");token=null;showAuth();return}showApp()}catch{localStorage.removeItem("twiggy_token");token=null;showAuth()}}
setAuthMode("login");bootstrap();
