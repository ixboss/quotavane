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
:root{--bg:#0A0A0C;--card:#11141B;--bd:#1E2633;--tx:#F1F5F9;--mu:#94A3B8;--ok:#22C55E;--okb:rgba(34,197,94,.12);--wa:#F59E0B;--wab:rgba(245,158,11,.12);--er:#EF4444;--erb:rgba(239,68,68,.14);--mo:ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;padding:max(14px,env(safe-area-inset-top)) 14px max(20px,env(safe-area-inset-bottom))}
.w{max-width:860px;margin:0 auto}
header,.brand,.acts,.top,.prov,.foot,.wpill,.arow{display:flex;align-items:center}
header,.top,.foot,.wpill,.arow{justify-content:space-between}
header{gap:10px;margin-bottom:12px}
.brand,.acts,.top,.prov{gap:8px}
h1{margin:0;font-size:18px;font-weight:700;letter-spacing:-.01em}
.pill{font-size:11px;font-weight:700;padding:3px 8px;border-radius:99px;text-transform:uppercase;letter-spacing:.04em}
.pill.ok,.st.OK{color:var(--ok);background:var(--okb)}
.pill.warn,.st.WARN,.st.EXHAUSTED,.st.RATE_LIMITED{color:var(--wa);background:var(--wab)}
.pill.dead,.pill.error,.st.AUTH_DEAD,.st.ERR,.st.UNKNOWN{color:var(--er);background:var(--erb)}
button{appearance:none;border:1px solid var(--bd);background:var(--card);color:var(--tx);border-radius:10px;padding:8px 12px;font-size:13px;font-weight:600;cursor:pointer;font-variant-numeric:tabular-nums}
button:disabled{opacity:.48;cursor:not-allowed}
button.pri{background:#18202C;border-color:#2C384B}
.banner{display:none;background:var(--erb);border:1px solid rgba(239,68,68,.45);color:#FECACA;border-radius:12px;padding:10px 12px;margin-bottom:12px;font-size:13px;line-height:1.4}
.banner.show{display:block}.banner b{color:#FCA5A5}
.act{display:flex;align-items:center;gap:8px;background:var(--card);border:1px solid rgba(34,197,94,.35);border-radius:10px;padding:8px 12px;margin-bottom:12px;font:12px var(--mo)}
.adot{width:8px;height:8px;border-radius:50%;background:var(--ok);flex:none}
.meta{display:flex;justify-content:space-between;color:var(--mu);font-size:12px;margin-bottom:10px;font-variant-numeric:tabular-nums}
.grid{display:grid;grid-template-columns:1fr;gap:12px}
@media(min-width:768px){.grid{grid-template-columns:1fr 1fr}}
.card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:14px;cursor:pointer}
.top{margin-bottom:9px}.prov{font-size:15px;font-weight:600}.sub{font-size:11px;color:var(--mu);font-weight:500}
.dot{width:9px;height:9px;border-radius:50%;flex:none}
.dot.ok,.fill.ok{background:var(--ok)}.dot.warn,.fill.warn{background:var(--wa)}.dot.dead,.dot.error,.fill.dead,.fill.error{background:var(--er)}
.pct{font:700 17px var(--mo);font-variant-numeric:tabular-nums}
.btag{font-size:11px;color:var(--mu);font-weight:600;margin-left:4px}
.bar{height:7px;background:#1A2230;border-radius:99px;overflow:hidden;margin-bottom:9px}
.fill{height:100%;border-radius:99px;transition:width .25s ease}
.wpills{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:9px}
.wpill{flex:1 1 44%;padding:5px 8px;border-radius:8px;background:#0C0F16;border:1px solid var(--bd);font:11px var(--mo);font-variant-numeric:tabular-nums}
.wpill.lo{border-color:rgba(245,158,11,.45);color:#FDE68A}.wpill.zero{border-color:rgba(239,68,68,.5);color:#FECACA}
.foot{font-size:12px;color:var(--mu);font-variant-numeric:tabular-nums}.bad{color:var(--er);font-weight:600}
.accts{margin-top:9px;padding-top:9px;border-top:1px solid var(--bd);display:none;flex-direction:column;gap:6px}
.card.open .accts{display:flex}
.arow{gap:6px;font:12px var(--mo);font-variant-numeric:tabular-nums;color:#CBD5E1}.arow.dr{color:#86EFAC}
.arow .st{font-size:11px;padding:1px 6px;border-radius:6px}
.auth{max-width:420px;margin:28px auto 0;cursor:default}.auth h2{margin:0 0 6px;font-size:16px}
.auth p{margin:0 0 12px;color:var(--mu);font-size:13px;line-height:1.45}
.auth input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);font-size:14px;margin-bottom:10px}
.err{color:#FCA5A5;font-size:12px;margin-top:8px;min-height:16px}
.hide{display:none!important}
</style>
</head>
<body>
<div class="w">
<header>
  <div class="brand"><h1>QuotaVane</h1><span id="health-pill" class="pill hide"></span></div>
  <div class="acts"><button id="refresh-btn" class="pri hide" type="button">Refresh</button><button id="lock-btn" class="hide" type="button" title="Clear session token">Lock</button></div>
</header>
<div id="alert-banner" class="banner" role="alert"></div>
<div id="active-strip" class="act hide"></div>
<div id="meta" class="meta hide"><span id="updated"></span><span id="cache-tag"></span></div>
<main id="cards" class="grid"></main>
<section id="auth-box" class="card auth hide">
  <h2>Read-Only Access Token</h2>
  <p>Enter your QuotaVane read-only serve token. Stored in sessionStorage for this tab only — never enter your CLIProxyAPI management key.</p>
  <form id="auth-form">
    <input id="tok-in" type="password" autocomplete="off" spellcheck="false" placeholder="Read-only serve token" required>
    <button class="pri" type="submit" style="width:100%">Unlock View</button>
    <div id="auth-err" class="err"></div>
  </form>
</section>
</div>
<script>
(()=>{"use strict";
const K="qvane_ro_token",$=i=>document.getElementById(i),T=s=>document.createTextNode(s);
const E=(t,c,tx)=>{const e=document.createElement(t);if(c)e.className=c;if(tx!=null)e.textContent=tx;return e;};
const cards=$("cards"),authBox=$("auth-box"),authForm=$("auth-form"),tokIn=$("tok-in"),authErr=$("auth-err");
const banner=$("alert-banner"),actStrip=$("active-strip"),pill=$("health-pill"),meta=$("meta"),upd=$("updated"),ctag=$("cache-tag");
const rBtn=$("refresh-btn"),lBtn=$("lock-btn");
let cdUntil=0,timer=null,busy=false;
const getTok=()=>{try{return sessionStorage.getItem(K)||"";}catch(_){return "";}};
const setTok=v=>{try{v?sessionStorage.setItem(K,v):sessionStorage.removeItem(K);}catch(_){}};
function eatHash(){
  if(!location.hash)return;
  const t=new URLSearchParams(location.hash.slice(1)).get("token");
  if(t){setTok(t.trim());try{history.replaceState(null,"",location.pathname+location.search);}catch(_){}}
}
function fmtReset(iso){
  if(!iso)return "—";const ms=Date.parse(iso);if(!Number.isFinite(ms))return "—";
  const s=Math.floor((ms-Date.now())/1000);if(s<=0)return "now";if(s<60)return "<1m";
  const m=Math.floor(s/60);if(m<60)return m+"m";
  const h=Math.floor(m/60),rm=m%60;if(h<24)return rm?h+"h"+rm+"m":h+"h";
  const d=Math.floor(h/24),rh=h%24;return rh?d+"d"+rh+"h":d+"d";
}
function tickCd(){
  const rem=Math.max(0,Math.ceil((cdUntil-Date.now())/1000));
  if(busy){rBtn.disabled=true;rBtn.textContent="Refreshing...";return;}
  if(rem>0){rBtn.disabled=true;rBtn.textContent="Refresh ("+rem+"s)";}
  else{rBtn.disabled=false;rBtn.textContent="Refresh";if(timer){clearInterval(timer);timer=null;}}
}
function startCd(sec){
  if(!Number.isFinite(sec)||sec<=0){cdUntil=0;tickCd();return;}
  cdUntil=Date.now()+sec*1000;tickCd();if(!timer)timer=setInterval(tickCd,1000);
}
function showAuth(msg){
  authBox.classList.remove("hide");
  for(const x of [rBtn,lBtn,pill,meta,actStrip])x.classList.add("hide");
  banner.classList.remove("show");cards.textContent="";authErr.textContent=msg||"";tokIn.value="";
}
function render(snap){
  authBox.classList.add("hide");
  for(const x of [rBtn,lBtn,pill,meta])x.classList.remove("hide");
  pill.className="pill "+snap.health;pill.textContent=snap.health;
  upd.textContent="Fetched "+new Date(snap.fetchedAt).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",second:"2-digit"});
  ctag.textContent=snap.fromCache?(snap.stale?"stale cache":"cached"):"live";
  const deadPools=[];let deadCount=0;
  for(const p of snap.pools||[])if(p.deadAccounts>0){deadCount+=p.deadAccounts;deadPools.push(p.modelGroupLabel||p.provider);}
  banner.textContent="";
  if(deadCount>0){
    banner.append(E("b","","AUTH_DEAD ALERT: "),T(deadCount+" dead account"+(deadCount>1?"s":"")+" in "+deadPools.join(", ")+". Re-authenticate affected account(s)."));
    banner.classList.add("show");
  }else if(snap.errors&&snap.errors.length>0){
    const e=snap.errors[0];banner.append(E("b","",e.code+": "),T(e.message));banner.classList.add("show");
  }else banner.classList.remove("show");
  actStrip.textContent="";
  if(snap.activeUsage){
    const au=snap.activeUsage,tgt=au.model||au.modelGroup||au.provider||"active";
    actStrip.append(E("span","adot"),T("Active: "+tgt+(au.label?" · "+au.label:"")));
    actStrip.classList.remove("hide");
  }else actStrip.classList.add("hide");
  cards.textContent="";
  if(!snap.pools||!snap.pools.length){cards.append(E("div","card","No quota pools available."));return;}
  for(const pool of snap.pools){
    const c=E("article","card");c.addEventListener("click",()=>c.classList.toggle("open"));
    const eff=pool.effectiveRemainingPct!=null?pool.effectiveRemainingPct:pool.aggregateRemainingPct;
    const fam=pool.modelGroupLabel||pool.provider;
    const prov=E("div","prov");prov.append(E("span","dot "+pool.health),T(fam));
    if(pool.modelGroupLabel&&pool.provider&&pool.modelGroupLabel.toLowerCase()!==pool.provider.toLowerCase())prov.append(E("span","sub",pool.provider));
    const pct=E("div","pct",eff!=null?Math.round(eff)+"%":(pool.summaryNote||(pool.deadAccounts>0?"DEAD":"N/A")));
    if(eff!=null&&pool.bottleneckWindow)pct.append(E("span","btag",pool.bottleneckWindow));
    const top=E("div","top");top.append(prov,pct);c.append(top);
    const bar=E("div","bar"),fill=E("div","fill "+pool.health);
    fill.style.width=(eff!=null?Math.max(0,Math.min(100,eff)):(pool.health==="ok"?100:0))+"%";
    bar.append(fill);c.append(bar);
    const ws=(pool.windowSummaries||[]).filter(x=>x.window==="5h"||x.window==="7d"||x.window==="monthly");
    if(ws.length){
      const wp=E("div","wpills");
      for(const x of ws){
        const v=x.averageRemainingPct,p=E("div","wpill"+(v===0?" zero":(v!=null&&v<15?" lo":"")));
        p.append(E("span","",x.window+" "+(v!=null?Math.round(v)+"%":"—")),E("span","","↻"+fmtReset(x.soonestResetAt)));
        wp.append(p);
      }
      c.append(wp);
    }
    const cnt=E("span","",pool.healthyAccounts+"/"+pool.totalAccounts+" healthy");
    if(pool.deadAccounts>0)cnt.append(E("span","bad"," · "+pool.deadAccounts+" dead"));
    const foot=E("div","foot");foot.append(cnt,E("span","","↻ "+fmtReset(pool.soonestResetAt)));c.append(foot);
    const accts=E("div","accts");
    for(const a of pool.accounts||[]){
      const row=E("div","arow"+(a.isActiveDraining?" dr":""));
      const bs=a.buckets||[],b5=bs.find(b=>(b.windowKind||b.window)==="5h"),b7=bs.find(b=>(b.windowKind||b.window)==="7d"||(b.windowKind||b.window)==="monthly");
      let val="";
      if(b5||b7){if(b5&&b5.remainingPct!=null)val+="5h:"+Math.round(b5.remainingPct)+"% ";if(b7&&b7.remainingPct!=null)val+=(b7.windowKind||"7d")+":"+Math.round(b7.remainingPct)+"% ";}
      else if(a.remainingPct!=null)val=Math.round(a.remainingPct)+"% ";
      const rt=E("span");rt.append(T(val),E("span","st "+a.status,a.status));
      row.append(E("span","",(a.isActiveDraining?"▶ ":"")+a.label),rt);accts.append(row);
    }
    c.append(accts);cards.append(c);
  }
}
async function callApi(path,method){
  const tok=getTok();if(!tok){showAuth("");return;}
  busy=true;tickCd();
  try{
    const res=await fetch(path,{method,headers:{Authorization:"Bearer "+tok},cache:"no-store"});
    if(res.status===401){setTok("");showAuth("Invalid or expired read-only token.");return;}
    if(res.status===429){const ra=Number(res.headers.get("Retry-After")||"60");banner.textContent="Rate limited. Wait "+ra+"s.";banner.classList.add("show");startCd(ra);return;}
    if(!res.ok){banner.textContent="Server error (HTTP "+res.status+").";banner.classList.add("show");return;}
    const snap=await res.json();render(snap);
    const rem=Number(res.headers.get("X-Qvane-Cooldown-Remaining"));
    if(Number.isFinite(rem)&&rem>0)startCd(rem);
    else{const cd=Number(res.headers.get("X-Qvane-Cooldown-Seconds")||"90");startCd(Math.max(0,cd-Math.floor((Date.now()-Date.parse(snap.fetchedAt))/1000)));}
  }catch(_){banner.textContent="Unable to reach QuotaVane server.";banner.classList.add("show");}
  finally{busy=false;tickCd();}
}
authForm.addEventListener("submit",e=>{e.preventDefault();const v=tokIn.value.trim();if(!v)return;setTok(v);callApi("/api/summary.json","GET");});
rBtn.addEventListener("click",()=>callApi("/api/refresh","POST"));
lBtn.addEventListener("click",()=>{setTok("");startCd(0);showAuth("Session locked.");});
eatHash();if(getTok())callApi("/api/summary.json","GET");else showAuth("");
})();
</script>
</body>
</html>`;
}
