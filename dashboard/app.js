/* ============================================================================
   ACCESSORY STOCK BALANCING — front-end app logic
   Renders every section from the injected `D` object, applies role-based
   views + low-volume suppression, and drives filters/drilldowns.
   ============================================================================ */
"use strict";

/* ---------- small helpers ---------- */
const $  = (s, r=document)=>r.querySelector(s);
const $$ = (s, r=document)=>[...r.querySelectorAll(s)];
const money = n => "$" + Math.round(+n||0).toLocaleString();
const moneyK = n => { n=+n||0; return Math.abs(n)>=1000 ? "$"+(n/1000).toFixed(n>=100000?0:1)+"k" : "$"+Math.round(n); };
const num = n => (+n||0).toLocaleString();
const pct = n => (Math.round((+n||0)*1000)/10)+"%";
const esc = s => String(s==null?"":s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const el = (tag, cls, html)=>{const e=document.createElement(tag); if(cls)e.className=cls; if(html!=null)e.innerHTML=html; return e;};

const CFG = D.meta.config;
const SUPPRESS = D.data_quality.suppress_threshold || 5;

/* status -> badge class + color token */
const STAT = {
  "Critical Shortage":{b:"b-crit",  row:"row-crit", c:"var(--crit)"},
  "Understocked":     {b:"b-short", row:"row-short",c:"var(--short)"},
  "Balanced":         {b:"b-bal",   row:"",         c:"var(--bal)"},
  "Overstock":        {b:"b-over",  row:"row-over", c:"var(--over)"},
  "Dead Stock":       {b:"b-dead",  row:"row-dead", c:"var(--dead)"},
};
const CELLCOL = {red:"#d64545",rose:"#e3702d",amber:"#d9a429",slate:"#64748b",green:"#479e5b"};

/* ---------- store index ---------- */
const STORE = {};
D.stores.forEach(s=>STORE[s.sid]=s);
const MARKETS   = [...new Set(D.stores.map(s=>s.market))].sort();
const DISTRICTS = [...new Set(D.stores.map(s=>s.district))].sort();

/* ---------- state ---------- */
const state = { tab:"exec", role:"Executive", scope:"", market:"", district:"", store:"", cat:"", dev:"", urg:"", q:"" };

/* ============================================================================
   ROLE / SCOPE  — role sets the view ceiling; filter bar refines within.
   This is a view filter, not access control: the page holds all the data.
   ============================================================================ */
function visibleSids(){
  // returns a Set of sids the current role+scope is permitted to see
  if(state.role==="Store"   && state.scope) return new Set([state.scope]);
  if(state.role==="District"&& state.scope) return new Set(D.stores.filter(s=>s.district===state.scope).map(s=>s.sid));
  if(state.role==="Market"  && state.scope) return new Set(D.stores.filter(s=>s.market===state.scope).map(s=>s.sid));
  return new Set(D.stores.map(s=>s.sid)); // Executive or no scope chosen yet
}
function scopeNeedsSelection(){ return state.role!=="Executive" && !state.scope; }

/* effective store list after role-ceiling + filter-bar refinements */
function activeStores(){
  const vis = visibleSids();
  return D.stores.filter(s=> vis.has(s.sid)
    && (!state.market   || s.market===state.market)
    && (!state.district || s.district===state.district)
    && (!state.store    || s.sid===state.store));
}
function activeSidSet(){ return new Set(activeStores().map(s=>s.sid)); }

/* low-volume suppression guard: not enough sales sample to safely show demand */
function narrowGuard(stores){
  const sample = stores.reduce((a,s)=>a+(s.sold_hist||0),0);
  const tooNarrow = (stores.length>0 && sample < SUPPRESS);
  return { tooNarrow, sample, nStores:stores.length };
}

/* ============================================================================
   AGGREGATION  — recompute KPIs for the active scope from store + cell data
   ============================================================================ */
/* The store×device×category cube is the single granular source. Every scope is
   `sids ∩ category-filter ∩ device-filter` applied to it. */
function activeCube(){
  const sids = activeSidSet();
  return D.cube.filter(q=> sids.has(q.s)
    && (!state.cat || q.c===state.cat)
    && (!state.dev || q.d===state.dev));
}
/* per-store sums for the active scope (device/category aware) */
function storeAggMap(cube){
  const m={}; (cube||activeCube()).forEach(q=>{ const o=m[q.s]||(m[q.s]={exv:0,dead:0,miss:0,sh:0,u:0,iv:0,ns:0,ncrit:0});
    o.exv+=q.exv;o.dead+=q.dead;o.miss+=q.miss;o.sh+=q.sh;o.u+=q.u;o.iv+=q.iv;o.ns+=q.ns;o.ncrit+=q.ncrit; }); return m; }

function aggregate(){
  const stores = activeStores();
  const cube = activeCube();
  const sm = storeAggMap(cube);
  const a = { nStores:stores.length, inv_value:0, excess_value:0, dead_value:0, missed_value:0,
              shortage_units:0, n_crit:0, n_under:0, n_bal:0, n_over:0, n_dead:0, sold_14:0, inv_units:0,
              over_locations:0, short_locations:0 };
  stores.forEach(s=>{ const o=sm[s.sid];
    // whole-store classification counts (for the Logic class-bar context)
    a.n_crit+=s.n_crit; a.n_under+=s.n_under; a.n_bal+=s.n_bal; a.n_over+=s.n_over; a.n_dead+=s.n_dead;
    if(!o) return;
    a.inv_value+=o.iv; a.excess_value+=o.exv; a.dead_value+=o.dead; a.missed_value+=o.miss;
    a.shortage_units+=o.sh; a.inv_units+=o.u; a.sold_14+=o.ns;
    if(o.exv>=CFG.over_location_value)  a.over_locations++;   // device/category-aware excess
    if(o.ncrit>=CFG.short_location_lines)   a.short_locations++;  // device/category-aware critical count
  });
  const tf = activeTransfers();
  a.n_transfers = tf.length;
  a.transfer_units = tf.reduce((x,t)=>x+t.qty,0);
  a.sales_opportunity = tf.reduce((x,t)=>x+t.opp_value,0);
  a.guard = narrowGuard(stores);
  return a;
}
/* category rollup for active scope, from the cube (honors device filter) */
function catAgg(){
  const m = {};
  activeCube().forEach(c=>{ const o = m[c.c] || (m[c.c]={cat:c.c,u:0,exv:0,sh:0,miss:0,ns:0,low:0,n:0});
    o.u+=c.u; o.exv+=c.exv; o.sh+=c.sh; o.miss+=c.miss; o.ns+=c.ns; o.n++; if(c.low)o.low++; });
  const ref = {}; D.categories.forEach(c=>ref[c.cat]=c);
  return Object.values(m).map(o=>({...o, xfer_opp:(ref[o.cat]||{}).xfer_opp||0,
      stores_over:(ref[o.cat]||{}).stores_over||0, stores_short:(ref[o.cat]||{}).stores_short||0}))
    .sort((x,y)=>(y.exv+y.miss)-(x.exv+x.miss));
}
/* device-brand rollup for active scope, from the cube (honors category filter) */
function deviceAgg(){
  const m = {};
  activeCube().forEach(c=>{ const o = m[c.d] || (m[c.d]={dev:c.d,u:0,iv:0,exv:0,dead:0,sh:0,miss:0,ns:0,ncrit:0,low:0,n:0});
    o.u+=c.u; o.iv+=c.iv; o.exv+=c.exv; o.dead+=c.dead; o.sh+=c.sh; o.miss+=c.miss; o.ns+=c.ns; o.ncrit+=c.ncrit; o.n++; if(c.low)o.low++; });
  const ref = {}; D.devices.forEach(d=>ref[d.dev]=d);
  return Object.values(m).map(o=>({...o, xfer_opp:(ref[o.dev]||{}).xfer_opp||0,
      n_stores:(ref[o.dev]||{}).n_stores||0, top_models:(ref[o.dev]||{}).top_models||[]}))
    .sort((x,y)=>(y.exv+y.miss)-(x.exv+x.miss));
}
function activeTransfers(){
  const sids = activeSidSet();
  const full = state.role==="Executive" && !state.market && !state.district && !state.store;
  return D.transfers.filter(t=>{
    const touch = full || sids.has(t.src) || sids.has(t.dst);
    return touch
      && (!state.cat || t.cat===state.cat)
      && (!state.dev || t.dev===state.dev)
      && (!state.urg || t.urgency===state.urg)
      && (!state.q   || (t.sku+" "+t.name+" "+(t.dev_model||"")).toLowerCase().includes(state.q.toLowerCase()));
  });
}
function filterRows(rows){
  const sids = activeSidSet();
  const full = state.role==="Executive" && !state.market && !state.district && !state.store;
  return rows.filter(r=> (full || sids.has(r.sid))
    && (!state.cat || r.cat===state.cat)
    && (!state.dev || r.dev===state.dev)
    && (!state.q   || (r.sku+" "+r.name+" "+(r.dev_model||"")).toLowerCase().includes(state.q.toLowerCase())) );
}

/* ============================================================================
   RENDERERS
   ============================================================================ */
function badge(status){ const s=STAT[status]||{b:"b-muted"}; return `<span class="badge ${s.b}">${esc(status)}</span>`; }
function confMeter(c){ const col = c>=CFG.high_conf?"var(--bal)":c>=CFG.min_conf_to_show?"var(--over)":"var(--crit)";
  return `<span class="conf"><span class="conf__bar"><span class="conf__fill" style="width:${c}%;background:${col}"></span></span><span class="conf__n" style="color:${col}">${c}</span></span>`; }
function devChip(r){ const d=r.dev||"Universal"; const cls=d==="Universal"?"b-muted":"b-xfer";
  return `<span class="badge ${cls}" title="${esc(r.dev_model||d)}">${esc(d)}</span>${r.dev_model?`<div class="muted" style="font-size:10px;margin-top:2px">${esc(r.dev_model)}</div>`:""}`; }
/* reason / benefit text reconstructed from the transfer's structured evidence */
function txReason(t){ const e=t.evidence;
  const srcCover = e.src_velocity===0 ? "no recent sales" : `${Math.round(e.src_dos)} days of cover`;
  const dstState = e.dst_on_hand===0 ? "is out of stock" : `is down to ${Math.round(e.dst_dos)} days`;
  return `${t.src_name} holds ${e.src_on_hand} units (${srcCover}); ${t.dst_name} sells ~${(+e.dst_velocity).toFixed(2)}/day and ${dstState}. ${t.geo}.`; }
function txBenefit(t){ return `Relocates ${t.qty} idle unit(s) into proven demand: ~${money(t.opp_value)} revenue (${money(t.opp_profit)} margin) made sellable at the destination, clearing slow stock at the source.`; }

/* ---- 1. EXECUTIVE SUMMARY ---- */
function renderExec(){
  const a = aggregate();
  const sup = a.guard.tooNarrow;
  const mv = v => sup ? `<span class="masked">suppressed</span>` : v;
  const kpis = [
    ["k-over","Excess Inventory Value", money(a.excess_value), `${num(a.inv_units)} units on hand · ${pct(a.excess_value/(a.inv_value||1))} of value`],
    ["k-short","Shortage Opportunity", mv(money(a.missed_value)), `${num(a.shortage_units)} units below target across proven-demand SKUs`],
    ["k-xfer","Sales Unlocked by Balancing", mv(money(a.sales_opportunity)), `${num(a.transfer_units)} units · ${num(a.n_transfers)} transfer recs`],
    ["k-dead","Dead Stock (0 network sales)", money(a.dead_value), `${num(a.n_dead)} SKU-lines unsold network-wide in ${CFG.history_days}d`],
    ["k-over","Locations w/ Overstock", num(a.over_locations), `doors holding ≥ ${money(CFG.over_location_value)} excess accessory value`],
    ["k-crit","Locations w/ Critical Shortage", mv(num(a.short_locations)), `doors with ≥${CFG.short_location_lines} stocked-out, proven-demand SKUs`],
  ];
  const cats = catAgg().slice(0,5);
  const topSrc = activeStores().slice().sort((x,y)=>y.excess_value-x.excess_value).slice(0,5);
  const topDst = activeStores().filter(s=>s.missed_value>0).sort((x,y)=>y.missed_value-x.missed_value).slice(0,5);
  const nextFocus = D.exec_summary.next_focus;

  let h = `<div class="sec-head"><div><h2>Executive Summary</h2>
      <p>Company-wide accessory inventory position and the single biggest balancing levers, recomputed for your current scope. All figures aggregated; no transaction-level or personal data.</p></div>
      <div class="lede">Scope: <b>${esc(scopeLabel())}</b></div></div>`;
  h += `<div class="kpis">` + kpis.map(k=>`<div class="kpi ${k[0]}"><div class="kpi__l">${k[1]}</div><div class="kpi__v">${k[2]}</div><div class="kpi__s">${k[3]}</div></div>`).join("") + `</div>`;

  h += `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr));margin-top:16px">`;
  // top categories
  h += panelList("Top Categories Needing Action", cats.map((c,i)=>rrow(i+1,c.cat, c.stores_over+" over · "+c.stores_short+" short", moneyK(c.exv+c.miss))));
  // top sources
  h += panelList("Top Locations to Send Inventory FROM", topSrc.map((s,i)=>rrow(i+1,s.name, s.market, moneyK(s.excess_value))));
  // top destinations
  h += panelList("Top Locations to Send Inventory TO", topDst.length?topDst.map((s,i)=>rrow(i+1,s.name, s.market, sup?'<span class="masked">—</span>':moneyK(s.missed_value))) : [`<div class="empty">No proven-demand shortages in scope.</div>`]);
  h += `</div>`;

  // next focus banner
  h += `<div class="panel panel--pad" style="margin-top:16px;border-left:4px solid var(--accent)">
      <div class="subsec" style="margin:0 0 6px"><span class="bar"></span>Recommended Next Focus Area</div>
      <p style="margin:0;font-size:13.5px;color:var(--ink-2)">${esc(focusSentence(a,cats,topSrc,topDst))}</p></div>`;
  // replenishment callout (links the ordering workbook to the balancing story)
  if(D.ordering){ const O=D.ordering; const cp=O.order_total_value?Math.round(O.district_cover_value/O.order_total_value*100):0;
    h += `<div class="panel panel--pad" id="exec-order" style="margin-top:14px;border-left:4px solid var(--xfer);cursor:pointer">
      <div class="subsec" style="margin:0 0 6px"><span class="bar" style="background:var(--xfer)"></span>Replenishment This Cycle <small>· order forecast · ${esc(O.as_of)}</small></div>
      <p style="margin:0;font-size:13.5px;color:var(--ink-2)">Forecasted accessory order is <b>${money(O.order_total_value)}</b> (${num(O.order_total_units)} units, ${num(O.order_lines)} lines). An estimated <b style="color:var(--bal)">${money(O.district_cover_value)} (${cp}%)</b> can be filled by relocating existing same-district overstock — leaving a net purchase of <b style="color:var(--xfer)">${money(O.net_after_district)}</b>. <span class="muted">Open the Ordering &amp; Replenishment tab →</span></p></div>`;
  }
  $("#v-exec").innerHTML = h;
  if($("#exec-order")) $("#exec-order").addEventListener("click",()=>{document.querySelector('#tabs button[data-tab="order"]').click();});
}
function scopeLabel(){
  if(state.store) return STORE[state.store]?.name||state.store;
  if(state.district) return state.district+" (district)";
  if(state.market) return state.market+" (market)";
  if(state.role!=="Executive" && state.scope) return state.scope;
  return "Company-wide";
}
function focusSentence(a,cats,src,dst){
  if(a.guard.tooNarrow) return `This slice is below the ${SUPPRESS}-unit reporting threshold, so demand-based recommendations are suppressed. Broaden the scope to surface balancing opportunities.`;
  const c = cats[0], s = src[0], d = dst[0];
  let parts = [];
  if(c) parts.push(`Prioritize ${c.cat} — it carries the largest combined excess + unmet-demand gap (${money(c.exv+c.miss)}) in this scope`);
  if(s && d) parts.push(`the clearest single move is pulling idle stock from ${s.name} toward proven-demand doors like ${d.name}`);
  else if(s) parts.push(`${s.name} holds the most clearable excess (${money(s.excess_value)})`);
  parts.push(`${num(a.n_transfers)} data-backed transfers are queued, unlocking ~${money(a.sales_opportunity)} in sellable revenue`);
  return parts.join("; ") + ".";
}
function rrow(rank,nm,mk,vv){ return `<div class="rrow"><span class="rank">${rank}</span><div style="flex:1;min-width:0"><div class="nm">${esc(nm)}</div><div class="mk">${esc(mk)}</div></div><span class="vv">${vv}</span></div>`; }
function panelList(title, rowsHtml){ return `<div class="panel"><div class="panel__h"><h3>${esc(title)}</h3></div><div class="rowlist">${Array.isArray(rowsHtml)?rowsHtml.join(""):rowsHtml}</div></div>`; }

/* ---- 2. INVENTORY HEALTH ---- */
let healthSort = {k:"excess_value",dir:-1};
let heatMode = "cat";   // heatmap columns: "cat" or "dev"
function renderHealth(){
  const stores = activeStores();
  const cats = catAgg();
  const devs = deviceAgg();
  const sm = storeAggMap();   // device/category-aware per-store sums
  let h = `<div class="sec-head"><div><h2>Inventory Health Overview</h2>
      <p>The full picture — inventory by <b>device</b>, <b>store</b>, and <b>category</b>. On-hand, sell-through, excess, dead-stock and shortage risk, all honoring the active filters.</p></div></div>`;

  // ---- Inventory by Device ----
  h += `<div class="subsec"><span class="bar"></span>Inventory by Device <small>· accessory stock grouped by the handset it fits · click to filter</small></div>`;
  h += `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(225px,1fr))">`;
  const dmax = Math.max(1,...devs.map(d=>d.exv));
  devs.forEach(d=>{
    const st = d.ns/(d.ns+d.u||1);
    const on = state.dev===d.dev;
    h += `<div class="panel panel--pad dev-card" data-dev="${esc(d.dev)}" style="cursor:pointer;${on?'border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-bg)':''}">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <b style="font-size:13px">${esc(d.dev)}</b><span class="badge ${st>=CFG.sell_through_ok?'b-bal':'b-dead'}">${pct(st)} sell-thru</span></div>
        <div style="margin:9px 0 5px;height:7px;border-radius:4px;background:#eef1f4;overflow:hidden"><div style="height:100%;width:${Math.round(d.exv/dmax*100)}%;background:var(--xfer)"></div></div>
        <div class="muted" style="font-size:11.5px">${num(d.u)} on hand · ${moneyK(d.exv)} excess · ${num(d.sh)} short · ${num(d.ns)} sold 14d</div>
        ${d.top_models&&d.top_models.length?`<div class="muted" style="font-size:10.5px;margin-top:5px">Top: ${esc(d.top_models.slice(0,3).join(" · "))}</div>`:""}</div>`;
  });
  h += `</div>`;

  // ---- heatmap (Store/Market × Category OR × Device) ----
  h += `<div class="subsec" style="margin-top:22px"><span class="bar"></span>Imbalance Heatmap
      <small>· red = unmet demand · amber = excess · grey = dead stock</small></div>`;
  h += `<div class="panel"><div class="panel__h"><h3>${esc(heatRowDim().label)} × <span id="heat-coltitle">${heatMode==='cat'?'Category':'Device'}</span></h3>
      <div class="role-tabs" id="heat-toggle"><button data-m="cat" class="${heatMode==='cat'?'on':''}">By Category</button><button data-m="dev" class="${heatMode==='dev'?'on':''}">By Device</button></div></div>
      <div class="heat" id="heatmap"></div>
      <div class="heat-legend"><span><span class="sw" style="background:#d64545"></span>Shortage-heavy</span>
      <span><span class="sw" style="background:#eef1f4;border:1px solid #ddd"></span>Balanced</span>
      <span><span class="sw" style="background:#d9a429"></span>Excess-heavy</span>
      <span><span class="sw" style="background:#64748b"></span>Dead stock</span>
      <span class="muted">cell = excess $ (or missed $ if shortage dominant)</span></div></div>`;

  // ---- Device × Category matrix ----
  h += `<div class="subsec" style="margin-top:22px"><span class="bar"></span>Device × Category Matrix <small>· excess $ per device per category, company-wide</small></div>`;
  h += `<div class="panel"><div class="heat" id="devcat"></div></div>`;

  // ---- category health strip ----
  h += `<div class="subsec" style="margin-top:22px"><span class="bar"></span>Category Health <small>· ${cats.length} categories in scope</small></div>`;
  h += `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(225px,1fr))">`;
  const maxv = Math.max(1,...cats.map(c=>c.exv));
  cats.forEach(c=>{ const st = c.ns/(c.ns+c.u||1);
    h += `<div class="panel panel--pad"><div style="display:flex;justify-content:space-between;align-items:center">
        <b style="font-size:13px">${esc(c.cat)}</b><span class="badge ${st>=CFG.sell_through_ok?'b-bal':'b-dead'}">${pct(st)} sell-thru</span></div>
      <div style="margin:9px 0 4px;height:7px;border-radius:4px;background:#eef1f4;overflow:hidden"><div style="height:100%;width:${Math.round(c.exv/maxv*100)}%;background:var(--over)"></div></div>
      <div class="muted" style="font-size:11.5px">${num(c.u)} on hand · ${moneyK(c.exv)} excess · ${num(c.sh)} short · ${num(c.ns)} sold 14d</div></div>`; });
  h += `</div>`;

  // ---- location health table (device/category aware via storeAggMap) ----
  const devNote = (state.dev||state.cat) ? ` <small style="color:var(--xfer)">· filtered to ${esc([state.dev,state.cat].filter(Boolean).join(" · "))}</small>` : "";
  h += `<div class="subsec" style="margin-top:22px"><span class="bar"></span>Location Health <small>· ${stores.length} doors in scope</small>${devNote}</div>`;
  const cols = [["name","Location",0],["market","Market",0],["health","Health",1],["inv_units","On Hand",1],
    ["sell_through","Sell-Thru",1],["excess_value","Excess $",1],["dead_value","Dead $",1],
    ["missed_value","Missed $",1],["n_crit","Crit",1]];
  // build display rows: merge whole-store health/sell-through with cube-scoped values
  const drows = stores.map(s=>{ const o=sm[s.sid]||{u:0,exv:0,dead:0,miss:0,ncrit:0,ns:0};
    return {name:s.name, market:s.market, health:s.health, sell_through:s.sell_through,
            inv_units:o.u, excess_value:o.exv, dead_value:o.dead, missed_value:o.miss, n_crit:o.ncrit, _s:s}; });
  const sorted = drows.sort((x,y)=>{const k=healthSort.k; let av=x[k],bv=y[k];
    if(typeof av==="string")return healthSort.dir*av.localeCompare(bv); return healthSort.dir*((av||0)-(bv||0));});
  let rows = sorted.slice(0,200).map(s=>{
    const hc = s.health>=CFG.health_good?"var(--bal)":s.health>=CFG.health_watch?"var(--over)":"var(--crit)";
    return `<tr><td class="store">${esc(s.name)}</td><td class="muted">${esc(s.market)}</td>
      <td class="num"><b style="color:${hc}">${s.health}</b></td>
      <td class="num">${num(s.inv_units)}</td><td class="num">${pct(s.sell_through)}</td>
      <td class="num">${money(s.excess_value)}</td><td class="num">${money(s.dead_value)}</td>
      <td class="num">${money(s.missed_value)}</td>
      <td class="num">${s.n_crit?`<span class="badge b-crit">${s.n_crit}</span>`:"0"}</td></tr>`; }).join("");
  h += `<div class="panel"><div class="tablewrap"><table class="dt" id="health-tbl"><thead><tr>${
    cols.map(c=>`<th data-k="${c[0]}" class="${c[2]?'num':''}">${c[1]}<span class="ar"> ${healthSort.k===c[0]?(healthSort.dir<0?'▼':'▲'):'↕'}</span></th>`).join("")
    }</tr></thead><tbody>${rows||`<tr><td colspan="9" class="empty">No locations in scope.</td></tr>`}</tbody></table></div>
    <div class="tbl-foot">Showing ${Math.min(200,sorted.length)} of ${sorted.length} locations · click a header to sort · click a row for store drilldown</div></div>`;

  $("#v-health").innerHTML = h;
  renderHeatmap();
  renderDevCat();
  $$("#v-health .dev-card").forEach(c=>c.addEventListener("click",()=>{const d=c.dataset.dev; state.dev = state.dev===d?"":d; syncAll();}));
  $("#heat-toggle").addEventListener("click",e=>{const b=e.target.closest("button"); if(!b)return; heatMode=b.dataset.m;
    $$("#heat-toggle button").forEach(x=>x.classList.toggle("on",x===b)); $("#heat-coltitle").textContent=heatMode==='cat'?'Category':'Device'; renderHeatmap();});
  $("#health-tbl thead").addEventListener("click",e=>{const th=e.target.closest("th"); if(!th)return;
    const k=th.dataset.k; healthSort = {k, dir: healthSort.k===k?-healthSort.dir:( k==="name"||k==="market"?1:-1)}; renderHealth();});
  $$("#health-tbl tbody tr").forEach((tr,i)=>tr.addEventListener("click",()=>openStore(sorted[i]._s)));
}
function heatRowDim(){
  // pick the dimension one level below the current scope
  if(state.store || (state.role==="Store"&&state.scope)) return {dim:"store",label:"Store"};
  if(state.district|| (state.role==="District"&&state.scope)) return {dim:"store",label:"Store"};
  if(state.market || (state.role==="Market"&&state.scope)) return {dim:"district",label:"District"};
  return {dim:"market",label:"Market"};
}
/* generic cube heatmap: rows = rowDim (market/district/store), cols = colKey ('c' or 'd') */
function cubeHeat(hostId, cube, rowDimFn, colKey, colOrder, rowLabel){
  const groups = {};
  cube.forEach(q=>{ const s=STORE[q.s]; if(!s) return;
    const key = rowDimFn(s); const col = q[colKey];
    const g = groups[key] || (groups[key]={cells:{}});
    const cc = g.cells[col] || (g.cells[col]={exv:0,miss:0,sh:0,dead:0});
    cc.exv+=q.exv; cc.miss+=q.miss; cc.sh+=q.sh; cc.dead+=q.dead; });
  const present = new Set(); cube.forEach(q=>present.add(q[colKey]));
  const cols = colOrder.filter(c=>present.has(c));
  const keys = Object.keys(groups).sort((a,b)=>{
    const sa=Object.values(groups[a].cells).reduce((x,c)=>x+c.exv+c.miss,0);
    const sb=Object.values(groups[b].cells).reduce((x,c)=>x+c.exv+c.miss,0); return sb-sa; }).slice(0,40);
  const maxAbs = Math.max(1,...keys.flatMap(k=>cols.map(c=>{const cc=groups[k].cells[c]||{};return Math.max(cc.exv||0,cc.miss||0);})));
  let html = `<table><thead><tr><th class="rowlbl">${esc(rowLabel)}</th>${cols.map(c=>`<th>${esc(c.replace(/ &.*/,'').slice(0,11)||c.slice(0,11))}</th>`).join("")}</tr></thead><tbody>`;
  keys.forEach(k=>{
    html += `<tr><td class="rowlbl" title="${esc(k)}">${esc(k.length>22?k.slice(0,21)+'…':k)}</td>`;
    cols.forEach(c=>{ const cc=groups[k].cells[c];
      if(!cc || (cc.exv===0&&cc.miss===0&&cc.sh===0)){ html+=`<td style="background:#f4f6f8;color:#c3cad3">·</td>`; return; }
      let bg;
      if(cc.dead>cc.exv*0.6 && cc.miss<cc.exv){ bg="#64748b"; }
      else { const net=cc.exv-cc.miss; const inten=Math.min(1,Math.abs(net)/maxAbs);
        bg = net>=0 ? mix("#fbf2da","#bf8f15",inten) : mix("#fbe9e9","#c43b3b",inten); }
      const val = cc.exv>=cc.miss ? moneyK(cc.exv) : moneyK(cc.miss);
      const tip = `${k} · ${c}\nExcess ${money(cc.exv)} · Missed ${money(cc.miss)} · Short ${num(cc.sh)}u`;
      html += `<td style="background:${bg}" title="${esc(tip)}">${val}</td>`; });
    html += `</tr>`; });
  html += `</tbody></table>`;
  const host = $("#"+hostId); if(host) host.innerHTML = html;
}
function renderHeatmap(){
  const cube = activeCube();
  const dim = heatRowDim().dim;
  const rowFn = s => dim==="market"?s.market : dim==="district"?s.district : s.name;
  if(heatMode==="dev") cubeHeat("heatmap", cube, rowFn, "d", D.meta.device_brands, heatRowDim().label);
  else                 cubeHeat("heatmap", cube, rowFn, "c", D.meta.categories,    heatRowDim().label);
}
function renderDevCat(){
  // company-wide device × category from device_cat matrix, honoring active filters
  const cells = D.device_cat.filter(x=>(!state.dev||x.d===state.dev)&&(!state.cat||x.c===state.cat));
  const groups={}; cells.forEach(x=>{ const g=groups[x.d]||(groups[x.d]={cells:{}});
    g.cells[x.c]={exv:x.exv,miss:x.miss,sh:x.sh,dead:0}; });
  // reuse cubeHeat-style render but rows are devices
  const present=new Set(); cells.forEach(x=>present.add(x.c));
  const cols=D.meta.categories.filter(c=>present.has(c));
  const rows=D.meta.device_brands.filter(d=>groups[d]);
  const maxAbs=Math.max(1,...rows.flatMap(d=>cols.map(c=>{const cc=groups[d].cells[c]||{};return Math.max(cc.exv||0,cc.miss||0);})));
  let html=`<table><thead><tr><th class="rowlbl">Device</th>${cols.map(c=>`<th>${esc(c.replace(/ &.*/,'').slice(0,11))}</th>`).join("")}</tr></thead><tbody>`;
  rows.forEach(d=>{ html+=`<tr><td class="rowlbl">${esc(d)}</td>`;
    cols.forEach(c=>{ const cc=groups[d].cells[c];
      if(!cc||(cc.exv===0&&cc.miss===0&&cc.sh===0)){ html+=`<td style="background:#f4f6f8;color:#c3cad3">·</td>`; return; }
      const net=cc.exv-cc.miss; const inten=Math.min(1,Math.abs(net)/maxAbs);
      const bg = net>=0?mix("#fbf2da","#bf8f15",inten):mix("#fbe9e9","#c43b3b",inten);
      const val=cc.exv>=cc.miss?moneyK(cc.exv):moneyK(cc.miss);
      html+=`<td style="background:${bg}" title="${esc(d+' · '+c)}\nExcess ${money(cc.exv)} · Missed ${money(cc.miss)}">${val}</td>`; });
    html+=`</tr>`; });
  html+=`</tbody></table>`;
  const host=$("#devcat"); if(host) host.innerHTML=html;
}
function mix(a,b,t){ const pa=hx(a),pb=hx(b); const r=Math.round(pa[0]+(pb[0]-pa[0])*t),g=Math.round(pa[1]+(pb[1]-pa[1])*t),bl=Math.round(pa[2]+(pb[2]-pa[2])*t); return `rgb(${r},${g},${bl})`; }
function hx(h){ h=h.replace("#",""); return [parseInt(h.slice(0,2),16),parseInt(h.slice(2,4),16),parseInt(h.slice(4,6),16)]; }

/* ---- 3. BALANCING LOGIC ---- */
function renderLogic(){
  const a = aggregate();
  const totalClass = a.n_crit+a.n_under+a.n_bal+a.n_over+a.n_dead || 1;
  const seg = [["Critical Shortage",a.n_crit,"var(--crit)"],["Understocked",a.n_under,"var(--short)"],
    ["Balanced",a.n_bal,"var(--bal)"],["Overstock",a.n_over,"var(--over)"],["Dead Stock",a.n_dead,"var(--dead)"]];
  let h = `<div class="sec-head"><div><h2>Stock Balancing Logic</h2>
      <p>Every classification and transfer below is produced by the rules on this page. Thresholds shown are the live engine configuration.</p></div></div>`;

  h += `<div class="subsec"><span class="bar"></span>How each Store × SKU is classified</div>`;
  h += `<div class="classbar">${seg.map(s=>{const w=Math.max(s[1]/totalClass*100,s[1]?2:0); return w?`<div style="width:${w}%;background:${s[2]}" title="${s[0]}: ${num(s[1])}">${w>7?esc(s[0].split(" ")[0]):""}</div>`:"";}).join("")}</div>
    <div class="legendrow" style="margin-top:9px">${seg.map(s=>`<span><span class="sw" style="background:${s[2]}"></span>${esc(s[0])} · <b>${num(s[1])}</b></span>`).join("")}</div>`;

  h += `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(310px,1fr));margin-top:18px">`;
  h += `<div class="panel panel--pad">
    <div class="formula"><h4>Average Daily Sales (ADS)</h4><div class="eq">ADS₇ = units₇ / 7 &nbsp;·&nbsp; ADS₁₄ = units₁₄ / 14 &nbsp;·&nbsp; ADS₍long₎ = units / ${CFG.history_days}</div></div>
    <div class="formula"><h4>Weighted Demand (recency-weighted)</h4>
      <div class="eq">demand = ${CFG.demand_weights[0]}·ADS₇ + ${CFG.demand_weights[1]}·ADS₁₄ + ${CFG.demand_weights[2]}·ADS₍long₎</div>
      <div class="muted" style="font-size:11px;margin-top:6px">Only ${CFG.history_days} days of history are loaded, so longer-window velocity and seasonality are unavailable and the model is recency-weighted over what the data proves. Confidence is capped accordingly.</div></div>
    <div class="formula"><h4>Target Stock &amp; Excess / Shortage</h4>
      <div class="eq">target = ⌈demand × (${CFG.target_days}d cover + ${CFG.safety_days}d safety)⌉, min ${CFG.assortment_floor} display unit(s)
excess = onhand − target &nbsp;·&nbsp; shortage = target − onhand</div></div>
  </div>`;
  h += `<div class="panel panel--pad">
    <div class="subsec" style="margin-top:0"><span class="bar"></span>Classification thresholds</div>
    <div class="kv">
      <span class="k">Critical Shortage</span><span class="v">demand &gt; 0 &amp; on-hand = 0, or days-of-supply &lt; ${CFG.critical_dos}</span>
      <span class="k">Understocked</span><span class="v">on-hand &lt; target &amp; DOS &lt; ${CFG.understock_dos}</span>
      <span class="k">Balanced</span><span class="v">on-hand aligns with demand &amp; cover</span>
      <span class="k">Overstock</span><span class="v">DOS &gt; ${CFG.overstock_dos}, or non-mover above floor</span>
      <span class="k">Dead Stock</span><span class="v">0 sales network-wide in ${CFG.history_days}d, on-hand &gt; floor</span>
    </div>
    <div class="subsec"><span class="bar"></span>Velocity tiers (units/day, 14d)</div>
    <div class="kv"><span class="k">High</span><span class="v">≥ ${CFG.tier_high}</span>
      <span class="k">Medium</span><span class="v">≥ ${CFG.tier_med}</span>
      <span class="k">Low</span><span class="v">&gt; 0</span><span class="k">Stagnant</span><span class="v">= 0</span></div>
  </div>`;
  h += `</div>`;

  h += `<div class="subsec" style="margin-top:18px"><span class="bar"></span>Transfer guardrails — a move is only recommended when ALL hold</div>`;
  h += `<div class="grid" style="grid-template-columns:1fr 1fr"><div class="panel panel--pad"><ul class="rule-list">
      <li>Source has transferable <b>excess above target + safety</b> (spare ≥ ${CFG.donor_min_spare} units)</li>
      <li>Source sits on ≥ ${CFG.donor_min_dos} days of cover or has zero recent velocity</li>
      <li>Destination shows <b>proven demand</b> (≥ ${CFG.needer_min_vel}/day) and is below ${CFG.needer_min_dos} days cover</li>
      <li>Destination daily demand ≥ source daily demand (don't drain the better seller)</li>
      <li>Move is capped at about ${CFG.move_cap_days} days of cover at the destination</li>
      <li>Same-district / same-market routing preferred for logistics</li>
    </ul></div><div class="panel panel--pad"><ul class="rule-list">
      <li class="no">Never reduce a source below its target + safety stock</li>
      <li class="no">Never transfer a discontinued SKU</li>
      <li class="no">Never send to a store below the minimum daily demand</li>
      <li class="no">A destination with fewer than ${CFG.thin_sample_units} units sold is always marked High risk</li>
      <li class="no">Low-confidence (&lt; ${CFG.min_conf_to_show}) recs flagged "Review Required", not hidden</li>
      <li>Every rec ships with a full <b>Data Evidence</b> trail</li>
    </ul></div></div>`;

  h += `<div class="banner" style="margin-top:16px;border-left-color:var(--xfer)"><span class="ic">🧮</span><div>
      <b>Transfer Candidate Score</b> = excess available × shortage severity × demand confidence × geographic efficiency × margin/category priority.
      Recommendations are ranked by this score; the math and inputs for any single rec are visible in its Data Evidence drawer (Opportunity Engine tab).</div></div>`;
  $("#v-logic").innerHTML = h;
}

/* ---- 4. OPPORTUNITY ENGINE ---- */
let oppLimit = 24;
function renderOpp(){
  const tf = activeTransfers();
  const a = aggregate();
  let h = `<div class="sec-head"><div><h2>Opportunity Engine</h2>
      <p>Ranked, defensible balancing moves. Each shows source, destination, quantity, reason, expected benefit, confidence, risk, urgency — and a full Data Evidence trail. ${tf.length} recommendations in scope.</p></div></div>`;

  if(a.guard.tooNarrow){ h += narrowBanner(a); $("#v-opp").innerHTML=h; return; }

  // sub-summary panels
  const bySrc={},byDst={},byCat={};
  tf.forEach(t=>{ bySrc[t.src]=(bySrc[t.src]||0)+t.opp_value; byDst[t.dst]=(byDst[t.dst]||0)+t.opp_value; byCat[t.cat]=(byCat[t.cat]||0)+t.opp_value; });
  const top = (o,n=5)=>Object.entries(o).sort((a,b)=>b[1]-a[1]).slice(0,n);
  h += `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">`;
  h += panelList("Best Source Locations (pull from)", top(bySrc).map((e,i)=>rrow(i+1,STORE[e[0]]?.name||e[0],STORE[e[0]]?.market||"",moneyK(e[1]))));
  h += panelList("Best Destination Locations (send to)", top(byDst).map((e,i)=>rrow(i+1,STORE[e[0]]?.name||e[0],STORE[e[0]]?.market||"",moneyK(e[1]))));
  h += panelList("Best Categories to Rebalance", top(byCat).map((e,i)=>rrow(i+1,e[0],"movable revenue",moneyK(e[1]))));
  h += `</div>`;

  // urgency filter quickchips
  const urg = {Immediate:0,"This Week":0,Monitor:0}; tf.forEach(t=>urg[t.urgency]=(urg[t.urgency]||0)+1);
  h += `<div class="subsec" style="margin-top:20px"><span class="bar"></span>Highest-Value Recommendations
      <small>· <span class="badge u-Immediate">${urg.Immediate||0} Immediate</span> <span class="badge u-ThisWeek">${urg["This Week"]||0} This Week</span> <span class="badge u-Monitor">${urg.Monitor||0} Monitor</span></small></div>`;

  const shown = tf.slice(0,oppLimit);
  h += `<div class="opp-grid">` + shown.map(oppCard).join("") + `</div>`;
  if(tf.length>oppLimit) h += `<div style="text-align:center;margin-top:16px"><button class="fb-reset" id="opp-more">Show more (${tf.length-oppLimit} remaining)</button></div>`;
  if(!tf.length) h += `<div class="empty">No transfer recommendations match the current scope and filters.</div>`;
  $("#v-opp").innerHTML = h;
  if($("#opp-more")) $("#opp-more").addEventListener("click",()=>{oppLimit+=24;renderOpp();});
  $$("#v-opp .evbtn").forEach((b)=>b.addEventListener("click",()=>openEvidence(+b.dataset.i)));
}
function oppCard(t){ const i = D.transfers.indexOf(t);
  return `<div class="opp ${t.low_conf?'lowconf':''}">
    <div class="opp__top"><div class="opp__route"><span class="s" title="${esc(t.src_name)}">${esc(t.src_name)}</span><span class="arr">→</span><span class="s" title="${esc(t.dst_name)}">${esc(t.dst_name)}</span></div>
      <span class="badge u-${t.urgency.replace(/\s/g,'')}">${esc(t.urgency)}</span></div>
    <div class="opp__body">
      <div class="opp__sku">${esc(t.name)}</div><div class="muted" style="font-size:11px">${esc(t.cat)} · ${esc(t.sku)} · ${esc(t.geo)}</div>
      <div class="opp__meta" style="margin:6px 0 0"><span class="badge ${t.dev&&t.dev!=='Universal'?'b-xfer':'b-muted'}">${esc(t.dev||'Universal')}${t.dev_model?' · '+esc(t.dev_model):''}</span></div>
      <div class="opp__qty"><b>${t.qty}</b><span class="muted">units · ${money(t.opp_value)} revenue · ${money(t.opp_profit)} margin</span></div>
      <div class="opp__meta"><span class="badge risk-${t.risk}">${t.risk} risk</span>${confMeter(t.conf)}${t.low_conf?'<span class="badge b-over">Review Required</span>':''}</div>
      <div class="opp__reason">${esc(txReason(t))}</div>
      <div class="opp__benefit">↑ ${esc(txBenefit(t))}</div>
    </div>
    <div class="opp__foot"><span class="muted" style="font-size:11px">Src spare after: <b>${t.src_excess_after}</b> · Dst gap after: <b>${t.dst_gap_after}</b></span>
      <button class="evbtn" data-i="${i}">Data Evidence ▸</button></div></div>`;
}

/* ---- 4b. ORDERING & REPLENISHMENT ---- */
let orderVendor="", orderSort={k:"order_value",d:-1};
function orderPicklist(){
  const O=D.ordering; if(!O) return [];
  const sids=activeSidSet();
  const full = state.role==="Executive" && !state.market && !state.district && !state.store;
  return O.picklist.filter(r=> (full||sids.has(r.sid))
    && (!state.dev || r.brand===state.dev)
    && (!orderVendor || r.vendor===orderVendor)
    && (!state.q || (r.model+" "+r.type+" "+r.pname+" "+r.vsku).toLowerCase().includes(state.q.toLowerCase())) );
}
function renderOrder(){
  const O=D.ordering;
  if(!O){ $("#v-order").innerHTML=`<div class="empty">No ordering data loaded. Run <code>ordering/transfer_before_order.py</code> against the latest order forecast.</div>`; return; }
  const coverPct = O.order_total_value? Math.round(O.district_cover_value/O.order_total_value*100):0;
  const netPct = 100-coverPct;
  const netCeilPct = O.order_total_value? Math.round(O.network_cover_value/O.order_total_value*100):0;

  let h = `<div class="sec-head"><div><h2>Ordering &amp; Replenishment</h2>
      <p>The forecasted purchase order from the order-forecast workbook — and how much of it can be filled by <b>relocating internal overstock instead of buying</b>. Source: ${esc(O.workbook)} · as of ${esc(O.as_of)}.</p></div>
      <div class="lede">Company-wide forecast</div></div>`;

  // ---- reconciliation hero ----
  h += `<div class="panel panel--pad" style="border-left:4px solid var(--xfer);margin-bottom:14px">
    <div class="subsec" style="margin:0 0 10px"><span class="bar"></span>Transfer-Before-Order Reconciliation</div>
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px;align-items:baseline">
      <div><span class="muted" style="font-size:12px">Forecasted order this cycle</span><div style="font-size:30px;font-weight:800">${money(O.order_total_value)}</div>
        <span class="muted" style="font-size:11.5px">${num(O.order_total_units)} units · ${num(O.order_lines)} lines · ${O.n_stores} stores</span></div>
      <div style="text-align:right"><span class="muted" style="font-size:12px">Net to actually buy (after same-district transfers)</span>
        <div style="font-size:30px;font-weight:800;color:var(--xfer)">${money(O.net_after_district)}</div>
        <span class="badge b-bal">${coverPct}% coverable internally</span></div>
    </div>
    <div style="display:flex;height:30px;border-radius:8px;overflow:hidden;border:1px solid var(--line);margin:14px 0 8px">
      <div style="width:${coverPct}%;background:var(--bal);display:flex;align-items:center;justify-content:center;color:#fff;font-size:11px;font-weight:800">${coverPct>8?'Transfer '+money(O.district_cover_value):''}</div>
      <div style="width:${netPct}%;background:var(--xfer);display:flex;align-items:center;justify-content:center;color:#fff;font-size:11px;font-weight:800">${netPct>8?'Buy '+money(O.net_after_district):''}</div>
    </div>
    <div class="legendrow"><span><span class="sw" style="background:var(--bal)"></span>Coverable by <b>same-district</b> transfer — ${money(O.district_cover_value)}</span>
      <span><span class="sw" style="background:var(--xfer)"></span>Net purchase required — ${money(O.net_after_district)}</span>
      <span class="muted">Network-wide ceiling: ${money(O.network_cover_value)} (${netCeilPct}%) coverable if transfers cross districts</span></div>
    <div class="ev-note" style="margin-top:8px">Coverable = order quantity for a device + accessory type that already exists as transferable overstock in the same district (a store keeps ${O.cover_days}d of demand, never less than ${O.display_min} unit(s); the rest is movable). Colors/exact variants may differ, so treat this as the internal-coverage ceiling and confirm against the picklist before cutting the PO.</div>
  </div>`;

  // ---- KPIs ----
  const kpis=[
    ["k-xfer","Forecasted Order",money(O.order_total_value),`${num(O.order_total_units)} units across ${num(O.order_lines)} lines`],
    ["k-bal","Coverable by Transfer",money(O.district_cover_value),`${coverPct}% — relocate, don't buy (same district)`],
    ["k-xfer","Net Purchase Needed",money(O.net_after_district),`the floor after internal transfers`],
    ["k-over","Largest Vendor",O.by_vendor[0]?esc(O.by_vendor[0].vendor):"—",O.by_vendor[0]?money(O.by_vendor[0].order_value)+" forecast":""],
  ];
  h+=`<div class="kpis">`+kpis.map(k=>`<div class="kpi ${k[0]}"><div class="kpi__l">${k[1]}</div><div class="kpi__v">${k[2]}</div><div class="kpi__s">${k[3]}</div></div>`).join("")+`</div>`;

  // ---- by vendor + by category ----
  h+=`<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(280px,1fr));margin-top:16px">`;
  const vmax=Math.max(1,...O.by_vendor.map(v=>v.order_value));
  h+=`<div class="panel"><div class="panel__h"><h3>Order by Vendor</h3><span class="sub">where the PO goes</span></div><div class="rowlist">`+
    O.by_vendor.map((v,i)=>`<div class="rrow"><span class="rank">${i+1}</span><div style="flex:1;min-width:0"><div class="nm">${esc(v.vendor)}</div>
      <div style="height:6px;border-radius:3px;background:#eef1f4;margin-top:5px;overflow:hidden"><div style="height:100%;width:${Math.round(v.order_value/vmax*100)}%;background:var(--xfer)"></div></div>
      <div class="mk">${num(v.units)} units · ${num(v.lines)} lines</div></div><span class="vv">${money(v.order_value)}</span></div>`).join("")+`</div></div>`;
  const cmax=Math.max(1,...O.by_cat.map(c=>c.order_value));
  h+=`<div class="panel"><div class="panel__h"><h3>Order by Category</h3><span class="sub">${O.by_cat.length} categories</span></div><div class="rowlist">`+
    O.by_cat.map((c,i)=>`<div class="rrow"><span class="rank">${i+1}</span><div style="flex:1;min-width:0"><div class="nm">${esc(c.cat)}</div>
      <div style="height:6px;border-radius:3px;background:#eef1f4;margin-top:5px;overflow:hidden"><div style="height:100%;width:${Math.round(c.order_value/cmax*100)}%;background:var(--over)"></div></div>
      <div class="mk">${num(c.units)} units</div></div><span class="vv">${money(c.order_value)}</span></div>`).join("")+`</div></div>`;
  h+=`</div>`;

  // ---- by device line table (with reconciliation) ----
  h+=`<div class="subsec" style="margin-top:22px"><span class="bar"></span>Order by Device Line <small>· order vs. internal surplus vs. net buy · company-wide</small></div>`;
  const dcols=[["model","Device Line",0],["order_value","Order $",1],["order_units","Units",1],["sales30","30d Sales",1],
    ["weeks_on_hand","Wks on Hand",1],["surplus_units","Surplus Units",1],["cover_value","Coverable $",1],["net_value","Net Buy $",1]];
  const dsorted=O.by_device.slice().sort((x,y)=>{const k=orderSort.k;let av=x[k],bv=y[k];
    if(typeof av==="string")return orderSort.d*String(av).localeCompare(String(bv));return orderSort.d*((av||0)-(bv||0));});
  h+=`<div class="panel"><div class="tablewrap" style="max-height:520px"><table class="dt" id="ord-dev"><thead><tr>${
    dcols.map(c=>`<th data-k="${c[0]}" class="${c[2]?'num':''}">${c[1]}<span class="ar"> ${orderSort.k===c[0]?(orderSort.d<0?'▼':'▲'):'↕'}</span></th>`).join("")
  }</tr></thead><tbody>`+dsorted.map(d=>`<tr><td class="store">${esc(d.model)}<div class="muted" style="font-size:10px;font-weight:400">${esc(d.brand)}</div></td>
    <td class="num"><b>${money(d.order_value)}</b></td><td class="num">${num(d.order_units)}</td><td class="num">${num(d.sales30)}</td>
    <td class="num">${d.weeks_on_hand==null?'—':d.weeks_on_hand}</td><td class="num">${num(d.surplus_units)}</td>
    <td class="num" style="color:var(--bal)">${money(d.cover_value)}</td><td class="num"><b style="color:var(--xfer)">${money(d.net_value)}</b></td></tr>`).join("")
  +`</tbody></table></div></div>`;

  // ---- order picklist (filterable) ----
  const pl=orderPicklist();
  const ptot=pl.reduce((a,r)=>a+r.tcost,0), punits=pl.reduce((a,r)=>a+r.order,0);
  const vendors=[...new Set(O.picklist.map(r=>r.vendor))];
  h+=`<div class="subsec" style="margin-top:22px"><span class="bar"></span>Order Picklist <small>· the actual order lines · respects scope, device &amp; search filters</small></div>`;
  h+=`<div class="panel"><div class="panel__h" style="flex-wrap:wrap;gap:8px">
      <div class="role-tabs" id="ord-vend"><button data-v="" class="${orderVendor===''?'on':''}">All vendors</button>${vendors.map(v=>`<button data-v="${esc(v)}" class="${orderVendor===v?'on':''}">${esc(v)}</button>`).join("")}</div>
      <span class="sub"><b style="color:var(--ink);font-size:14px">${money(ptot)}</b> · ${num(punits)} units · ${num(pl.length)} lines in view</span></div>`;
  const pcols=["Store","Device","Type / Color","Product","Qty","Vendor","Unit $","Total $","30d"];
  const psorted=pl.slice().sort((a,b)=>b.tcost-a.tcost).slice(0,250);
  h+=`<div class="tablewrap" style="max-height:560px"><table class="dt"><thead><tr>${pcols.map((c,i)=>`<th class="${i>=4&&i!==5&&i!==2&&i!==3?'num':''}">${c}</th>`).join("")}</tr></thead><tbody>`+
    psorted.map(r=>{const s=STORE[r.sid]||{};return `<tr><td class="store">${esc(s.name||r.sid)}<div class="muted" style="font-size:10px">${esc(s.market||'')}</div></td>
      <td>${r.brand&&r.brand!=='Universal'?`<span class="badge b-xfer">${esc(r.model)}</span>`:`<span class="badge b-muted">${esc(r.model)}</span>`}</td>
      <td>${esc(r.type)}<div class="muted" style="font-size:10px">${esc(r.color)}</div></td>
      <td class="name" style="font-weight:400">${esc(r.pname)}<div class="muted" style="font-size:10px">${esc(r.vsku)}</div></td>
      <td class="num"><b>${r.order}</b></td><td class="muted">${esc(r.vendor)}</td>
      <td class="num">${money(r.ucost)}</td><td class="num"><b>${money(r.tcost)}</b></td><td class="num">${r.s30}</td></tr>`;}).join("")
    +`</tbody></table></div><div class="tbl-foot">Showing ${Math.min(250,pl.length)} of ${num(pl.length)} order lines (largest $ first) · scope: ${esc(scopeLabel())}</div></div>`;

  $("#v-order").innerHTML=h;
  $("#ord-dev thead").addEventListener("click",e=>{const th=e.target.closest("th");if(!th||!th.dataset.k)return;
    orderSort.d=orderSort.k===th.dataset.k?-orderSort.d:-1;orderSort.k=th.dataset.k;renderOrder();});
  $("#ord-vend").addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;orderVendor=b.dataset.v;renderOrder();});
}

