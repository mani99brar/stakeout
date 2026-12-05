// Writes the result page for one simulation: one chart with three lines (the agent, holding, the plain
// rules), drawn from lines.csv alone, with the held and left-out inputs beside it from summary.json.
//   npx tsx scripts/sim/chart.ts sim/out/<from>_<to>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeChart(outDir: string): void {
  const [head, ...rows] = readFileSync(join(outDir, 'lines.csv'), 'utf8').trim().split('\n').map((l) => l.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/^"|"$/g, '').replace(/""/g, '"')));
  const col = (name: string): number => head!.indexOf(name);
  const label = rows[0]![col('label')]!;
  const data = rows.map((r) => ({ at: r[col('at')]!, agent: Number(r[col('agent_usd')]), hold: Number(r[col('hold_usd')]), rules: Number(r[col('rules_usd')]) }));
  const summary = JSON.parse(readFileSync(join(outDir, 'summary.json'), 'utf8')) as { held_inputs: string[]; unread_inputs: string[]; stopped: string | null; model: { mode: string; calls: number; cost_usd: number }; worst_fall_pct: Record<string, number>; start_book: { note: string } };
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const money = (v: number): string => `$${v.toFixed(2)}`;
  const last = data[data.length - 1]!;
  const tableRows = data.filter((_, i) => i % 6 === 0 || i === data.length - 1).map((d) => `<tr><td>${d.at.slice(0, 16).replace('T', ' ')}</td><td>${money(d.agent)}</td><td>${money(d.hold)}</td><td>${money(d.rules)}</td></tr>`).join('');
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stakeout ${esc(label)}</title>
<style>
.viz-root{color-scheme:light;--surface-1:#ffffff;--text-primary:#191919;--text-secondary:#666666;--grid:#e6e6e6;--series-1:#257de0;--series-2:#f47230;--series-3:#00b894;
  font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--surface-1);color:var(--text-primary);max-width:980px;margin:0 auto;padding:24px}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;--surface-1:#191919;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#333333;--series-1:#338ced;--series-2:#e76624;--series-3:#00a888}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;--surface-1:#191919;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#333333;--series-1:#338ced;--series-2:#e76624;--series-3:#00a888}
