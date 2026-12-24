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
async function streamChat(message,retried=false){
  const response=await fetch("/api/chat/stream",{method:"POST",headers:{"content-type":"application/json",authorization:`Bearer ${await ensureToken()}`},body:JSON.stringify({message,conversation})});
  if(response.status===401&&!retried){localStorage.removeItem("twiggy_token");token=null;return streamChat(message,true)}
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
addBubble("I can search the catalogue, protect your diet and allergens, and show a confirmation preview before any order is placed.");
form.addEventListener("submit",async event=>{event.preventDefault();const message=input.value.trim();if(!message)return;addBubble(message,"user");input.value="";try{const body=await streamChat(message);if(body.error)return addBubble(body.error);addBubble(body.reply);renderCart(body.cart);renderTrace(body.trace);conversation.push({message,...body})}catch(error){addBubble(`Genie could not respond: ${error.message}`)}});