/* ---- 5. FOCUS AREAS ---- */
function renderFocus(){
  const F = D.focus; const a = aggregate();
  let h = `<div class="sec-head"><div><h2>Where to Focus Next</h2>
      <p>The highest-leverage places to act this week — over-stocked donors, demand-rich destinations, misaligned territories, and plain-English insight cards generated directly from the data.</p></div></div>`;

  // insight cards
  h += `<div class="insights">` + F.insight_cards.map(ic=>`<div class="insight k-${ic.kind||'category'}"><span class="ic">${ic.kind==='market'?'🗺️':ic.kind==='overstock'?'📦':'💡'}</span><p>${esc(ic.text)}</p></div>`).join("") + `</div>`;

  h += `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr));margin-top:18px">`;
  h += panelList("Top 5 Overstock Locations (most opportunity)", F.top_overstock.map((s,i)=>rrow(i+1,s.name,s.market+" · "+s.n_dead+" dead lines",moneyK(s.excess_value))));
  h += panelList("Top 5 Shortage Locations (convert to sales)", F.top_shortage.map((s,i)=>rrow(i+1,s.name,s.market+" · "+s.n_crit+" critical",moneyK(s.missed_value))));
  h += panelList("Top 5 Categories — Balancing Upside", F.top_categories.map((c,i)=>rrow(i+1,c.cat,c.stores_over+" over · "+c.stores_short+" short",moneyK(c.xfer_opp))));
  h += `</div>`;

  // quadrant: strong/weak
  h += `<div class="subsec" style="margin-top:22px"><span class="bar"></span>Demand × Inventory Quadrants</div>`;
  h += `<div class="quad">
    <div class="q qa"><h4>🔥 Strong demand · low inventory <span class="badge b-crit">act now</span></h4>
      <div class="rowlist" style="margin-top:8px">${F.strong_demand_low_inv.map((s,i)=>rrow(i+1,s.name,s.market+" · "+pct(s.sell_through)+" sell-thru",moneyK(s.missed_value))).join("")||'<div class="empty">None flagged.</div>'}</div></div>
    <div class="q qb"><h4>🧊 Weak demand · excess inventory <span class="badge b-over">clear / pull</span></h4>
      <div class="rowlist" style="margin-top:8px">${F.weak_demand_excess_inv.map((s,i)=>rrow(i+1,s.name,s.market+" · "+pct(s.sell_through)+" sell-thru",moneyK(s.excess_value))).join("")||'<div class="empty">None flagged.</div>'}</div></div>
  </div>`;

  // misaligned markets / districts
  h += `<div class="subsec" style="margin-top:22px"><span class="bar"></span>Most Misaligned Territories <small>· excess supply vs unmet demand</small></div>`;
  h += `<div class="grid" style="grid-template-columns:1fr 1fr">`;
  h += territoryPanel("Markets", F.misaligned_markets);
  h += territoryPanel("Districts", F.misaligned_districts);
  h += `</div>`;
  $("#v-focus").innerHTML = h;
}
function territoryPanel(label, arr){
  const max = Math.max(1,...arr.map(t=>t.imbalance));
  return `<div class="panel"><div class="panel__h"><h3>${label}</h3><span class="sub">imbalance = excess + unmet demand</span></div><div class="rowlist">`
    + arr.map((t,i)=>`<div class="rrow"><span class="rank">${i+1}</span><div style="flex:1;min-width:0">
        <div class="nm">${esc(t.name)}</div>
        <div style="height:6px;border-radius:3px;background:#eef1f4;margin-top:5px;display:flex;overflow:hidden">
          <div style="width:${Math.round(t.excess_value/max*100)}%;background:var(--over)"></div>
          <div style="width:${Math.round(t.missed_value/max*100)}%;background:var(--crit)"></div></div>
        <div class="mk">${moneyK(t.excess_value)} excess · ${moneyK(t.missed_value)} unmet · ${t.n_stores} stores</div></div>
        <span class="vv">${moneyK(t.imbalance)}</span></div>`).join("") + `</div></div>`;
}

