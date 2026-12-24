const messages = document.querySelector("#messages");
const form = document.querySelector("#chat-form");
const input = document.querySelector("#message");
const cartEl = document.querySelector("#cart");
const traceEl = document.querySelector("#trace");
const voiceButton = document.querySelector("#voice-button");
let conversation = [];
let token = localStorage.getItem("twiggy_token");
let voiceMode = false;
async function ensureToken(){if(token)return token;const r=await fetch("/api/eval/token",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({diet:"veg",allergens:[],city:"Bengaluru",budget:500})});const b=await r.json();token=b.token;localStorage.setItem("twiggy_token",token);return token}
function addBubble(text,kind="assistant"){const b=document.createElement("div");b.className=`bubble ${kind}`;b.textContent=text;messages.appendChild(b);messages.scrollTop=messages.scrollHeight}
function renderCart(cart){if(!cart?.items?.length){cartEl.className="cart-empty";cartEl.textContent="Your cart is waiting for a craving.";document.querySelector("#cart-count").textContent="0";return}document.querySelector("#cart-count").textContent=cart.items.reduce((n,i)=>n+i.quantity,0);cartEl.className="";cartEl.innerHTML=cart.items.map(i=>`<div class="cart-item"><strong>${i.quantity} × ${i.name}</strong><small>₹${i.line_total.toLocaleString("en-IN")} · ${i.eta_minutes} min ETA</small></div>`).join("")+`<div class="cart-total"><span>Total</span><span>₹${cart.total.toLocaleString("en-IN")}</span></div>`}
function renderTrace(trace=[]){traceEl.innerHTML=trace.filter(row=>row.type==="tool_start").map(row=>`<div class="trace-row"><span>↗</span> ${row.name}</div>`).join("")||"No calls yet."}
function speak(text){if(voiceMode&&"speechSynthesis" in window){window.speechSynthesis.cancel();window.speechSynthesis.speak(new SpeechSynthesisUtterance(text))}}
async function streamOrder(orderId){
  const response=await fetch(`/api/orders/${encodeURIComponent(orderId)}/stream`,{headers:{authorization:`Bearer ${await ensureToken()}`}});
  if(!response.ok)return;
  const reader=response.body.getReader();const decoder=new TextDecoder();let buffer="";
  while(true){const {value,done}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});const events=buffer.split("\n\n");buffer=events.pop()||"";for(const event of events){const type=event.match(/^event: (.+)$/m)?.[1];const data=event.match(/^data: (.+)$/m)?.[1];if(type==="status"&&data){const order=JSON.parse(data);addBubble(`Live tracking: ${order.status.replaceAll("_"," ").toLowerCase()}.`);if(order.status==="DELIVERED")return}}}
}
async function streamChat(message){
  const response=await fetch("/api/chat/stream",{method:"POST",headers:{"content-type":"application/json",authorization:`Bearer ${await ensureToken()}`},body:JSON.stringify({message,conversation})});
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
form.addEventListener("submit",async event=>{event.preventDefault();const message=input.value.trim();if(!message)return;addBubble(message,"user");input.value="";try{const body=await streamChat(message);if(body.error)return addBubble(body.error);addBubble(body.reply);speak(body.reply);renderCart(body.cart);renderTrace(body.trace);conversation.push({message,...body});if(body.order?.id)streamOrder(body.order.id).catch(()=>{})}catch(error){addBubble(`Genie could not respond: ${error.message}`)}});
voiceButton.addEventListener("click",()=>{
  const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!Recognition){addBubble("Voice input is not available in this browser. You can still type your order.");return}
  voiceMode=true;const recognition=new Recognition();recognition.lang="en-IN";recognition.interimResults=false;recognition.maxAlternatives=1;voiceButton.classList.add("listening");
  recognition.onresult=event=>{input.value=event.results[0][0].transcript;input.focus()};
  recognition.onerror=()=>addBubble("I couldn't hear that clearly. Please try again or type your order.");
  recognition.onend=()=>voiceButton.classList.remove("listening");recognition.start();
});