body{margin:0;background:var(--surface-1)}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--text-secondary);margin:0 0 16px}
.tag{display:inline-block;border:1px solid var(--text-secondary);border-radius:4px;padding:1px 6px;font-size:12px;color:var(--text-secondary)}
.legend{display:flex;gap:18px;margin:8px 0;color:var(--text-primary)}.legend span::before{content:"";display:inline-block;width:14px;height:2px;margin-right:6px;vertical-align:middle;background:var(--c)}
svg{width:100%;height:auto;display:block}.axis text{fill:var(--text-secondary);font-size:11px}.grid line{stroke:var(--grid)}
.tip{position:absolute;pointer-events:none;background:var(--surface-1);border:1px solid var(--grid);border-radius:6px;padding:6px 8px;font-size:12px;display:none;box-shadow:0 2px 8px #0002}
table{border-collapse:collapse;font-size:12px;margin-top:8px}td,th{padding:3px 10px;text-align:right;border-bottom:1px solid var(--grid)}td:first-child,th:first-child{text-align:left}
ul{color:var(--text-secondary);font-size:13px;padding-left:18px}
</style></head>
<body><div class="viz-root">
<h1>What $500 would have done: the agent, holding, and the plain rules</h1>
<p class="sub"><span class="tag">${esc(label)}</span> Real Hedera mainnet pool data replayed through Stakeout's own code. Not a live result; no money moved. Book value in US dollars, hourly, after every network fee, pool cost${summary.model.mode === 'off' ? '' : ' and model call'}.</p>
${summary.stopped ? `<p><strong>The run stopped early:</strong> ${esc(summary.stopped)}</p>` : ''}
<div class="legend"><span style="--c:var(--series-1)">Stakeout agent ${money(last.agent)}</span><span style="--c:var(--series-2)">Holding ${money(last.hold)}</span><span style="--c:var(--series-3)">Plain rules only ${money(last.rules)}</span></div>
<div style="position:relative"><svg id="c" viewBox="0 0 960 380" role="img" aria-label="Line chart of the three book values over the period; the table below gives the same values"></svg><div class="tip" id="tip"></div></div>
<p class="sub">Worst fall from a peak: agent ${summary.worst_fall_pct.agent}%, holding ${summary.worst_fall_pct.hold}%, plain rules ${summary.worst_fall_pct.rules}%. Model calls: ${summary.model.calls} (${summary.model.mode}), $${summary.model.cost_usd.toFixed(2)}. Start: ${esc(summary.start_book.note)}.</p>
<h2 style="font-size:15px">Held inputs (read on the fetch day, not rebuilt for the past)</h2><ul>${summary.held_inputs.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
<h2 style="font-size:15px">Left out (not read in the replay)</h2><ul><li>News feeds: unread, so the code's rule for an unread source applies.</li><li>The market, the heir, the shop and leash requests: off.</li>${summary.unread_inputs.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
<details><summary>Table view (every 6 hours)</summary><table><tr><th>Time (UTC)</th><th>Agent</th><th>Holding</th><th>Plain rules</th></tr>${tableRows}</table></details>
</div>
<script>
const D=${JSON.stringify(data)};const S=[["agent","Stakeout agent","--series-1"],["hold","Holding","--series-2"],["rules","Plain rules only","--series-3"]];
const svg=document.getElementById('c'),tip=document.getElementById('tip'),W=960,H=380,L=64,R=120,T=12,B=32;
const vals=D.flatMap(d=>S.map(s=>d[s[0]]));let lo=Math.min(...vals),hi=Math.max(...vals);const pad=(hi-lo)*0.08||1;lo-=pad;hi+=pad;
const x=i=>L+(W-L-R)*i/(D.length-1),y=v=>T+(H-T-B)*(1-(v-lo)/(hi-lo));const ns='http://www.w3.org/2000/svg';
const el=(n,a,p=svg)=>{const e=document.createElementNS(ns,n);for(const k in a)e.setAttribute(k,a[k]);p.appendChild(e);return e};
const g=el('g',{class:'grid axis'});for(let k=0;k<=5;k++){const v=lo+(hi-lo)*k/5;el('line',{x1:L,x2:W-R,y1:y(v),y2:y(v)},g);el('text',{x:L-8,y:y(v)+4,'text-anchor':'end'},g).textContent='$'+v.toFixed(0)}
const days=D.map((d,i)=>[d.at,i]).filter(([a])=>a.slice(11,13)==='00');for(const [a,i] of days)el('text',{x:x(i),y:H-10,'text-anchor':'middle'},g).textContent=a.slice(5,10);
for(const [k,n,c] of S){el('path',{d:D.map((d,i)=>(i?'L':'M')+x(i).toFixed(1)+' '+y(d[k]).toFixed(1)).join(''),fill:'none',stroke:'var('+c+')','stroke-width':2,'stroke-linejoin':'round'});
 const t=el('text',{x:W-R+8,y:y(D[D.length-1][k])+4,fill:'var(--text-primary)','font-size':12});t.textContent=n}
const cross=el('line',{y1:T,y2:H-B,stroke:'var(--text-secondary)','stroke-width':1,visibility:'hidden'});const dots=S.map(s=>el('circle',{r:4,fill:'var('+s[2]+')',stroke:'var(--surface-1)','stroke-width':2,visibility:'hidden'}));
svg.addEventListener('pointermove',e=>{const r=svg.getBoundingClientRect(),px=(e.clientX-r.left)*W/r.width;const i=Math.max(0,Math.min(D.length-1,Math.round((px-L)/(W-L-R)*(D.length-1))));const d=D[i];
 cross.setAttribute('x1',x(i));cross.setAttribute('x2',x(i));cross.setAttribute('visibility','visible');S.forEach((s,j)=>{dots[j].setAttribute('cx',x(i));dots[j].setAttribute('cy',y(d[s[0]]));dots[j].setAttribute('visibility','visible')});
 tip.style.display='block';tip.style.left=Math.min(r.width-170,(x(i)*r.width/W)+12)+'px';tip.style.top='8px';tip.innerHTML='<b>'+d.at.slice(0,16).replace('T',' ')+' UTC</b><br>'+S.map(s=>s[1]+': $'+d[s[0]].toFixed(2)).join('<br>')});
svg.addEventListener('pointerleave',()=>{tip.style.display='none';cross.setAttribute('visibility','hidden');dots.forEach(d=>d.setAttribute('visibility','hidden'))});
</script></body></html>
`;
  writeFileSync(join(outDir, 'chart.html'), html);
}

if (process.argv[1]?.endsWith('chart.ts') && process.argv[2]) writeChart(process.argv[2]);