/* ---- 6. TABLES ---- */
let tableTab="over", tSort={over:{k:"exc_val",d:-1},short:{k:"missed",d:-1},xfer:{k:"opp_value",d:-1}};
function renderTables(){
  const a=aggregate();
  let h = `<div class="sec-head"><div><h2>Dashboard Tables</h2>
      <p>The detailed working tables. All rows respect your scope and filters; low-confidence rows are flagged, not hidden.</p></div>
      <div class="role-tabs" id="tbl-tabs">
        <button data-t="over" class="${tableTab==='over'?'on':''}">Overstock / Overkill</button>
        <button data-t="short" class="${tableTab==='short'?'on':''}">Shortage Opportunity</button>
        <button data-t="xfer" class="${tableTab==='xfer'?'on':''}">Transfer Recommendations</button>
      </div></div>`;
  h += `<div id="tbl-host"></div>`;
  $("#v-tables").innerHTML = h;
  $("#tbl-tabs").addEventListener("click",e=>{const b=e.target.closest("button"); if(!b)return; tableTab=b.dataset.t; renderTables();});
  drawTable();
}
function drawTable(){
  const host=$("#tbl-host"); const a=aggregate(); const sup=a.guard.tooNarrow;
  if(tableTab==="over"){
    const rows=filterRows(D.table_overstock).sort(sortBy(tSort.over));
    const cols=[["store","Location",0],["market","Market/District",0],["name","SKU / Category",0],["dev","Device",0],["oh","On Hand",1],
      ["dos","Days Supply",1],["vel","Velocity",1],["target","Target",1],["excess","Excess",1],["exc_val","Excess $",1],["aging","Aging Risk",0],["action","Action",0]];
    host.innerHTML=tableHtml("over",cols,rows.slice(0,200),rows.length,r=>`
      <tr class="row-over"><td class="store">${esc(r.store)}</td><td class="muted">${esc(r.market)}<div style="font-size:10px">${esc(r.district)}</div></td>
      <td class="name">${esc(r.name)}<div class="muted" style="font-weight:400;font-size:10.5px">${esc(r.cat)} · ${esc(r.sku)}</div></td>
      <td>${devChip(r)}</td>
      <td class="num">${num(r.oh)}</td><td class="num">${r.dos==null?'∞':num(r.dos)}</td><td class="num">${r.vel}</td>
      <td class="num">${num(r.target)}</td><td class="num"><b>${num(r.excess)}</b></td><td class="num">${money(r.exc_val)}</td>
      <td><span class="badge ${r.aging[0]==='H'?'b-crit':r.aging[0]==='E'?'b-over':'b-muted'}">${esc(r.aging)}</span></td>
      <td><span class="badge ${r.action[0]==='T'?'b-xfer':r.action[0]==='S'?'b-over':'b-muted'}">${esc(r.action)}</span></td></tr>`);
  } else if(tableTab==="short"){
    if(sup){ host.innerHTML=narrowBanner(a); return; }
    const rows=filterRows(D.table_shortage).sort(sortBy(tSort.short));
    const cols=[["store","Location",0],["name","SKU / Category",0],["dev","Device",0],["oh","On Hand",1],["target","Target",1],["shortage","Shortage",1],
      ["demand_score","Demand",1],["stockout","Stockout Risk",0],["missed","Missed $",1],["priority","Priority",0],["rec_source","Source",0]];
    host.innerHTML=tableHtml("short",cols,rows.slice(0,200),rows.length,r=>`
      <tr class="${r.priority[1]==='1'?'row-crit':'row-short'}"><td class="store">${esc(r.store)}<div class="muted" style="font-size:10px">${esc(r.market)}</div></td>
      <td class="name">${esc(r.name)}<div class="muted" style="font-weight:400;font-size:10.5px">${esc(r.cat)} · ${esc(r.sku)}</div></td>
      <td>${devChip(r)}</td>
      <td class="num">${num(r.oh)}</td><td class="num">${num(r.target)}</td><td class="num"><b>${num(r.shortage)}</b></td>
      <td class="num">${confMeter(r.demand_score)}</td>
      <td><span class="badge ${r.stockout[0]==='S'||r.stockout[0]==='I'?'b-crit':'b-over'}">${esc(r.stockout)}</span></td>
      <td class="num">${r.low_conf?'<span class="masked">review</span>':money(r.missed)}</td>
      <td><span class="badge ${r.priority[1]==='1'?'b-crit':'b-short'}">${esc(r.priority)}</span></td>
      <td class="muted" style="font-size:11px">${esc(r.rec_source)}</td></tr>`);
  } else {
    if(sup){ host.innerHTML=narrowBanner(a); return; }
    const rows=activeTransfers().sort(sortBy(tSort.xfer));
    const cols=[["src_name","Source",0],["dst_name","Destination",0],["name","SKU / Category",0],["qty","Qty",1],
      ["src_excess_after","Src After",1],["dst_gap_after","Dst Gap After",1],["opp_value","Opp $",1],["conf","Confidence",1],["risk","Risk",0],["urgency","Urgency",0],["act","Status",0]];
    host.innerHTML=tableHtml("xfer",cols,rows.slice(0,200),rows.length,(r)=>{const i=D.transfers.indexOf(r);return `
      <tr class="row-${r.risk==='High'?'crit':'over'}"><td class="store">${esc(r.src_name)}<div class="muted" style="font-size:10px">${esc(r.src_district)}</div></td>
      <td class="store">${esc(r.dst_name)}<div class="muted" style="font-size:10px">${esc(r.dst_district)}</div></td>
      <td class="name">${esc(r.name)}<div class="muted" style="font-weight:400;font-size:10.5px">${esc(r.cat)} · ${esc(r.dev||'Universal')}${r.dev_model?' '+esc(r.dev_model):''} · ${esc(r.geo)}</div></td>
      <td class="num"><b>${r.qty}</b></td><td class="num">${r.src_excess_after}</td><td class="num">${r.dst_gap_after}</td>
      <td class="num">${money(r.opp_value)}</td><td class="num">${confMeter(r.conf)}</td>
      <td><span class="badge risk-${r.risk}">${r.risk}</span></td><td><span class="badge u-${r.urgency.replace(/\s/g,'')}">${esc(r.urgency)}</span></td>
      <td><button class="evbtn" data-i="${i}">Evidence ▸</button></td></tr>`;});
    $$("#tbl-host .evbtn").forEach(b=>b.addEventListener("click",()=>openEvidence(+b.dataset.i)));
  }
  // wire sort headers
  const sk = tableTab==="over"?tSort.over:tableTab==="short"?tSort.short:tSort.xfer;
  $("#tbl-host thead")?.addEventListener("click",e=>{const th=e.target.closest("th"); if(!th||!th.dataset.k)return;
    sk.d = sk.k===th.dataset.k?-sk.d:-1; sk.k=th.dataset.k; drawTable();});
}
function sortBy(s){ return (x,y)=>{let av=x[s.k],bv=y[s.k]; if(av==null)av=-1; if(bv==null)bv=-1;
  if(typeof av==="string")return s.d*av.localeCompare(bv); return s.d*((av||0)-(bv||0));}; }
