const INLINE_ICON_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>" +
  "<rect width='64' height='64' rx='14' fill='#0A0A0C'/>" +
  "<circle cx='32' cy='32' r='20' fill='none' stroke='#20232D' stroke-width='6'/>" +
  "<path d='M32 12 A20 20 0 1 1 14 41' fill='none' stroke='#10B981' stroke-width='6' stroke-linecap='round'/>" +
  "<circle cx='32' cy='32' r='5' fill='#10B981'/>" +
  "</svg>";

const INLINE_ICON_DATA_URI = `data:image/svg+xml,${encodeURIComponent(INLINE_ICON_SVG)}`;

export function renderManifestJson(): string {
  return JSON.stringify(
    {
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
    },
    null,
    2,
  );
}

export function renderPwaHtml(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0A0A0C"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><title>QuotaVane</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" type="image/svg+xml" href="${INLINE_ICON_DATA_URI}"><style>
:root{--bg:#0A0A0C;--card:#131419;--bd:#222530;--tr:#1C1F2A;--tx:#F1F5F9;--mu:#94A3B8;--em:#10B981;--emb:rgba(16,185,129,.13);--am:#F59E0B;--amb:rgba(245,158,11,.13);--cr:#EF4444;--crb:rgba(239,68,68,.15);--cy:#22D3EE;--cyb:rgba(34,211,238,.12);--mo:ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums;padding:max(14px,env(safe-area-inset-top)) 14px max(22px,env(safe-area-inset-bottom))}
.w{max-width:720px;margin:0 auto}
header,.brand,.acts,.mbar,.atop,.al,.cat-h,.trow,.cds{display:flex;align-items:center}
header,.atop,.cat-h,.trow{justify-content:space-between}
header{gap:10px;margin-bottom:10px}.brand,.acts,.al{gap:8px;min-width:0}
h1{margin:0;font-size:18px;font-weight:700;letter-spacing:-.02em}
.pill,.st,.rpill,.lpill,.cd{font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;white-space:nowrap}
.pill{text-transform:uppercase;letter-spacing:.04em}
.pill.ok,.st.OK,.c-hi{color:var(--em)}.pill.ok,.st.OK{background:var(--emb)}
.pill.warn,.st.WARN,.st.EXHAUSTED,.st.RATE_LIMITED,.c-mid{color:var(--am)}.pill.warn,.st.WARN,.st.EXHAUSTED,.st.RATE_LIMITED{background:var(--amb)}
.pill.dead,.pill.error,.st.AUTH_DEAD,.st.ERR,.st.UNKNOWN,.c-lo{color:var(--cr)}.pill.dead,.pill.error,.st.AUTH_DEAD,.st.ERR,.st.UNKNOWN{background:var(--crb)}
.rpill{color:#CBD5E1;background:#1A1D26;border:1px solid var(--bd);font:600 11px var(--mo)}
.lpill{color:var(--cy);background:var(--cyb);border:1px solid rgba(34,211,238,.32);font:700 10px var(--mo)}
button{appearance:none;border:1px solid var(--bd);background:var(--card);color:var(--tx);border-radius:10px;padding:7px 11px;font-size:12px;font-weight:600;cursor:pointer;font-variant-numeric:tabular-nums}
button:disabled{opacity:.48;cursor:not-allowed}button.pri{background:#1B1E28;border-color:#2D3242}
.banner{display:none;background:var(--crb);border:1px solid rgba(239,68,68,.45);color:#FECACA;border-radius:12px;padding:10px 12px;margin-bottom:10px;font-size:12px;line-height:1.45}.banner.show{display:block}.banner b{color:#FCA5A5}
.macro,.card{background:var(--card);border:1px solid var(--bd);border-radius:12px}
.macro{padding:10px 12px;margin-bottom:12px}.mbar{flex-wrap:wrap;gap:8px;justify-content:space-between}
.avgs{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.avg{background:#0E1016;border:1px solid var(--bd);border-radius:8px;padding:4px 8px;font:600 12px var(--mo)}.avg b{margin-left:5px}
.meta{display:flex;justify-content:space-between;color:var(--mu);font-size:11px;margin-top:8px;padding-top:7px;border-top:1px solid var(--bd)}
.stack,.cats{display:flex;flex-direction:column;gap:10px}.card{padding:12px 14px}
.atop{gap:8px;margin-bottom:10px}.em{font:600 13px var(--mo);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cds{flex-wrap:wrap;gap:6px;margin:-4px 0 9px}.cd{color:#FDE68A;background:var(--amb);border:1px solid rgba(245,158,11,.35);font:600 11px var(--mo)}
.cat{padding-top:9px;border-top:1px solid rgba(255,255,255,.06)}.cat:first-child{padding-top:0;border-top:0}
.cat-h{margin-bottom:5px;gap:8px}.cname{font-size:13px;font-weight:600;color:#E2E8F0}
.delta{font:600 11px var(--mo)}.delta.dn{color:var(--am)}.delta.up{color:var(--em)}
.trow{font:11px var(--mo);color:var(--mu);margin-bottom:4px;gap:8px}.trow .tv{color:#E2E8F0;font-weight:600}
.bar7{height:6px;background:var(--tr);border-radius:99px;overflow:hidden;margin-bottom:6px}
.bar5{height:4px;background:var(--tr);border-radius:99px;overflow:hidden}
.fill{height:100%;border-radius:99px;transition:width .25s ease}.fill.hi{background:var(--em)}.fill.mid{background:var(--am)}.fill.lo{background:var(--cr)}
.auth{max-width:420px;margin:28px auto 0}.auth h2{margin:0 0 6px;font-size:16px}.auth p{margin:0 0 12px;color:var(--mu);font-size:13px;line-height:1.45}
.auth input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);font-size:14px;margin-bottom:10px}
.err{color:#FCA5A5;font-size:12px;margin-top:8px;min-height:16px}.hide{display:none!important}
</style></head><body><div class="w">
<header><div class="brand"><h1>QuotaVane</h1><span id="health-pill" class="pill hide"></span></div><div class="acts"><button id="refresh-btn" class="pri hide" type="button">Refresh</button><button id="lock-btn" class="hide" type="button">Lock</button></div></header>
<div id="alert-banner" class="banner" role="alert"></div>
<section id="macro" class="macro hide"><div class="mbar"><div id="avgs" class="avgs"></div><span id="route-pill" class="rpill hide"></span></div><div class="meta"><span id="updated"></span><span id="cache-tag"></span></div></section>
<main id="cards" class="stack"></main>
<section id="auth-box" class="card auth hide"><h2>Read-Only Access Token</h2><p>Enter your QuotaVane read-only serve token (stored in sessionStorage for this tab only — never your CLIProxyAPI management key).</p><form id="auth-form"><input id="tok-in" type="password" autocomplete="off" spellcheck="false" placeholder="Read-only serve token" required><button class="pri" type="submit" style="width:100%">Unlock View</button><div id="auth-err" class="err"></div></form></section>
</div><script>(()=>{"use strict";
const K="qvane_ro_token",$=i=>document.getElementById(i),T=s=>document.createTextNode(s),E=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e;};
const cards=$("cards"),authBox=$("auth-box"),authForm=$("auth-form"),tokIn=$("tok-in"),authErr=$("auth-err"),banner=$("alert-banner"),macro=$("macro"),avgs=$("avgs"),rPill=$("route-pill"),pill=$("health-pill"),upd=$("updated"),ctag=$("cache-tag"),rBtn=$("refresh-btn"),lBtn=$("lock-btn");
let cdUntil=0,timer=null,busy=false;
const getTok=()=>{try{return sessionStorage.getItem(K)||"";}catch(_){return "";}};
const setTok=v=>{try{v?sessionStorage.setItem(K,v):sessionStorage.removeItem(K);}catch(_){}};
const tier=p=>p==null?"lo":p>=70?"hi":p>=30?"mid":"lo";
const sev=s=>({AUTH_DEAD:6,ERR:5,RATE_LIMITED:4,EXHAUSTED:3,WARN:2,UNKNOWN:1,OK:0}[s]||0);
const grk=g=>({gemini:0,claude:1,codex:2}[(g||"").toLowerCase()]??3);
function eatHash(){if(!location.hash)return;const t=new URLSearchParams(location.hash.slice(1)).get("token");if(t){setTok(t.trim());try{history.replaceState(null,"",location.pathname+location.search);}catch(_){}}}
function fmtReset(iso){if(!iso)return "";const ms=Date.parse(iso);if(!Number.isFinite(ms))return "";const s=Math.floor((ms-Date.now())/1000);if(s<=0)return "now";if(s<60)return "<1m";const m=Math.floor(s/60);if(m<60)return m+"m";const h=Math.floor(m/60),rm=m%60;if(h<24)return rm?h+"h "+rm+"m":h+"h";const d=Math.floor(h/24),rh=h%24;return rh?d+"d "+rh+"h":d+"d";}
function tickCd(){const r=Math.max(0,Math.ceil((cdUntil-Date.now())/1000));if(busy){rBtn.disabled=true;rBtn.textContent="Refreshing...";return;}if(r>0){rBtn.disabled=true;rBtn.textContent="Refresh ("+r+"s)";}else{rBtn.disabled=false;rBtn.textContent="Refresh";if(timer){clearInterval(timer);timer=null;}}}
function startCd(sec){if(!Number.isFinite(sec)||sec<=0){cdUntil=0;tickCd();return;}cdUntil=Date.now()+sec*1000;tickCd();if(!timer)timer=setInterval(tickCd,1000);}
function showAuth(msg){authBox.classList.remove("hide");[rBtn,lBtn,pill,macro].forEach(x=>x.classList.add("hide"));banner.classList.remove("show");cards.textContent="";authErr.textContent=msg||"";tokIn.value="";}
const catName=(g,l,p)=>g==="gemini"&&p==="antigravity"&&/^gemini$/i.test(l)?"Gemini Models":/claude.*gpt/i.test(l)?"Claude & GPT":l;
const mkBar=(c,p)=>{const b=E("div",c),f=E("div","fill "+tier(p));f.style.width=(p!=null?Math.max(0,Math.min(100,p)):0)+"%";b.append(f);return b;};
function render(snap){
authBox.classList.add("hide");[rBtn,lBtn,pill,macro].forEach(x=>x.classList.remove("hide"));
pill.className="pill "+snap.health;pill.textContent=snap.health;
upd.textContent="Fetched "+new Date(snap.fetchedAt).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",second:"2-digit"});
ctag.textContent=snap.fromCache?(snap.stale?"stale cache":"cached"):"live";
const deadIds=new Set(),deadPools=[];
for(const p of snap.pools||[]){if(p.deadAccounts>0)deadPools.push(p.modelGroupLabel||p.provider);for(const a of p.accounts||[])if(a.status==="AUTH_DEAD")deadIds.add(a.id);}
banner.textContent="";
if(deadIds.size>0){banner.append(E("b","","AUTH_DEAD ALERT: "),T(deadIds.size+" dead account"+(deadIds.size>1?"s":"")+" in "+deadPools.join(", ")+". Re-authenticate affected account(s)."));banner.classList.add("show");}
else if(snap.errors&&snap.errors.length){const e=snap.errors[0];banner.append(E("b","",e.code+": "),T(e.message));banner.classList.add("show");}
else banner.classList.remove("show");
const pools=[...(snap.pools||[])].sort((a,b)=>a.provider.localeCompare(b.provider)||grk(a.modelGroup)-grk(b.modelGroup));
avgs.textContent="";
for(const p of pools){const eff=p.effectiveRemainingPct!=null?p.effectiveRemainingPct:p.aggregateRemainingPct,item=E("span","avg",p.modelGroupLabel||p.provider),val=eff!=null?Math.round(eff)+"%":(p.summaryNote||(p.deadAccounts>0?"DEAD":"N/A"));item.append(E("b",eff!=null?"c-"+tier(eff):"",val));avgs.append(item);}
if(snap.routing&&snap.routing.badge){rPill.textContent=snap.routing.badge;rPill.classList.remove("hide");}else rPill.classList.add("hide");
const byId=new Map(),nowMs=Date.now();
for(const p of pools){
const gid=(p.modelGroup||p.provider||"").toLowerCase(),glbl=p.modelGroupLabel||p.provider;
for(const a of p.accounts||[]){
let c=byId.get(a.id);
if(!c){c={id:a.id,provider:(a.provider||"").toLowerCase(),label:a.label,status:a.status,live:!!a.isActiveDraining,r10:a.recentRequests10m,cds:(a.cooldowns||[]).filter(x=>Date.parse(x.resetsAt)>nowMs),cats:[]};byId.set(a.id,c);}
else{if(sev(a.status)>sev(c.status))c.status=a.status;if(a.isActiveDraining)c.live=true;if(a.recentRequests10m!=null&&(c.r10==null||a.recentRequests10m>c.r10))c.r10=a.recentRequests10m;if(a.cooldowns&&a.cooldowns.length&&!c.cds.length)c.cds=a.cooldowns.filter(x=>Date.parse(x.resetsAt)>nowMs);}
if(!c.cats.some(x=>x.gid===gid)){const bs=a.buckets&&a.buckets.length?a.buckets:(a.groups&&a.groups[0]?a.groups[0].buckets:[]),b7=bs.find(b=>(b.windowKind||b.window)==="7d")||bs.find(b=>(b.windowKind||b.window)==="monthly"),b5=bs.find(b=>(b.windowKind||b.window)==="5h"),g0=a.groups&&a.groups[0];c.cats.push({gid,name:catName(gid,glbl,c.provider),b7,b5,eff:a.effectiveRemainingPct!=null?a.effectiveRemainingPct:a.remainingPct,dPct:a.deltaPct!=null?a.deltaPct:(g0?g0.deltaPct:null),dMin:a.deltaWindowMin!=null?a.deltaWindowMin:(g0?g0.deltaWindowMin:null),bs,st:a.status});}
}}
cards.textContent="";if(!byId.size){cards.append(E("div","card","No quota accounts available."));return;}
for(const a of byId.values()){
a.cats.sort((x,y)=>grk(x.gid)-grk(y.gid)||x.name.localeCompare(y.name));
const card=E("article","card"),top=E("div","atop"),al=E("div","al");
al.append(E("span","em",a.label));if(a.live)al.append(E("span","lpill",a.r10>0?"LIVE ("+a.r10+" req/10m)":"LIVE"));
top.append(al,E("span","st "+a.status,a.status));card.append(top);
if(a.cds.length){const cds=E("div","cds");for(const cd of a.cds){const r=fmtReset(cd.resetsAt);cds.append(E("span","cd","⏳ "+cd.model+(r?" · "+r:"")));}card.append(cds);}
const cats=E("div","cats");
for(const cat of a.cats){
const ce=E("div","cat"),ch=E("div","cat-h");ch.append(E("span","cname",cat.name));
if(cat.dPct!=null&&Math.round(cat.dPct)!==0){const d=Math.round(cat.dPct);ch.append(E("span","delta "+(d<0?"dn":"up"),(d<0?"▼ ":"▲ +")+d+"%"+(cat.dMin?" in "+cat.dMin+"m":"")));}
ce.append(ch);
if(cat.b7||cat.b5){
if(cat.b7){const p7=cat.b7.remainingPct,r7=fmtReset(cat.b7.resetAt),tr=E("div","trow");tr.append(E("span","",cat.b7.windowKind==="monthly"?"Monthly":"Weekly (7d)"),E("span","tv",(p7!=null?Math.round(p7)+"%":"—")+(r7?" · "+r7:"")));ce.append(tr,mkBar("bar7",p7));}
if(cat.b5){const p5=cat.b5.remainingPct,r5=fmtReset(cat.b5.resetAt),tr=E("div","trow");tr.append(E("span","","5h Session"),E("span","tv",(p5!=null?Math.round(p5)+"%":"—")+(r5&&p5!=null&&p5<100?" · "+r5:"")));ce.append(tr,mkBar("bar5",p5));}
}else{
const mb=(cat.bs||[]).find(b=>(b.unit==="usd"||b.unit==="credits")&&b.remaining!=null),tr=E("div","trow"),val=cat.eff!=null?Math.round(cat.eff)+"%":mb?(mb.currency==="USD"||!mb.currency?"$"+mb.remaining.toFixed(2):mb.remaining.toFixed(2)+" "+mb.currency):cat.st;
tr.append(E("span","","Quota"),E("span","tv",val));ce.append(tr);if(cat.eff!=null)ce.append(mkBar("bar7",cat.eff));
}
cats.append(ce);}
card.append(cats);cards.append(card);}}
async function callApi(path,method){const tok=getTok();if(!tok){showAuth("");return;}busy=true;tickCd();try{const res=await fetch(path,{method,headers:{Authorization:"Bearer "+tok},cache:"no-store"});if(res.status===401){setTok("");showAuth("Invalid or expired read-only token.");return;}if(res.status===429){const ra=Number(res.headers.get("Retry-After")||"60");banner.textContent="Rate limited. Wait "+ra+"s.";banner.classList.add("show");startCd(ra);return;}if(!res.ok){banner.textContent="Server error (HTTP "+res.status+").";banner.classList.add("show");return;}const snap=await res.json();render(snap);const rem=Number(res.headers.get("X-Qvane-Cooldown-Remaining"));if(Number.isFinite(rem)&&rem>0)startCd(rem);else{const cd=Number(res.headers.get("X-Qvane-Cooldown-Seconds")||"90");startCd(Math.max(0,cd-Math.floor((Date.now()-Date.parse(snap.fetchedAt))/1000)));}}catch(_){banner.textContent="Unable to reach QuotaVane server.";banner.classList.add("show");}finally{busy=false;tickCd();}}
authForm.addEventListener("submit",e=>{e.preventDefault();const v=tokIn.value.trim();if(!v)return;setTok(v);callApi("/api/summary.json","GET");});
rBtn.addEventListener("click",()=>callApi("/api/refresh","POST"));
lBtn.addEventListener("click",()=>{setTok("");startCd(0);showAuth("Session locked.");});
eatHash();if(getTok())callApi("/api/summary.json","GET");else showAuth("");
})();</script></body></html>`;
}
