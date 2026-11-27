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
:root{--bg:#0A0A0C;--c:#131419;--bd:#222530;--tr:#1C1F2A;--tx:#F1F5F9;--mu:#94A3B8;--g:#10B981;--a:#F59E0B;--r:#EF4444;--cy:#22D3EE;--mo:ui-monospace,Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);font-family:system-ui,-apple-system,sans-serif;font-variant-numeric:tabular-nums;padding:max(14px,env(safe-area-inset-top)) max(14px,env(safe-area-inset-right)) max(22px,env(safe-area-inset-bottom)) max(14px,env(safe-area-inset-left))}
.w{max-width:720px;margin:0 auto}
header,.br,.ac,.at,.al,.ch,.tr,.cw,.fl,.mt{display:flex;align-items:center}
header,.at,.ch,.tr,.mt{justify-content:space-between}
header{gap:8px;margin-bottom:10px;flex-wrap:wrap}.br,.ac,.al,.cw,.mt{gap:6px;flex-wrap:wrap;min-width:0}
h1{margin:0;font-size:18px;letter-spacing:-.02em}
.pl,.st,.rp,.lp,.cd{font:700 11px/1.2 var(--mo);padding:3px 8px;border-radius:99px;white-space:nowrap}
.ok,.OK,.hi{color:var(--g)}.ok,.OK{background:rgba(16,185,129,.13)}
.warn,.WARN,.EXHAUSTED,.RATE_LIMITED,.mid{color:var(--a)}.warn,.WARN,.EXHAUSTED,.RATE_LIMITED{background:rgba(245,158,11,.13)}
.dead,.error,.AUTH_DEAD,.ERR,.UNKNOWN,.lo{color:var(--r)}.dead,.error,.AUTH_DEAD,.ERR,.UNKNOWN{background:rgba(239,68,68,.15)}
.rp{color:#CBD5E1;background:#1A1D26;border:1px solid var(--bd);font-weight:600}
.lp{color:var(--cy);background:rgba(34,211,238,.12);border:1px solid rgba(34,211,238,.32);font-size:10px}
button{appearance:none;border:1px solid var(--bd);background:var(--c);color:var(--tx);border-radius:10px;padding:7px 10px;font:600 12px system-ui,sans-serif;cursor:pointer;font-variant-numeric:tabular-nums}
button:disabled{opacity:.48;cursor:not-allowed}.pri{background:#1B1E28;border-color:#2D3242}
.bn{display:none;background:rgba(239,68,68,.15);border:1px solid rgba(239,68,68,.45);color:#FECACA;border-radius:12px;padding:10px 12px;margin-bottom:10px;font-size:12px}.bn.on{display:block}.bn b{color:#FCA5A5}
.mc,.card{background:var(--c);border:1px solid var(--bd);border-radius:12px;padding:10px 12px}
.mc,.fl{margin-bottom:10px}.kp{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px}
.k{background:#0E1016;border:1px solid var(--bd);border-radius:10px;padding:8px 10px;display:flex;justify-content:space-between;align-items:baseline;gap:6px;min-width:0}
.kl{font-size:11px;font-weight:600;color:var(--mu);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kv{font:700 15px var(--mo)}
.mt{color:var(--mu);font-size:11px;padding-top:7px;border-top:1px solid var(--bd)}
.fl{gap:6px}.fb{border-radius:99px;padding:5px 12px;color:var(--mu);background:#0E1016}.fb.on{color:var(--tx);background:#1E2230;border-color:#3B4256}
.sk,.cs{display:flex;flex-direction:column;gap:10px}.card{padding:12px 14px}
.at{gap:8px;margin-bottom:10px}.em{font:600 13px var(--mo);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cw{margin:-4px 0 9px}.cd{color:#FDE68A;background:rgba(245,158,11,.13);border:1px solid rgba(245,158,11,.35);font-weight:600}
.cat{padding-top:9px;border-top:1px solid rgba(255,255,255,.06)}.cat:first-child{padding-top:0;border-top:0}
.ch{margin-bottom:5px}.cn{font-size:13px;font-weight:600;color:#E2E8F0}
.tr{font:11px var(--mo);color:var(--mu);margin-bottom:4px;gap:8px}.tv{color:#E2E8F0;font-weight:600}
.bar7{height:6px;background:var(--tr);border-radius:99px;overflow:hidden;margin-bottom:6px}
.bar5{height:4px;background:var(--tr);border-radius:99px;overflow:hidden}
.f{height:100%;border-radius:99px;transition:width .35s cubic-bezier(.4,0,.2,1),background-color .25s ease}.f.hi{background:var(--g)}.f.mid{background:var(--a)}.f.lo{background:var(--r)}
.au{max-width:420px;margin:28px auto 0}.au h2{margin:0 0 6px;font-size:16px}.au p{margin:0 0 12px;color:var(--mu);font-size:13px}
.au input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);font-size:14px;margin-bottom:10px}
.er{color:#FCA5A5;font-size:12px;margin-top:8px;min-height:16px}.ft{text-align:center;margin-top:14px;font-size:12px}.ft a{color:var(--mu);text-decoration:none}.hd{display:none!important}
</style></head><body><div class="w">
<header><div class="br"><h1>QuotaVane</h1><span id="hp" class="pl hd"></span></div><div class="ac"><button id="copy-btn" class="hd" type="button">Copy</button><button id="rb" class="pri hd" type="button">Refresh</button></div></header>
<div id="bn" class="bn" role="alert"></div>
<section id="macro" class="mc hd"><div id="av" class="kp"></div><div class="mt"><span id="up"></span><span id="route-pill" class="rp hd"></span><span id="ct"></span></div></section>
<div id="fl" class="fl hd"><button type="button" class="fb on" data-f="all">All</button><button type="button" class="fb" data-f="live">Live</button><button type="button" class="fb" data-f="low">Low/Dead</button></div>
<main id="cd" class="sk"></main>
<footer id="ft" class="ft hd"><a id="lb" href="#">Lock / Sign Out</a></footer>
<section id="ab" class="card au hd"><h2>Read-Only Token</h2><p>Saved on this device in localStorage (read-only token only — never your management key).</p><form id="af"><input id="ti" type="password" autocomplete="off" placeholder="Read-only serve token" required><button class="pri" type="submit" style="width:100%">Unlock</button><div id="ae" class="er"></div></form></section>
</div><script>(()=>{"use strict";
const K="qvane_ro_token",$=i=>document.getElementById(i),T=s=>document.createTextNode(s),E=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e;};
const cd=$("cd"),ab=$("ab"),af=$("af"),ti=$("ti"),ae=$("ae"),bn=$("bn"),mc=$("macro"),av=$("av"),rp=$("route-pill"),hp=$("hp"),up=$("up"),ct=$("ct"),fl=$("fl"),cb=$("copy-btn"),rb=$("rb"),lb=$("lb"),ft=$("ft"),UI=[cb,rb,ft,hp,mc,fl];
let cu=0,tm=0,by=0,cf="all",ls=0,lc=[];
const gT=()=>{try{return localStorage.getItem(K)||"";}catch(_){return "";}},sT=v=>{try{v?localStorage.setItem(K,v):localStorage.removeItem(K);}catch(_){}};
const tr=p=>p==null?"lo":p>=70?"hi":p>=30?"mid":"lo",sv=s=>({AUTH_DEAD:6,ERR:5,RATE_LIMITED:4,EXHAUSTED:3,WARN:2,UNKNOWN:1,OK:0}[s]||0),gk=g=>({gemini:0,claude:1,codex:2}[g]||3);
const sr=a=>a.st==="AUTH_DEAD"?0:a.st==="ERR"||a.st==="UNKNOWN"?1:a.lv?2:3,bt=s=>s==="AUTH_DEAD"?"DEAD":s==="WARN"||s==="EXHAUSTED"?"LOW":s==="RATE_LIMITED"?"429":s;
const kn=(g,l)=>g==="gemini"||/^gemini/i.test(l)?"Gemini Pool":/claude.*gpt/i.test(l)||g==="claude"?"Claude & GPT Pool":l;
const cn=(g,l,p)=>g==="gemini"&&p==="antigravity"&&/^gemini$/i.test(l)?"Gemini Models":/claude.*gpt/i.test(l)?"Claude & GPT":l;
const mb=(c,p)=>{const b=E("div",c),f=E("div","f "+tr(p));f.style.width=(p!=null?Math.max(0,Math.min(100,p)):0)+"%";b.append(f);return b;};
const fr=iso=>{const d=iso?Date.parse(iso):NaN;if(!Number.isFinite(d))return "";const s=Math.floor((d-Date.now())/1e3);if(s<=0)return "now";if(s<60)return "<1m";const m=Math.floor(s/60);if(m<60)return m+"m";const h=Math.floor(m/60),rm=m%60;if(h<24)return rm?h+"h "+rm+"m":h+"h";const dy=Math.floor(h/24),rh=h%24;return rh?dy+"d "+rh+"h":dy+"d";};
const tc=()=>{const r=Math.max(0,Math.ceil((cu-Date.now())/1e3));rb.disabled=by||r>0;rb.textContent=by?"Refreshing...":r>0?"Refresh ("+r+"s)":"Refresh";if(!by&&r<=0&&tm){clearInterval(tm);tm=0;}};
const sc=s=>{cu=Number.isFinite(s)&&s>0?Date.now()+s*1e3:0;tc();if(cu&&!tm)tm=setInterval(tc,1e3);};
const sa=m=>{ab.classList.remove("hd");UI.forEach(x=>x.classList.add("hd"));bn.classList.remove("on");cd.textContent="";ae.textContent=m||"";ti.value="";};
function rc(){
const xs=lc.filter(a=>cf==="all"||(cf==="live"?a.lv:a.st!=="OK"));cd.textContent="";
if(!xs.length){cd.append(E("div","card",lc.length?"No matching accounts.":"No quota accounts."));return;}
for(const a of xs){
const el=E("article","card"),tp=E("div","at"),al=E("div","al");
al.append(E("span","em",a.lb));if(a.lv)al.append(E("span","lp",a.r10>0?"LIVE ("+a.r10+" req/10m)":"LIVE"));
tp.append(al,E("span","st "+a.st,bt(a.st)));el.append(tp);
if(a.cds.length){const w=E("div","cw");for(const x of a.cds){const r=fr(x.resetsAt);w.append(E("span","cd","⏳ "+x.model+(r?" · "+r:"")));}el.append(w);}
const cs=E("div","cs");
for(const c of a.cs){
const ce=E("div","cat"),ch=E("div","ch");ch.append(E("span","cn",c.n));ce.append(ch);
if(c.b7||c.b5){
if(c.b7){const p=c.b7.remainingPct,r=fr(c.b7.resetAt),row=E("div","tr");row.append(E("span","",c.b7.windowKind==="monthly"?"Monthly":"Weekly (7d)"),E("span","tv",(p!=null?Math.round(p)+"%":"—")+(r?" · "+r:"")));ce.append(row,mb("bar7",p));}
if(c.b5){const p=c.b5.remainingPct,r=fr(c.b5.resetAt),row=E("div","tr");row.append(E("span","","5h Session"),E("span","tv",(p!=null?Math.round(p)+"%":"—")+(r&&p!=null&&p<100?" · "+r:"")));ce.append(row,mb("bar5",p));}
}else{
const m=(c.bs||[]).find(b=>(b.unit==="usd"||b.unit==="credits")&&b.remaining!=null),row=E("div","tr"),v=c.ef!=null?Math.round(c.ef)+"%":m?(m.currency==="USD"||!m.currency?"$"+m.remaining.toFixed(2):m.remaining.toFixed(2)+" "+m.currency):bt(c.st);
row.append(E("span","","Quota"),E("span","tv",v));ce.append(row);if(c.ef!=null)ce.append(mb("bar7",c.ef));
}
cs.append(ce);}
el.append(cs);cd.append(el);}}
function rd(s){
ls=s;ab.classList.add("hd");UI.forEach(x=>x.classList.remove("hd"));
up.textContent="Fetched "+new Date(s.fetchedAt).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",second:"2-digit"});
ct.textContent=s.fromCache?(s.stale?"stale":"cached"):"live";
const ps=[...(s.pools||[])].sort((a,b)=>a.provider.localeCompare(b.provider)||gk((a.modelGroup||"").toLowerCase())-gk((b.modelGroup||"").toLowerCase()));
const mp=new Map(),now=Date.now(),dp=[];
for(const p of ps){
if(p.deadAccounts>0)dp.push(p.modelGroupLabel||p.provider);
const g=(p.modelGroup||p.provider||"").toLowerCase(),gl=p.modelGroupLabel||p.provider;
for(const a of p.accounts||[]){
let c=mp.get(a.id);
if(!c){c={id:a.id,pr:(a.provider||"").toLowerCase(),lb:a.label,st:a.status,lv:!!a.isActiveDraining,r10:a.recentRequests10m||0,cds:(a.cooldowns||[]).filter(x=>Date.parse(x.resetsAt)>now),cs:[]};mp.set(a.id,c);}
else{if(sv(a.status)>sv(c.st))c.st=a.status;if(a.isActiveDraining)c.lv=1;if(a.recentRequests10m>c.r10)c.r10=a.recentRequests10m;if(a.cooldowns&&a.cooldowns.length&&!c.cds.length)c.cds=a.cooldowns.filter(x=>Date.parse(x.resetsAt)>now);}
if(!c.cs.some(x=>x.g===g)){const bs=a.buckets?.length?a.buckets:(a.groups?.[0]?.buckets||[]);c.cs.push({g,n:cn(g,gl,c.pr),b7:bs.find(b=>(b.windowKind||b.window)==="7d")||bs.find(b=>(b.windowKind||b.window)==="monthly"),b5:bs.find(b=>(b.windowKind||b.window)==="5h"),ef:a.effectiveRemainingPct??a.remainingPct,bs,st:a.status});}
}}
lc=[...mp.values()];for(const a of lc)a.cs.sort((x,y)=>gk(x.g)-gk(y.g)||x.n.localeCompare(y.n));
lc.sort((a,b)=>sr(a)-sr(b)||(a.lv&&b.lv?b.r10-a.r10:0));
let ok=0,lw=0,dd=0,lv=0,ad=0;
for(const a of lc){if(a.st==="AUTH_DEAD"){ad++;dd++;}else if(a.st==="ERR"||a.st==="UNKNOWN")dd++;else{ok++;if(a.st!=="OK")lw++;}if(a.lv)lv++;}
const n=lc.length;
hp.className="pl "+(dd||s.health==="dead"||s.health==="error"?"dead":lw||s.health==="warn"?"warn":"ok");
hp.textContent=n?[ok+"/"+n+" OK",...(dd?[dd+" DEAD"]:[]),...(lw?[lw+" LOW"]:[])].join(" · "):s.health.toUpperCase();
bn.textContent="";
if(ad){bn.append(E("b","","AUTH_DEAD: "),T(ad+" dead in "+dp.join(", ")+". Re-auth required."));bn.classList.add("on");}
else if(s.errors?.length){bn.append(E("b","",s.errors[0].code+": "),T(s.errors[0].message));bn.classList.add("on");}
else bn.classList.remove("on");
av.textContent="";
for(const p of ps){const e=p.effectiveRemainingPct??p.aggregateRemainingPct,it=E("div","k"),v=e!=null?Math.round(e)+"%":(p.summaryNote||(p.deadAccounts?"DEAD":"N/A"));it.append(E("span","kl",kn((p.modelGroup||"").toLowerCase(),p.modelGroupLabel||p.provider)),E("span","kv "+(e!=null?tr(e):""),v));av.append(it);}
rp.classList.toggle("hd",!(s.routing?.badge));if(s.routing?.badge)rp.textContent=s.routing.badge;
const fb=fl.querySelectorAll("button");fb[0].textContent="All ("+n+")";fb[1].textContent="Live ("+lv+")";fb[2].textContent="Low/Dead ("+(lw+dd)+")";
rc();}
async function cp(){const x=ls?.shortText;if(!x)return;let ok=0;try{await navigator.clipboard.writeText(x);ok=1;}catch(_){}if(!ok){const t=E("textarea","");t.value=x;t.style.cssText="position:fixed;opacity:0";document.body.append(t);t.select();try{ok=document.execCommand("copy");}catch(_){}t.remove();}cb.textContent=ok?"Copied!":"Copy";setTimeout(()=>{cb.textContent="Copy";},1500);}
async function api(p,m){const t=gT();if(!t)return sa("");by=1;tc();try{const r=await fetch(p,{method:m,headers:{Authorization:"Bearer "+t},cache:"no-store"});if(r.status===401){sT("");return sa("Invalid or expired token.");}if(r.status===429){const ra=+r.headers.get("Retry-After")||60;bn.textContent="Rate limited. Wait "+ra+"s.";bn.classList.add("on");return sc(ra);}if(!r.ok){bn.textContent="Server error ("+r.status+").";bn.classList.add("on");return;}const s=await r.json();rd(s);const rem=+r.headers.get("X-Qvane-Cooldown-Remaining");sc(rem>0?rem:Math.max(0,(+r.headers.get("X-Qvane-Cooldown-Seconds")||90)-Math.floor((Date.now()-Date.parse(s.fetchedAt))/1e3)));}catch(_){bn.textContent="Unable to reach QuotaVane server.";bn.classList.add("on");}finally{by=0;tc();}}
fl.addEventListener("click",e=>{const b=e.target.closest("button[data-f]");if(!b)return;cf=b.dataset.f;fl.querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));rc();});
af.addEventListener("submit",e=>{e.preventDefault();const v=ti.value.trim();if(v){sT(v);api("/api/summary.json","GET");}});
cb.addEventListener("click",cp);rb.addEventListener("click",()=>api("/api/refresh","POST"));lb.addEventListener("click",e=>{e.preventDefault();sT("");sc(0);sa("Signed out.");});
if(location.hash){const t=new URLSearchParams(location.hash.slice(1)).get("token");if(t){sT(t.trim());try{history.replaceState(null,"",location.pathname+location.search);}catch(_){}}}
gT()?api("/api/summary.json","GET"):sa("");
})();</script></body></html>`;
}