function tableHtml(key,cols,rows,total,rowfn){
  return `<div class="panel"><div class="tablewrap"><table class="dt"><thead><tr>${
    cols.map(c=>`<th ${c[0]?`data-k="${c[0]}"`:''} class="${c[2]?'num':''}">${c[1]}<span class="ar"> ↕</span></th>`).join("")
    }</tr></thead><tbody>${rows.map(rowfn).join("")||`<tr><td colspan="${cols.length}" class="empty">No rows in scope.</td></tr>`}</tbody></table></div>
    <div class="tbl-foot">Showing ${Math.min(200,rows.length)} of ${total} rows · scope: ${esc(scopeLabel())}</div></div>`;
}

/* ---- 7. DATA QUALITY ---- */
function renderDQ(){
  const q=D.data_quality;
  let h=`<div class="sec-head"><div><h2>Data Quality &amp; Confidence</h2>
      <p>Audit-friendly view of the inputs behind every number: coverage, naming hygiene, anomalies, suppression, and overall output confidence.</p></div></div>`;

  h+=`<div class="banner"><span class="ic">⏳</span><div><b>Primary limitation — sales history is ${q.history_days} days (${esc(q.sales_window)}).</b><br>${esc(q.history_limitation)}</div></div>`;

  const cards=[
    [q.confidence_level,"Output Confidence",`Avg transfer confidence ${q.avg_transfer_confidence}/100 · ${num(q.high_confidence_transfers)} high-confidence recs`,"ok"],
    [num(q.missing_inventory),"Missing Inventory Records","Stores in list with no accessory on-hand rows",q.missing_inventory?"warnv":"ok"],
    [num(q.negative_inventory),"Negative / Impossible Qty","On-hand rows with negative quantity",q.negative_inventory?"bad":"ok"],
    [num(q.inconsistent_naming),"Inconsistent SKU Naming","Clean categories with multiple raw sub-category spellings","warnv"],
    [num(q.outlier_sales),"Outlier Sales Spikes",`SKU-doors with all ${q.history_days}d of sales in the last 7d`,"warnv"],
    [num(q.suppressed_records),"Suppressed Low-Volume Slices",`Demand decisions on samples below ${q.suppress_threshold} units — masked`,"warnv"],
    [num(q.suppressed_cells),"Suppressed Heatmap Cells",`Store×category cells below the ${q.suppress_threshold}-unit threshold`,"warnv"],
  ];
  h+=`<div class="dq-grid">`+cards.map(c=>`<div class="dq ${c[3]}"><div class="dq__v">${c[0]}</div><div class="dq__l">${c[1]}</div><div class="dq__d">${c[2]}</div></div>`).join("")+`</div>`;

  // naming detail
  if(q.naming_detail?.length){
    h+=`<div class="subsec" style="margin-top:20px"><span class="bar"></span>Inconsistent Naming — detail <small>· normalize these at source</small></div>`;
    h+=`<div class="panel"><div class="tablewrap" style="max-height:340px"><table class="dt"><thead><tr><th>Clean Category</th><th class="num">Variants</th><th>Raw spellings found</th></tr></thead><tbody>`+
      q.naming_detail.map(n=>`<tr><td class="store">${esc(n.cat)}</td><td class="num">${n.n_variants}</td><td class="name">${n.variants.map(v=>`<span class="badge b-muted" style="margin:1px">${esc(v)}</span>`).join(" ")}</td></tr>`).join("")+
      `</tbody></table></div></div>`;
  }
  // guardrail audit summary
  h+=`<div class="subsec" style="margin-top:20px"><span class="bar"></span>Privacy &amp; Aggregation Audit</div>`;
  h+=`<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(240px,1fr))">
    ${auditCard("✅","PII fully stripped","Customer, employee, device-serial and account columns are never used or embedded — only aggregated location/SKU/category metrics.")}
    ${auditCard("✅","Aggregated only","Every figure is rolled up to location, market, district, SKU, category, or time-period. No transaction-level rows are exposed.")}
    ${auditCard("🔒","Low-volume suppression","Slices below "+q.suppress_threshold+" sales units are masked; narrowing a filter into a thin slice triggers a visible warning.")}
    ${auditCard("👁️","Scoped views","Executive shows the whole company; Market, District and Store narrow the page to one territory or door. This is a view filter, not access control.")}
  </div>`;
  $("#v-dq").innerHTML=h;
}
function auditCard(ic,t,d){return `<div class="panel panel--pad"><div style="font-size:20px">${ic}</div><b style="display:block;margin:5px 0 4px">${esc(t)}</b><div class="muted" style="font-size:12px">${esc(d)}</div></div>`;}

