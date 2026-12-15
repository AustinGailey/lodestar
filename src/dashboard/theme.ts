/**
 * The Matrix dashboard's look: one small palette (as CSS variables, light and dark), one system
 * font stack, four type sizes, one spacing unit, one card style. The stylesheet is a constant: no
 * matrix or bus value is ever written into it, and the page carries no `style=` attribute.
 */
import { PILLAR_FILL } from '../matrix/graph.ts';
import { PILLARS } from '../matrix/schema.ts';

type Pillar = (typeof PILLARS)[number];

export interface Palette {
  /** Page background. */
  bg: string;
  /** Cards, and the surface charts are drawn on. */
  surface: string;
  /** Body text. */
  ink: string;
  /** Secondary text, axis labels, reference lines. */
  muted: string;
  /** Hairlines: card borders, gridlines, table rules. */
  line: string;
  /** Borders that carry meaning (status), and plain dependency arrows. */
  strong: string;
  /** The one accent: claimed items and blocking dependencies. */
  accent: string;
  /** The one data color: the burndown line and the velocity bars. */
  series: string;
  /** Text inside a pillar-filled box. */
  pillarInk: string;
  pillar: Record<Pillar, string>;
}

/** Light: the pillar fills are the ones `lodestar graph` uses. Dark: the same hues, stepped down for a dark surface. */
export const PALETTE: { light: Palette; dark: Palette } = {
  light: {
    bg: '#f5f6f8',
    surface: '#ffffff',
    ink: '#1b1f24',
    muted: '#59636e',
    line: '#d9dee3',
    strong: '#6b7480',
    accent: '#c2410c',
    series: '#1f6fd0',
    pillarInk: '#1a1a1a',
    pillar: PILLAR_FILL,
  },
  dark: {
    bg: '#0f1216',
    surface: '#171b21',
    ink: '#e7eaee',
    muted: '#9ea8b3',
    line: '#2b323b',
    strong: '#8a94a0',
    accent: '#ff9a5c',
    series: '#4b9bf0',
    pillarInk: '#f1f3f5',
    pillar: {
      'existing-systems': '#5c2b27',
      'agility-accessibility': '#544818',
      'risks-opportunities': '#25492b',
      'golden-path': '#234068',
      'security-stability': '#42325f',
      governance: '#3b3f45',
    },
  },
};

/** The type scale: small, body, section heading, headline. Body is 16px at every width. */
/** How much of its pillar color a finished item keeps on the map; the rest is the card's surface. */
export const DONE_MIX = 45;

export const TYPE = { small: 13, body: 16, heading: 20, headline: 28 } as const;

const vars = (p: Palette) =>
  [
    `--bg:${p.bg}`,
    `--surface:${p.surface}`,
    `--ink:${p.ink}`,
    `--muted:${p.muted}`,
    `--line:${p.line}`,
    `--strong:${p.strong}`,
    `--accent:${p.accent}`,
    `--series:${p.series}`,
    `--pillar-ink:${p.pillarInk}`,
    ...PILLARS.map((k) => `--p-${k}:${p.pillar[k]}`),
  ].join(';');

const pillarRules = PILLARS.map((k) => `.p-${k}{--fill:var(--p-${k})}`).join('\n');

