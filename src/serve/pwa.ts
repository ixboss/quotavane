const INLINE_ICON_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>" +
  "<rect width='64' height='64' rx='14' fill='#0A0A0C'/>" +
  "<circle cx='32' cy='32' r='20' fill='none' stroke='#1E2633' stroke-width='6'/>" +
  "<path d='M32 12 A20 20 0 1 1 14 41' fill='none' stroke='#22C55E' stroke-width='6' stroke-linecap='round'/>" +
  "<circle cx='32' cy='32' r='5' fill='#22C55E'/>" +
  "</svg>";

const INLINE_ICON_DATA_URI = `data:image/svg+xml,${encodeURIComponent(INLINE_ICON_SVG)}`;

export function renderManifestJson(): string {
  const manifest = {
    name: "QuotaVane",
    short_name: "QuotaVane",
    description: "Read-only multi-provider AI quota monitor",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0A0A0C",
    theme_color: "#0A0A0C",
    icons: [
      {
        src: INLINE_ICON_DATA_URI,
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any maskable",
      },
    ],
  };
  return JSON.stringify(manifest, null, 2);
}

export function renderPwaHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0A0A0C">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<title>QuotaVane</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/svg+xml" href="${INLINE_ICON_DATA_URI}">
<style>
:root{--bg:#0A0A0C;--card:#11141B;--bd:#1E2633;--tx:#F1F5F9;--mu:#94A3B8;--ok:#22C55E;--okb:rgba(34,197,94,.12);--wa:#F59E0B;--wab:rgba(245,158,11,.12);--er:#EF4444;--erb:rgba(239,68,68,.14)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;padding:max(14px,env(safe-area-inset-top)) 14px max(20px,env(safe-area-inset-bottom))}
.w{max-width:860px;margin:0 auto}
header{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}
.brand{display:flex;align-items:center;gap:8px}
h1{margin:0;font-size:18px;font-weight:700;letter-spacing:-.01em}
.pill{font-size:11px;font-weight:700;padding:3px 8px;border-radius:99px;text-transform:uppercase;letter-spacing:.04em}
.pill.ok{color:var(--ok);background:var(--okb)}
.pill.warn{color:var(--wa);background:var(--wab)}
.pill.dead,.pill.error{color:var(--er);background:var(--erb)}
.acts{display:flex;gap:8px;align-items:center}
button{appearance:none;border:1px solid var(--bd);background:var(--card);color:var(--tx);border-radius:10px;padding:8px 12px;font-size:13px;font-weight:600;cursor:pointer;font-variant-numeric:tabular-nums}
button:disabled{opacity:.48;cursor:not-allowed}
button.pri{background:#18202C;border-color:#2C384B}
.banner{display:none;background:var(--erb);border:1px solid rgba(239,68,68,.45);color:#FECACA;border-radius:12px;padding:11px 13px;margin-bottom:14px;font-size:13px;line-height:1.4}
.banner.show{display:block}
.banner b{color:#FCA5A5}
.meta{display:flex;justify-content:space-between;align-items:center;color:var(--mu);font-size:12px;margin-bottom:12px;font-variant-numeric:tabular-nums}
.grid{display:grid;grid-template-columns:1fr;gap:12px}
@media(min-width:768px){.grid{grid-template-columns:1fr 1fr}}
.card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:14px}
.top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.prov{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600;text-transform:capitalize}
.dot{width:9px;height:9px;border-radius:50%;flex:none}
.dot.ok{background:var(--ok)}
.dot.warn{background:var(--wa)}
.dot.dead,.dot.error{background:var(--er)}
.pct{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;font-size:18px;font-weight:700}
.bar{height:7px;background:#1A2230;border-radius:99px;overflow:hidden;margin-bottom:10px}
.fill{height:100%;border-radius:99px;transition:width .25s ease}
.fill.ok{background:var(--ok)}
.fill.warn{background:var(--wa)}
.fill.dead,.fill.error{background:var(--er)}
.foot{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--mu);font-variant-numeric:tabular-nums}
.bad{color:var(--er);font-weight:600}
.accts{margin-top:10px;padding-top:9px;border-top:1px solid var(--bd);display:none;flex-direction:column;gap:6px}
.card.open .accts{display:flex}
.arow{display:flex;justify-content:space-between;align-items:center;font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;color:#CBD5E1}
.arow .st{font-size:11px;padding:1px 6px;border-radius:6px}
.st.OK{color:var(--ok);background:var(--okb)}
.st.WARN,.st.EXHAUSTED,.st.RATE_LIMITED{color:var(--wa);background:var(--wab)}
.st.AUTH_DEAD,.st.ERR,.st.UNKNOWN{color:var(--er);background:var(--erb)}
.auth{max-width:420px;margin:28px auto 0}
.auth h2{margin:0 0 6px;font-size:16px}
.auth p{margin:0 0 12px;color:var(--mu);font-size:13px;line-height:1.45}
.auth input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);font-size:14px;margin-bottom:10px}
.err{color:#FCA5A5;font-size:12px;margin-top:8px;min-height:16px}
.hide{display:none!important}
</style>
</head>
<body>
<div class="w">
<header>
  <div class="brand">
    <h1>QuotaVane</h1>
    <span id="health-pill" class="pill hide"></span>
  </div>
  <div class="acts">
    <button id="refresh-btn" class="pri hide" type="button">Refresh</button>
    <button id="lock-btn" class="hide" type="button" title="Clear session token">Lock</button>
  </div>
</header>
<div id="alert-banner" class="banner" role="alert"></div>
<div id="meta" class="meta hide"><span id="updated"></span><span id="cache-tag"></span></div>
<main id="cards" class="grid"></main>
<section id="auth-box" class="card auth hide">
  <h2>Read-Only Access Token</h2>
  <p>Enter your QuotaVane read-only serve token. Stored in sessionStorage only for this tab — never enter your CLIProxyAPI management key.</p>
  <form id="auth-form">
    <input id="tok-in" type="password" autocomplete="off" spellcheck="false" placeholder="Read-only serve token" required>
    <button class="pri" type="submit" style="width:100%">Unlock View</button>
    <div id="auth-err" class="err"></div>
  </form>
</section>
</div>
<script>
(()=>{
"use strict";
const K="qvane_ro_token";
const $=id=>document.getElementById(id);
const cards=$("cards"),authBox=$("auth-box"),authForm=$("auth-form"),tokIn=$("tok-in"),authErr=$("auth-err");
const banner=$("alert-banner"),pill=$("health-pill"),meta=$("meta"),upd=$("updated"),ctag=$("cache-tag");
const rBtn=$("refresh-btn"),lBtn=$("lock-btn");
let cdUntil=0,timer=null,busy=false;

function eatHash(){
  if(!location.hash)return;
  const h=location.hash.slice(1);
  const p=new URLSearchParams(h);
  const t=p.get("token");
  if(t){
    try{sessionStorage.setItem(K,t.trim());}catch(_){}
    try{history.replaceState(null,"",location.pathname+location.search);}catch(_){}
  }
}
function getTok(){try{return sessionStorage.getItem(K)||"";}catch(_){return "";}}
function setTok(v){try{v?sessionStorage.setItem(K,v):sessionStorage.removeItem(K);}catch(_){}}

function fmtReset(iso){
  if(!iso)return "—";
  const ms=Date.parse(iso);
  if(!Number.isFinite(ms))return "—";
  const s=Math.floor((ms-Date.now())/1000);
  if(s<=0)return "now";
  if(s<60)return "<1m";
  const m=Math.floor(s/60);
  if(m<60)return m+"m";
  const h=Math.floor(m/60),rm=m%60;
  if(h<24)return rm?h+"h"+rm+"m":h+"h";
  const d=Math.floor(h/24),rh=h%24;
  return rh?d+"d"+rh+"h":d+"d";
}

function tickCd(){
  const rem=Math.max(0,Math.ceil((cdUntil-Date.now())/1000));
  if(busy){rBtn.disabled=true;rBtn.textContent="Refreshing...";return;}
  if(rem>0){
    rBtn.disabled=true;
    rBtn.textContent="Refresh ("+rem+"s)";
  }else{
    rBtn.disabled=false;
    rBtn.textContent="Refresh";
    if(timer){clearInterval(timer);timer=null;}
  }
}
function startCd(sec){
  if(!Number.isFinite(sec)||sec<=0){cdUntil=0;tickCd();return;}
  cdUntil=Date.now()+sec*1000;
  tickCd();
  if(!timer)timer=setInterval(tickCd,1000);
}

function showAuth(msg){
  authBox.classList.remove("hide");
  rBtn.classList.add("hide");
  lBtn.classList.add("hide");
  pill.classList.add("hide");
  meta.classList.add("hide");
  banner.classList.remove("show");
  cards.textContent="";
  authErr.textContent=msg||"";
  tokIn.value="";
}

function render(snap){
  authBox.classList.add("hide");
  rBtn.classList.remove("hide");
  lBtn.classList.remove("hide");
  pill.classList.remove("hide");
  meta.classList.remove("hide");

  pill.className="pill "+snap.health;
  pill.textContent=snap.health;
  upd.textContent="Fetched "+new Date(snap.fetchedAt).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",second:"2-digit"});
  ctag.textContent=snap.fromCache?(snap.stale?"stale cache":"cached"):"live";

  const deadPools=[];
  let deadCount=0;
  for(const p of snap.pools||[]){
    if(p.deadAccounts>0){deadCount+=p.deadAccounts;deadPools.push(p.provider);}
  }
  banner.textContent="";
  if(deadCount>0){
    const b=document.createElement("b");
    b.textContent="AUTH_DEAD ALERT: ";
    banner.appendChild(b);
    banner.appendChild(document.createTextNode(deadCount+" dead account"+(deadCount>1?"s":"")+" in "+deadPools.join(", ")+". Re-authenticate affected account(s)."));
    banner.classList.add("show");
  }else if(snap.errors&&snap.errors.length>0){
    const e=snap.errors[0];
    const b=document.createElement("b");
    b.textContent=e.code+": ";
    banner.appendChild(b);
    banner.appendChild(document.createTextNode(e.message));
    banner.classList.add("show");
  }else{
    banner.classList.remove("show");
  }

  cards.textContent="";
  if(!snap.pools||snap.pools.length===0){
    const empty=document.createElement("div");
    empty.className="card";
    empty.textContent="No quota pools available.";
    cards.appendChild(empty);
    return;
  }

  for(const pool of snap.pools){
    const c=document.createElement("article");
    c.className="card";
    c.addEventListener("click",()=>c.classList.toggle("open"));

    const top=document.createElement("div");
    top.className="top";
    const prov=document.createElement("div");
    prov.className="prov";
    const dot=document.createElement("span");
    dot.className="dot "+pool.health;
    prov.appendChild(dot);
    prov.appendChild(document.createTextNode(pool.provider));

    const pct=document.createElement("div");
    pct.className="pct";
    pct.textContent=pool.aggregateRemainingPct!==null?Math.round(pool.aggregateRemainingPct)+"%":(pool.summaryNote||(pool.deadAccounts>0?"DEAD":"N/A"));
    top.appendChild(prov);
    top.appendChild(pct);
    c.appendChild(top);

    const bar=document.createElement("div");
    bar.className="bar";
    const fill=document.createElement("div");
    fill.className="fill "+pool.health;
    const w=pool.aggregateRemainingPct!==null?Math.max(0,Math.min(100,pool.aggregateRemainingPct)):(pool.health==="ok"?100:0);
    fill.style.width=w+"%";
    bar.appendChild(fill);
    c.appendChild(bar);

    const foot=document.createElement("div");
    foot.className="foot";
    const cnt=document.createElement("span");
    cnt.textContent=pool.healthyAccounts+"/"+pool.totalAccounts+" healthy";
    if(pool.deadAccounts>0){
      const sp=document.createElement("span");
      sp.className="bad";
      sp.textContent=" · "+pool.deadAccounts+" dead";
      cnt.appendChild(sp);
    }
    const rst=document.createElement("span");
    rst.textContent="↻ "+fmtReset(pool.soonestResetAt);
    foot.appendChild(cnt);
    foot.appendChild(rst);
    c.appendChild(foot);

    const accts=document.createElement("div");
    accts.className="accts";
    for(const a of pool.accounts||[]){
      const row=document.createElement("div");
      row.className="arow";
      const lb=document.createElement("span");
      lb.textContent=a.label;
      const rt=document.createElement("span");
      const val=a.remainingPct!==null?Math.round(a.remainingPct)+"% ":"";
      rt.appendChild(document.createTextNode(val));
      const st=document.createElement("span");
      st.className="st "+a.status;
      st.textContent=a.status;
      rt.appendChild(st);
      row.appendChild(lb);
      row.appendChild(rt);
      accts.appendChild(row);
    }
    c.appendChild(accts);
    cards.appendChild(c);
  }
}

async function callApi(path,method){
  const tok=getTok();
  if(!tok){showAuth("");return;}
  busy=true;tickCd();
  try{
    const res=await fetch(path,{method,headers:{Authorization:"Bearer "+tok},cache:"no-store"});
    if(res.status===401){setTok("");showAuth("Invalid or expired read-only token.");return;}
    if(res.status===429){
      const ra=Number(res.headers.get("Retry-After")||"60");
      banner.textContent="Rate limited. Please wait "+ra+"s before retrying.";
      banner.classList.add("show");
      startCd(ra);
      return;
    }
    if(!res.ok){
      banner.textContent="Server error (HTTP "+res.status+").";
      banner.classList.add("show");
      return;
    }
    const snap=await res.json();
    render(snap);
    const remHdr=Number(res.headers.get("X-Qvane-Cooldown-Remaining"));
    if(Number.isFinite(remHdr)&&remHdr>0){
      startCd(remHdr);
    }else{
      const cdSec=Number(res.headers.get("X-Qvane-Cooldown-Seconds")||"90");
      const elapsed=Math.floor((Date.now()-Date.parse(snap.fetchedAt))/1000);
      startCd(Math.max(0,cdSec-elapsed));
    }
  }catch(_){
    banner.textContent="Unable to reach QuotaVane server.";
    banner.classList.add("show");
  }finally{
    busy=false;tickCd();
  }
}

authForm.addEventListener("submit",e=>{
  e.preventDefault();
  const v=tokIn.value.trim();
  if(!v)return;
  setTok(v);
  callApi("/api/summary.json","GET");
});
rBtn.addEventListener("click",()=>callApi("/api/refresh","POST"));
lBtn.addEventListener("click",()=>{setTok("");startCd(0);showAuth("Session locked.");});

eatHash();
if(getTok()){callApi("/api/summary.json","GET");}else{showAuth("");}
})();
</script>
</body>
</html>`;
}