function narrowBanner(a){ return `<div class="banner" style="border-left-color:var(--crit)"><span class="ic">🛡️</span><div>
  <b>Data slice too narrow — figures suppressed.</b><br>This scope covers ${a.guard.nStores} location(s) with only ${a.guard.sample} sales unit(s) in the window — below the ${SUPPRESS}-unit reporting threshold. Demand-based metrics and recommendations are withheld to protect reliability and privacy. Broaden the scope to view them.</div></div>`; }

/* ============================================================================
   DRILLDOWN DRAWER
   ============================================================================ */
function openEvidence(i){
  const t=D.transfers[i]; if(!t)return; const e=t.evidence;
  $("#drawer-title").textContent = `${t.src_name} → ${t.dst_name}`;
  $("#drawer-sub").textContent = `${t.name} · ${t.cat} · ${t.sku}`;
  const rows=[
    ["Recommended transfer qty",`${t.qty} units`],["— Source on-hand",e.src_on_hand],["— Source target stock",e.src_target],
    ["— Source excess (spare)",e.src_excess],["— Source velocity / day",e.src_velocity],["— Source days of supply",e.src_dos==null?'∞':e.src_dos],
    ["— Destination on-hand",e.dst_on_hand],["— Destination target stock",e.dst_target],["— Destination shortage",e.dst_shortage],
    ["— Destination velocity / day",e.dst_velocity],["— Destination days of supply",e.dst_dos==null?'∞':e.dst_dos],["— Destination stockout",e.dst_stockout],
    ["— Demand score (dst)",e.dst_demand_score],["Confidence score",e.confidence],["Opportunity value",money(t.opp_value)],
    ["Source spare after move",t.src_excess_after],["Destination gap after move",t.dst_gap_after],
  ];
  $("#drawer-body").innerHTML = `
    <div class="opp__meta"><span class="badge u-${t.urgency.replace(/\s/g,'')}">${esc(t.urgency)}</span><span class="badge risk-${t.risk}">${t.risk} risk</span>${confMeter(t.conf)}${t.low_conf?'<span class="badge b-over">Review Required</span>':''}</div>
    <div class="opp__meta" style="margin-top:8px"><span class="badge ${t.dev&&t.dev!=='Universal'?'b-xfer':'b-muted'}">Device: ${esc(t.dev||'Universal')}${t.dev_model?' · '+esc(t.dev_model):''}</span><span class="badge b-muted">Category: ${esc(t.cat)}</span></div>
    <div class="opp__reason" style="margin-top:10px">${esc(txReason(t))}</div>
    <div class="opp__benefit" style="margin:10px 0">↑ ${esc(txBenefit(t))}</div>
    <div class="subsec" style="margin:14px 0 4px"><span class="bar"></span>Data Evidence</div>
    <table class="ev-table">${rows.map(r=>`<tr><td>${esc(r[0])}</td><td>${r[1]}</td></tr>`).join("")}</table>
    <div class="ev-note">Every value above is computed from the inventory snapshot and ${CFG.history_days}-day sales window. This move passes all transfer guardrails: source keeps its target+safety stock, destination has proven demand, and destination daily demand ≥ source. ${t.low_conf?'<b>Flagged low-confidence</b> — the sales sample is thin; review before executing.':''}</div>`;
  openDrawer();
}
function openStore(s){
  $("#drawer-title").textContent = s.name;
  $("#drawer-sub").textContent = `${s.market} · ${s.district} · Tier ${s.tier}`;
  const my = D.cube.filter(c=>c.s===s.sid);
  // category breakdown
  const byCat={}; my.forEach(c=>{const o=byCat[c.c]||(byCat[c.c]={c:c.c,u:0,exv:0,miss:0,low:0});o.u+=c.u;o.exv+=c.exv;o.miss+=c.miss;if(c.low)o.low++;});
  const cells=Object.values(byCat).sort((a,b)=>(b.exv+b.miss)-(a.exv+a.miss));
  // device breakdown
  const byDev={}; my.forEach(c=>{const o=byDev[c.d]||(byDev[c.d]={d:c.d,u:0,exv:0,miss:0,sh:0});o.u+=c.u;o.exv+=c.exv;o.miss+=c.miss;o.sh+=c.sh;});
  const devs=Object.values(byDev).sort((a,b)=>(b.exv+b.miss)-(a.exv+a.miss));
  const hc=s.health>=CFG.health_good?"var(--bal)":s.health>=CFG.health_watch?"var(--over)":"var(--crit)";
  $("#drawer-body").innerHTML=`
    <div class="kpis" style="grid-template-columns:1fr 1fr">
      <div class="kpi k-bal"><div class="kpi__l">Health Score</div><div class="kpi__v" style="color:${hc}">${s.health}</div></div>
      <div class="kpi k-xfer"><div class="kpi__l">Sell-Through 14d</div><div class="kpi__v">${pct(s.sell_through)}</div></div>
      <div class="kpi k-over"><div class="kpi__l">Excess Value</div><div class="kpi__v" style="font-size:20px">${money(s.excess_value)}</div></div>
      <div class="kpi k-crit"><div class="kpi__l">Missed Sales</div><div class="kpi__v" style="font-size:20px">${money(s.missed_value)}</div></div>
    </div>
    <div class="kv" style="margin-top:14px">
      <span class="k">On-hand units</span><span class="v">${num(s.inv_units)}</span>
      <span class="k">Inventory value</span><span class="v">${money(s.inv_value)}</span>
      <span class="k">Dead stock value</span><span class="v">${money(s.dead_value)}</span>
      <span class="k">Critical / Under / Balanced</span><span class="v">${s.n_crit} / ${s.n_under} / ${s.n_bal}</span>
      <span class="k">Overstock / Dead lines</span><span class="v">${s.n_over} / ${s.n_dead}</span>
      <span class="k">Profile flags</span><span class="v">${s.recurring_shortfall?'<span class="badge b-crit">Recurring shortfall</span>':''} ${s.chronic_overstock?'<span class="badge b-over">Chronic overstock</span>':''}${!s.recurring_shortfall&&!s.chronic_overstock?'—':''}</span>
    </div>
    <div class="subsec" style="margin:16px 0 6px"><span class="bar"></span>Inventory by Device</div>
    <table class="ev-table"><tr><td><b>Device</b></td><td><b>On hand · Excess $ / Missed $</b></td></tr>
      ${devs.map(c=>`<tr><td>${esc(c.d)}</td><td>${num(c.u)}u · ${moneyK(c.exv)} / ${moneyK(c.miss)}</td></tr>`).join("")}</table>
    <div class="subsec" style="margin:16px 0 6px"><span class="bar"></span>Inventory by Category</div>
    <table class="ev-table"><tr><td><b>Category</b></td><td><b>Excess $ / Missed $</b></td></tr>
      ${cells.map(c=>`<tr><td>${esc(c.c)} <span class="muted">(${num(c.u)}u)</span></td><td>${moneyK(c.exv)} / ${c.low?'<span class="masked">supp.</span>':moneyK(c.miss)}</td></tr>`).join("")}</table>
    <div class="ev-note">Store-level view aggregates this door's accessory SKUs by the device they fit and by category. No personal or transaction-level data is shown.</div>`;
  openDrawer();
}
function openDrawer(){ $("#drawer").classList.add("open"); $("#drawer-bg").classList.add("open"); }
function closeDrawer(){ $("#drawer").classList.remove("open"); $("#drawer-bg").classList.remove("open"); }