export const CSS = `
:root{color-scheme:light dark;${vars(PALETTE.light)}}
@media (prefers-color-scheme:dark){:root{${vars(PALETTE.dark)}}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:${TYPE.body}px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
.page{max-width:1200px;margin:0 auto;padding:32px 24px 48px}
h1{font-size:${TYPE.headline}px;line-height:1.2;margin:0;font-weight:650;letter-spacing:-0.01em}
h2{font-size:${TYPE.heading}px;line-height:1.3;margin:0;font-weight:650}
p{margin:0}
a{color:inherit;text-decoration:underline;text-decoration-color:var(--strong);text-underline-offset:3px}
a:hover{text-decoration-color:currentColor}
a:focus-visible,[tabindex]:focus-visible,summary:focus-visible{outline:2px solid var(--series);outline-offset:2px;border-radius:4px}
.sub,.note,.tile-label,.tile-note,.axis-title,.keys,.detail,th,caption,summary,footer{font-size:${TYPE.small}px}
.muted,.sub,.note,.tile-label,.tile-note,.axis-title,.detail,caption,footer{color:var(--muted)}

.top{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:16px 32px;margin-bottom:24px}
.sub{margin-top:4px}
nav{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:${TYPE.small}px}
nav a{padding:4px 0}

.tiles{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:16px;margin-bottom:16px}
.tile,.card{background:var(--surface);border:1px solid var(--line);border-radius:10px}
.tile{padding:16px 20px;min-width:0}
.tile-value{display:flex;flex-wrap:wrap;align-items:baseline;column-gap:6px;font-size:${TYPE.headline}px;line-height:1.2;font-weight:650;margin:4px 0 2px;font-variant-numeric:tabular-nums}
.tile-unit{font-size:${TYPE.small}px;line-height:1.5;font-weight:400;color:var(--muted)}
/* Free text never widens the page: a long unbroken word wraps wherever it must. */
.sub,.note,.empty,.tile-label,.tile-value,.tile-note,.title,.under,.detail,caption,summary,footer{overflow-wrap:anywhere}

.card{padding:24px;margin-bottom:16px;min-width:0}
.card>h2{margin-bottom:4px}
.card>.note{margin-bottom:16px;max-width:75ch}
.card>.note+.note{margin-top:-8px}
.two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.empty{padding:24px 0 8px;color:var(--muted)}
.slim{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 16px;padding:16px 24px}
.slim>h2{font-size:${TYPE.body}px;margin:0}
.slim>.note{margin:0}
.solo .split{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:8px 48px;align-items:start}
.solo details{margin-top:12px}

.legend{display:grid;grid-template-columns:auto 1fr;gap:6px 20px;align-items:center;font-size:${TYPE.small}px;margin:12px 0 20px}
.legend h3{font-size:${TYPE.small}px;line-height:1.5;margin:0;color:var(--muted);font-weight:600}
.legend ul,.keys{display:flex;flex-wrap:wrap;gap:6px 20px;list-style:none;margin:0;padding:0}
.legend li,.keys li{display:inline-flex;align-items:center;gap:8px}
.sw{display:inline-block;width:14px;height:14px;border-radius:4px;background:var(--fill);border:1px solid var(--strong);flex:none}
.box{display:inline-block;width:22px;height:14px;border-radius:4px;border:1.5px solid var(--strong);flex:none}
.box.s-candidate{border-style:dashed}
.box.s-selected{border-width:3px;border-color:var(--ink)}
.box.s-done{border-color:var(--line);background:var(--line)}
.box.claimed{border:3px solid var(--accent)}
.box.stale{border:3px dashed var(--accent)}
.key{display:inline-block;width:22px;height:0;border-top:2px solid var(--series);flex:none}
.key.ideal,.key.avg{border-top:2px dashed var(--muted)}
.key.dep{border-top:1.5px solid var(--strong)}
.key.blocks{border-top:3px solid var(--accent)}
.key.bar{width:12px;height:12px;border:0;border-radius:3px 3px 0 0;background:var(--series)}
.arrow{display:inline-block;position:relative;width:24px;height:10px;flex:none}
.arrow::before{content:"";position:absolute;left:0;right:6px;top:4px;border-top:1.5px solid var(--strong)}
.arrow::after{content:"";position:absolute;right:0;top:0;border-left:8px solid var(--strong);border-top:5px solid transparent;border-bottom:5px solid transparent}
.tagkey{display:inline-block;padding:0 9px;border-radius:999px;border:1.5px solid var(--accent);background:var(--accent);color:var(--surface);font-weight:600;line-height:1.3}
.tagkey.stale{background:var(--surface);color:var(--accent);border-style:dashed}
${pillarRules}

.chip{display:inline-block;padding:1px 8px;border-radius:999px;border:1.5px solid var(--strong);font-size:${TYPE.small}px;line-height:1.5;white-space:nowrap}
.chip.s-candidate{border-style:dashed}
.chip.s-selected{border-width:2.5px;border-color:var(--ink);font-weight:600}
.chip.s-done,.chip.s-rejected{border-color:var(--line);color:var(--muted)}
.flag{color:var(--accent);font-weight:600}
.pillar{display:inline-flex;align-items:baseline;gap:8px;white-space:nowrap}
.pillar .sw{align-self:center}

.scroll{overflow-x:auto;max-width:100%;border-radius:6px}
table{border-collapse:collapse;width:100%}
caption{text-align:left;padding-bottom:12px;caption-side:top;max-width:75ch}
th,td{text-align:left;vertical-align:top;padding:10px 12px 10px 0;border-bottom:1px solid var(--line)}
thead th{color:var(--muted);font-weight:600;white-space:nowrap;vertical-align:bottom;border-bottom-color:var(--strong)}
tbody th{font-size:${TYPE.body}px;font-weight:400}
tbody tr:last-child th,tbody tr:last-child td{border-bottom:0}
th:last-child,td:last-child{padding-right:0}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.id{font-weight:650;white-space:nowrap}
/* An agent id of ordinary length stays whole; a very long one wraps instead of widening its table. */
.agent{display:inline-block;max-width:20ch;font-weight:650;overflow-wrap:break-word;vertical-align:top}
.matrix .agent{max-width:100%;font-weight:400}
.under{display:block;font-size:${TYPE.small}px;color:var(--muted);margin-top:2px}
.hold{display:inline-block;margin-right:20px;vertical-align:top}
.item .title{overflow-wrap:anywhere}
.matrix{table-layout:fixed}
.k-rank{width:5%}
.k-item{width:39%}
.k-status{width:10%}
.k-wsjf{width:7%}
.k-est{width:8%}
.k-ready{width:18%}
.k-who{width:13%}
.more{margin-top:0}
.more>summary{margin:12px 0 4px;padding:6px 14px;border:1px solid var(--line);border-radius:999px;color:var(--ink)}
td a,.detail a{white-space:nowrap}
.detail{display:none;margin-top:4px}
tr:target th,tr:target td{background:color-mix(in srgb,var(--series) 12%,transparent)}
details{margin-top:16px}
summary{cursor:pointer;color:var(--muted);width:fit-content}
.data table{margin-top:8px;max-width:420px}
.data th,.data td{padding:4px 12px 4px 0;font-size:${TYPE.small}px}

.chart{display:flex;align-items:flex-start;margin-top:8px}
.chart svg{display:block;flex:none}
.chart>svg{overflow:visible}
.chart .plot{flex:1 1 0;min-width:0;width:100%}
.chart .brk{overflow:visible}
.brk path{fill:none;stroke:var(--surface);stroke-width:3.5}
.axis-title{margin-top:12px}
.axis-title.x{text-align:center;margin-top:4px}
.keys{margin-top:12px;color:var(--muted)}
svg text{font-size:${TYPE.small}px;fill:var(--muted);font-family:inherit}
.grid{stroke:var(--line);stroke-width:1}
.base{stroke:var(--strong);stroke-width:1}
.line{stroke:var(--series);stroke-width:2;stroke-linecap:round}
.ref{stroke:var(--muted);stroke-width:1.5;stroke-dasharray:6 4}
.dot{fill:var(--series);stroke:var(--surface);stroke-width:2}
.bar{fill:var(--series)}
svg text.val{fill:var(--ink);font-weight:600;paint-order:stroke;stroke:var(--surface);stroke-width:4px;stroke-linejoin:round}

.map{display:block}
.node>rect{fill:var(--fill);stroke:var(--strong);stroke-width:1.5}
.node text{fill:var(--pillar-ink)}
.node .n-id{font-weight:700}
.node.s-candidate>rect{stroke-dasharray:5 4}
.node.s-selected>rect{stroke:var(--ink);stroke-width:3}
/* A finished item is a muted box, still opaque: no arrow shows through any box. */
.node.s-done>rect,.node.s-rejected>rect{stroke:var(--line);fill:color-mix(in srgb,var(--fill) ${DONE_MIX}%,var(--surface))}
.node.s-done text,.node.s-rejected text{fill:var(--muted)}
.node.claimed>rect{stroke:var(--accent);stroke-width:3}
.node.stale>rect{stroke:var(--accent);stroke-width:3;stroke-dasharray:7 5}
.node .n-flag{font-weight:700}
.node .tag rect{fill:var(--accent);stroke:var(--accent);stroke-width:1.5}
.node .tag text{fill:var(--surface);font-weight:600}
.node.stale .tag rect{fill:var(--surface);stroke-dasharray:4 3}
.node.stale .tag text{fill:var(--accent)}
.map a{text-decoration:none}
.map a:focus-visible .node>rect{stroke:var(--series);stroke-width:4}
.edge{fill:none;stroke:var(--strong);stroke-width:1.5;stroke-linejoin:round}
.head{fill:var(--strong)}
.edge.blocking{stroke:var(--accent);stroke-width:2}
#map .keys{margin-top:16px}
.head.blocking{fill:var(--accent)}

footer{margin-top:24px;max-width:80ch}
footer p+p{margin-top:4px}

/* Wider than a phone: every ranked row is on show. Where the browser can open the fold from CSS it reads as one table. */
@media (min-width:641px){
  .matrix{min-width:780px}
  @supports selector(::details-content){
    .more>summary{display:none}
    .more::details-content{content-visibility:visible;display:block}
    .more caption{padding:0}
    .more .matrix{border-top:1px solid var(--line)}
    .more thead th{padding-top:0;padding-bottom:0;border:0;line-height:0;color:transparent}
    .more caption{line-height:0;color:transparent}
  }
}
@media (max-width:860px){
  .tiles{grid-template-columns:repeat(3,minmax(0,1fr))}
  .two{grid-template-columns:minmax(0,1fr)}
  .solo .split{grid-template-columns:minmax(0,1fr)}
}
@media (max-width:640px){
  .page{padding:20px 16px 32px}
  .tiles{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
  .tile{padding:12px 16px}
  .tile:last-child{grid-column:1/-1}
  .card{padding:16px}
  .legend{grid-template-columns:minmax(0,1fr);gap:4px}
  .legend ul{margin-bottom:8px}
  .slim{padding:12px 16px}
  /* On a phone the table sizes itself: three columns, the item taking what the two numbers leave. */
  .matrix{table-layout:auto}
  .matrix col{width:auto}
  .c2,.under.c2{display:none}
  .detail{display:block}
  .x-alt{display:none}
  th,td{padding-right:8px}
}
@media print{
  body{background:#fff}
  .tile,.two .card,.slim{break-inside:avoid}
  .scroll{overflow:visible}
  @supports selector(::details-content){
    details::details-content{content-visibility:visible;display:block}
  }
}
`;