/* ============================================================================
   FILTER / SCOPE WIRING
   ============================================================================ */
function fillSelect(sel, items, allLabel){ sel.innerHTML = `<option value="">${allLabel}</option>`+items.map(i=>`<option value="${esc(i.v!=null?i.v:i)}">${esc(i.t!=null?i.t:i)}</option>`).join(""); }
function syncScopeSelect(){
  const lbl=$("#scope-label"), sel=$("#scope-select");
  if(state.role==="Executive"){ lbl.textContent="Scope"; sel.innerHTML=`<option value="">All (company-wide)</option>`; sel.value=""; }
  else if(state.role==="Market"){ lbl.textContent="Market"; fillSelect(sel,MARKETS,"— select market —"); sel.value=state.scope; }
  else if(state.role==="District"){ lbl.textContent="District"; fillSelect(sel,DISTRICTS,"— select district —"); sel.value=state.scope; }
  else { lbl.textContent="Store"; fillSelect(sel, D.stores.slice().sort((a,b)=>a.name.localeCompare(b.name)).map(s=>({v:s.sid,t:s.name})),"— select store —"); sel.value=state.scope; }
}
function syncFilterOptions(){
  const vis=visibleSids();
  const inScope=D.stores.filter(s=>vis.has(s.sid));
  fillSelect($("#f-market"),[...new Set(inScope.map(s=>s.market))].sort(),"All");
  const mkStores=inScope.filter(s=>!state.market||s.market===state.market);
  fillSelect($("#f-district"),[...new Set(mkStores.map(s=>s.district))].sort(),"All");
  const dStores=mkStores.filter(s=>!state.district||s.district===state.district);
  fillSelect($("#f-store"),dStores.slice().sort((a,b)=>a.name.localeCompare(b.name)).map(s=>({v:s.sid,t:s.name})),"All");
  fillSelect($("#f-cat"),D.meta.categories,"All");
  fillSelect($("#f-dev"),D.meta.device_brands,"All");
  $("#f-market").value=state.market; $("#f-district").value=state.district; $("#f-store").value=state.store;
  $("#f-cat").value=state.cat; $("#f-dev").value=state.dev; $("#f-urg").value=state.urg; $("#f-q").value=state.q;
  // disable broader filters when role locks scope
  const lockStore = state.role==="Store"&&state.scope;
  $("#f-market").disabled=$("#f-district").disabled=$("#f-store").disabled = !!lockStore;
}
function updateChips(){
  const chips=[]; const add=(k,lab,val)=>val&&chips.push(`<span class="chip"><b>${lab}:</b> ${esc(val)} <span class="x" data-k="${k}">×</span></span>`);
  if(state.role!=="Executive") add("scope",state.role,state.scope||"(choose)");
  add("market","Market",state.market); add("district","District",state.district);
  add("store","Store",STORE[state.store]?.name); add("cat","Category",state.cat); add("dev","Device",state.dev); add("urg","Urgency",state.urg); add("q","Search",state.q);
  $("#chips").innerHTML=chips.join("");
  $$("#chips .x").forEach(x=>x.addEventListener("click",()=>{const k=x.dataset.k;
    if(k==="scope"){state.scope="";} else state[k]=""; syncAll();}));
}
function updateScopeView(){
  $("#scope-view").textContent=scopeLabel();
  const n=activeStores().length;
  $("#scope-count").textContent=`${n} store${n===1?"":"s"}`;
}
function updateWarn(){
  const a=aggregate(); const w=$("#warn");
  if(scopeNeedsSelection()){ w.classList.add("show"); $("#warn-txt").innerHTML=`<b>Select a ${state.role.toLowerCase()}</b> to load that scope. Until then, company-wide figures are shown for reference.`; return; }
  if(a.guard.tooNarrow){ w.classList.add("show");
    $("#warn-txt").innerHTML=`<b>Narrow data slice.</b> This scope has only ${a.guard.sample} sales unit(s) across ${a.guard.nStores} location(s) — below the ${SUPPRESS}-unit threshold. Demand-based metrics are suppressed for reliability and privacy.`; }
  else w.classList.remove("show");
}
function renderActive(){
  ({exec:renderExec,health:renderHealth,logic:renderLogic,opp:renderOpp,order:renderOrder,focus:renderFocus,tables:renderTables,dq:renderDQ}[state.tab])();
}
function syncAll(){ syncFilterOptions(); updateChips(); updateScopeView(); updateWarn(); renderActive(); }

/* ============================================================================
   BOOT
   ============================================================================ */
function boot(){
  $("#m-asof").textContent = D.meta.dataDate;
  $("#m-window").textContent = D.meta.sales_window;
  $("#m-stores").textContent = num(D.meta.n_stores);

  // section tabs
  $("#tabs").addEventListener("click",e=>{const b=e.target.closest("button"); if(!b)return;
    state.tab=b.dataset.tab; $$("#tabs button").forEach(x=>x.classList.toggle("on",x===b));
    $$(".view").forEach(v=>v.classList.toggle("on",v.id==="v-"+state.tab)); renderActive(); window.scrollTo({top:0,behavior:"smooth"});});

  // role tabs
  $("#role-tabs").addEventListener("click",e=>{const b=e.target.closest("button"); if(!b)return;
    state.role=b.dataset.role; state.scope=""; state.market=state.district=state.store="";
    $$("#role-tabs button").forEach(x=>x.classList.toggle("on",x===b)); syncScopeSelect(); syncAll();});
  $("#scope-select").addEventListener("change",e=>{ state.scope=e.target.value;
    state.market=state.district=state.store=""; syncAll();});

  // filter bar
  $("#f-market").addEventListener("change",e=>{state.market=e.target.value;state.district="";state.store="";syncAll();});
  $("#f-district").addEventListener("change",e=>{state.district=e.target.value;state.store="";syncAll();});
  $("#f-store").addEventListener("change",e=>{state.store=e.target.value;syncAll();});
  $("#f-cat").addEventListener("change",e=>{state.cat=e.target.value;syncAll();});
  $("#f-dev").addEventListener("change",e=>{state.dev=e.target.value;syncAll();});
  $("#f-urg").addEventListener("change",e=>{state.urg=e.target.value;renderActive();});
  let qd; $("#f-q").addEventListener("input",e=>{clearTimeout(qd);qd=setTimeout(()=>{state.q=e.target.value;renderActive();},220);});
  $("#f-reset").addEventListener("click",()=>{state.market=state.district=state.store=state.cat=state.dev=state.urg=state.q="";syncAll();});

  // drawer
  $("#drawer-x").addEventListener("click",closeDrawer);
  $("#drawer-bg").addEventListener("click",closeDrawer);
  document.addEventListener("keydown",e=>{if(e.key==="Escape")closeDrawer();});

  syncScopeSelect(); syncAll();
}

boot();
