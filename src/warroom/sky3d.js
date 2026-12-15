// The Observatory's 3D sky. Loaded by the page as a nonced module, only when the local server can
// serve three.js (see vendor.ts). It draws the same snapshot as the 2D chart at three depths:
//
//   sky     you (the Lodestar) at the centre, a constellation per venture, a star per project
//   system  one project: its AI crew as the star, a planet per category, an item per moon,
//           agents as satellites, the four gates as rings around every planet
//   planet  one category up close
//
// Every click, tooltip and command goes back to the page through window.__lodestarSky, so commands
// keep their one path (confirmation, token, gates). Text written by agents only ever reaches the DOM
// through textContent or the page's tipHtml (esc()).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const bridge = window.__lodestarSky;

// ── constants ──────────────────────────────────────────────────────────────
// The four gates are rings around every planet, in the order work crosses them on its way in:
// [gate, distance above the surface, colour]. Items waiting at a gate sit on its ring.
const RING_GATES = [['plan', 4.2, '#fbb315'], ['review', 3.2, '#9887ef'], ['release', 2.2, '#27c15a'], ['publish', 1.2, '#e24d8b']];
const GATE_OFF = Object.fromEntries(RING_GATES.map(([id, off]) => [id, off]));
// Where a moon orbits, above the surface: backlog outside the plan ring, work in progress between plan and review.
const ZONE = { candidate: 6.3, scored: 5.6, selected: 4.9, plan: GATE_OFF.plan, building: 3.7, review: GATE_OFF.review };
const zoneOf = (stage, atPlan) => (stage >= 4 ? ZONE.review : atPlan ? ZONE.plan : stage === 3 ? ZONE.building : stage === 2 ? ZONE.selected : stage === 1 ? ZONE.scored : ZONE.candidate);
const CREW_R = 6.6;
const KINDCOL = { 'decision-request': '#d9b45a', decision: '#d9b45a', order: '#ffd36b', question: '#e8ecf2', answer: '#c9d3e0', blocker: '#dc3c3d', review: '#9887ef', handoff: '#7fb0ff', fyi: '#6f8aa8' };
const ROLECOL = { builder: '#7fb0ff', reviewer: '#b9a8ff', buddy: '#6fe3b5' };
const ROLE_GLYPH = { builder: 'B', reviewer: 'R', buddy: 'O' };
const SEVCOL = { critical: '#dc3c3d', serious: '#f18a59', warning: '#d9b45a' };
// A project's star takes its colour from how its AI crew is running.
const STAR = {
  steady: { hot: '#fff2c9', cool: '#f0a530', glow: '#ffcf70', word: 'steady' },
  busy: { hot: '#f1f7ff', cool: '#5aa2f5', glow: '#9fd0ff', word: 'busy' },
  strained: { hot: '#ffd9b0', cool: '#e2401f', glow: '#ff6a4d', word: 'strained' },
  dormant: { hot: '#b9b2cc', cool: '#4a4466', glow: '#857da3', word: 'dormant' },
};
const starOf = (s) => (Object.hasOwn(STAR, s) ? STAR[s] : STAR.steady);
const HEX = /^#[0-9a-fA-F]{6}$/;
const safeCol = (c, d = '#8fa4c4') => (typeof c === 'string' && HEX.test(c) ? c : d);
const reduced = !!bridge?.reducedMotion;

const deg = (d) => (d * Math.PI) / 180;
const polar = (r, a, y = 0) => new THREE.Vector3(r * Math.cos(deg(a)), y, -r * Math.sin(deg(a)));
function hashInt(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; }
const hash = (s) => (hashInt(s) % 10000) / 10000;
function prng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const ease = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

/** An item's phase decides its colour and how brightly it burns. */
function phase(i) {
  if (i.status === 'rejected') return { col: '#4a5260', glow: 0.1 };
  if (i.status === 'done') return { col: '#5fd38a', glow: 0.5 };
  if (i.blockedBy.length) return { col: '#ff6b6b', glow: 0.45 };
  if (i.status === 'in-progress') return { col: '#ffd36b', glow: 1, pulse: true };
  if (i.ready) return { col: '#f2f6ff', glow: 0.8 };
  if (i.status === 'selected' || i.status === 'scored') return { col: '#a9c4ff', glow: 0.4 };
  return { col: '#7d8796', glow: 0.18 }; // candidate
}
// Moons of a project we only have totals for: stand-ins, spread over the stages.
const STAND_IN = [
  { stage: 0, col: '#7d8796', glow: 0.18 }, { stage: 1, col: '#a9c4ff', glow: 0.4 }, { stage: 2, col: '#f2f6ff', glow: 0.8 },
  { stage: 3, col: '#ffd36b', glow: 1, pulse: true }, { stage: 1, col: '#a9c4ff', glow: 0.4 }, { stage: 4, col: '#ffd36b', glow: 1, pulse: true },
];

// ── textures ───────────────────────────────────────────────────────────────
function canvasTexture(draw, w = 128, h = w) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const GLOW = canvasTexture((g, s) => {
  const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.16, 'rgba(255,255,255,.5)'); r.addColorStop(0.42, 'rgba(255,255,255,.11)'); r.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = r; g.fillRect(0, 0, s, s);
});
const RAYS = canvasTexture((g, s) => {
  // four long spikes and four short ones: the Lodestar's compass star
  g.translate(s / 2, s / 2);
  for (let k = 0; k < 8; k++) {
    const len = (k % 2 ? 0.26 : 0.5) * s, w = s * (k % 2 ? 0.014 : 0.024);
    const grd = g.createLinearGradient(0, 0, len, 0);
    grd.addColorStop(0, 'rgba(255,255,255,.95)'); grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.beginPath(); g.moveTo(0, -w); g.lineTo(len, 0); g.lineTo(0, w); g.closePath(); g.fill();
    g.rotate(Math.PI / 4);
  }
}, 256);
const RING = canvasTexture((g, s) => {
  g.strokeStyle = 'rgba(255,255,255,.95)'; g.lineWidth = s * 0.05;
  g.beginPath(); g.arc(s / 2, s / 2, s * 0.42, 0, Math.PI * 2); g.stroke();
});
const SHARED_TEX = new Set([GLOW, RAYS, RING]);

/** A planet's surface and its night lights, painted from the category's colour. One light cluster per shipped item. */
function planetTextures(id, color, lights) {
  const rnd = prng(hashInt('planet:' + id));
  const hsl = {}; new THREE.Color(color).getHSL(hsl);
  const col = (dh, s, l, a = 1) => `hsla(${(((hsl.h + dh) % 1 + 1) % 1) * 360},${clamp(s, 0, 1) * 100}%,${clamp(l, 0, 1) * 100}%,${a})`;
  const W = 512, H = 256;
  const gas = rnd() < 0.35;
  const blob = (g, x, y, rx, ry, rot) => { for (const dx of [-W, 0, W]) { g.beginPath(); g.ellipse(x + dx, y, rx, ry, rot, 0, Math.PI * 2); g.fill(); } };
  const map = canvasTexture((g) => {
    g.fillStyle = col(0, hsl.s * 0.85, 0.36); g.fillRect(0, 0, W, H);
    if (gas) {
      for (let y = 0; y < H;) { const h = 5 + rnd() * 24; g.fillStyle = col((rnd() - 0.5) * 0.07, hsl.s * (0.5 + rnd() * 0.5), 0.3 + rnd() * 0.36, 0.92); g.fillRect(0, y, W, h); y += h; }
      for (let k = 0; k < 46; k++) { g.fillStyle = col((rnd() - 0.5) * 0.1, hsl.s * 0.7, 0.3 + rnd() * 0.35, 0.28); blob(g, rnd() * W, rnd() * H, 18 + rnd() * 60, 2 + rnd() * 7, 0); }
      g.fillStyle = col(0.04, hsl.s, 0.62, 0.55); blob(g, rnd() * W, H * (0.3 + rnd() * 0.4), 22, 11, 0); // one great storm
    } else {
      for (let k = 0; k < 90; k++) { g.fillStyle = col(0.1 * (rnd() - 0.35), hsl.s * (0.5 + rnd() * 0.5), 0.44 + rnd() * 0.26, 0.55); blob(g, rnd() * W, H * (0.12 + rnd() * 0.76), 8 + rnd() * 46, 5 + rnd() * 22, rnd() * 3); }
      for (let k = 0; k < 30; k++) { g.fillStyle = col(-0.06, hsl.s * 0.9, 0.16 + rnd() * 0.1, 0.4); blob(g, rnd() * W, rnd() * H, 6 + rnd() * 30, 3 + rnd() * 12, rnd() * 3); }
      g.fillStyle = 'rgba(255,255,255,.82)'; g.fillRect(0, 0, W, 9 + rnd() * 8); g.fillRect(0, H - 9 - rnd() * 8, W, 20);
      for (let k = 0; k < 34; k++) { g.fillStyle = `rgba(255,255,255,${0.06 + rnd() * 0.12})`; blob(g, rnd() * W, rnd() * H, 20 + rnd() * 70, 2 + rnd() * 6, (rnd() - 0.5) * 0.4); }
    }
  }, W, H);
  const lrnd = prng(hashInt('lights:' + id));
  const emissive = canvasTexture((g) => {
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    for (let k = 0; k < Math.min(lights, 48); k++) {
      const cx = lrnd() * W, cy = H * (0.18 + lrnd() * 0.64);
      const n = 5 + Math.floor(lrnd() * 9);
      for (let j = 0; j < n; j++) {
        g.fillStyle = `rgba(255,${205 + Math.floor(lrnd() * 40)},${130 + Math.floor(lrnd() * 60)},${0.55 + lrnd() * 0.45})`;
        const r = 0.7 + lrnd() * 1.3;
        g.beginPath(); g.arc(cx + (lrnd() - 0.5) * 22, cy + (lrnd() - 0.5) * 12, r, 0, Math.PI * 2); g.fill();
      }
    }
  }, W, H);
  return { map, emissive };
}

// ── shaders ────────────────────────────────────────────────────────────────
const NOISE = `
float h3(vec3 p){p=fract(p*.3183099+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float n3(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.-2.*f);
  return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z);}
float fbm(vec3 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*n3(p);p*=2.03;a*=.5;}return s;}`;
function starMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { t: { value: 0 }, hot: { value: new THREE.Color('#fff2c9') }, cool: { value: new THREE.Color('#f0a530') }, flare: { value: 0 } },
    vertexShader: 'varying vec3 vP;varying vec3 vN;varying vec3 vV;void main(){vP=position;vN=normalize(normalMatrix*normal);vec4 mv=modelViewMatrix*vec4(position,1.);vV=normalize(-mv.xyz);gl_Position=projectionMatrix*mv;}',
    fragmentShader: `uniform float t;uniform vec3 hot;uniform vec3 cool;uniform float flare;varying vec3 vP;varying vec3 vN;varying vec3 vV;${NOISE}
      void main(){float n=fbm(vP*2.6+vec3(0.,t*.22,t*.13));float g=fbm(vP*7.+vec3(t*.4,0.,-t*.3));
        float k=smoothstep(.28,.78,n*.75+g*.35);vec3 c=mix(cool,hot,k);
        float rim=pow(1.-max(dot(vN,vV),0.),2.2);c+=hot*rim*.5;c*=.92+flare*.35;gl_FragColor=vec4(c,1.);}`,
  });
}
function atmosphereMaterial(color) {
  return new THREE.ShaderMaterial({
    uniforms: { c: { value: new THREE.Color(color) }, power: { value: 1 } },
    vertexShader: 'varying vec3 vN;varying vec3 vV;void main(){vN=normalize(normalMatrix*normal);vec4 mv=modelViewMatrix*vec4(position,1.);vV=normalize(-mv.xyz);gl_Position=projectionMatrix*mv;}',
    fragmentShader: 'uniform vec3 c;uniform float power;varying vec3 vN;varying vec3 vV;void main(){float i=pow(clamp(.82+dot(vN,vV),0.,1.),3.2);gl_FragColor=vec4(c,1.)*i*power;}',
    side: THREE.BackSide, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false,
  });
}
function nebulaMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { t: { value: 0 } },
    vertexShader: 'varying vec3 vD;void main(){vD=normalize(position);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader: `uniform float t;varying vec3 vD;${NOISE}
      void main(){vec3 d=vD;float band=exp(-pow((d.y*.9+d.x*.35)*2.6,2.));
        float n=fbm(d*2.4+vec3(t*.004,0.,0.));float m=fbm(d*5.2+7.3);
        vec3 col=vec3(.018,.026,.05);
        col+=vec3(.10,.13,.26)*band*smoothstep(.35,.85,n)*.9;
        col+=vec3(.20,.09,.24)*smoothstep(.55,.9,n*m*1.9)*(.35+band*.6);
        col+=vec3(.05,.16,.17)*smoothstep(.6,.95,fbm(d*3.1-4.))*.35;
        gl_FragColor=vec4(col,1.);}`,
    side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
  });
}

// ── small builders ─────────────────────────────────────────────────────────
const glowSprite = (color, opacity = 1, tex = GLOW) => new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
const SPHERE = new THREE.SphereGeometry(1, 24, 16);
const SPHERE_HI = new THREE.SphereGeometry(1, 64, 40);
const SHARED_GEO = new Set([SPHERE, SPHERE_HI]);
const HIT = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, colorWrite: false });
const lineMat = (color, opacity) => new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
function circle(r, color, opacity, seg = 96) {
  const pts = []; for (let k = 0; k <= seg; k++) { const a = (k / seg) * Math.PI * 2; pts.push(new THREE.Vector3(r * Math.cos(a), 0, r * Math.sin(a))); }
  return new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), lineMat(color, opacity));
}
function label(cls, color) {
  const d = document.createElement('div');
  d.className = 'lbl3d ' + (cls || '');
  const a = document.createElement('span'), b = document.createElement('small');
  d.append(a, b);
  if (color) d.style.color = color;
  const o = new CSS2DObject(d);
  o.userData.set = (main, sub = '') => { if (a.textContent !== main) a.textContent = main; if (b.textContent !== sub) b.textContent = sub; };
  return o;
}
function hitMesh(scale, userData) { const m = new THREE.Mesh(SPHERE, HIT); m.scale.setScalar(scale); m.userData = userData; return m; }
function disposeTree(o) {
  o.traverse((x) => {
    if (x.isCSS2DObject) x.element.remove();
    if (x.material && x.material !== HIT) {
      for (const k of ['map', 'emissiveMap']) if (x.material[k] && !SHARED_TEX.has(x.material[k])) x.material[k].dispose();
      x.material.dispose();
    }
    if (x.geometry && !SHARED_GEO.has(x.geometry)) x.geometry.dispose();
  });
  o.removeFromParent();
}

// ── scene ──────────────────────────────────────────────────────────────────
function create(host) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  } catch (e) {
    throw new Error('WebGL is not available');
  }
  let pixelRatio = Math.min(2, window.devicePixelRatio || 1);
  renderer.setPixelRatio(pixelRatio);
  host.appendChild(renderer.domElement);
  renderer.domElement.setAttribute('role', 'img');
  renderer.domElement.setAttribute('aria-label', 'The sky in 3D: each project is a star system with a planet per category, a moon per item and the four gates as rings around each planet. The Sky, Items and Crew tabs list the same things as tables.');
  const labels = new CSS2DRenderer();
  Object.assign(labels.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
  host.appendChild(labels.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05070c);
  const camera = new THREE.PerspectiveCamera(46, 1, 0.5, 30000);
  camera.position.set(0, 1500, 1700);
  const controls = new OrbitControls(camera, renderer.domElement);
  Object.assign(controls, { enableDamping: true, dampingFactor: 0.08, minDistance: 5, maxDistance: 5200, maxPolarAngle: deg(88), autoRotate: !reduced, autoRotateSpeed: 0.22, enablePan: false, zoomSpeed: 1.1 });
  let idleTimer = null;
  controls.addEventListener('start', () => { controls.autoRotate = false; clearTimeout(idleTimer); });
  controls.addEventListener('end', () => { clearTimeout(idleTimer); if (!reduced) idleTimer = setTimeout(() => (controls.autoRotate = true), 30000); });

  // post-processing: bloom, so stars and lit things actually glow. Dropped if the machine can't keep up.
  let composer = null, bloom = null;
  try {
    composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.48, 0.5, 0.72);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());
  } catch (e) {
    composer = null;
  }

  // backdrop: a nebula shell and two layers of distant stars that follow the camera
  const backdrop = new THREE.Group();
  scene.add(backdrop);
  const nebula = new THREE.Mesh(new THREE.SphereGeometry(9000, 32, 20), nebulaMaterial());
  nebula.renderOrder = -10;
  backdrop.add(nebula);
  {
    const rnd = prng(99);
    for (const [n, size, op] of [[2600, 1.2, 0.55], [700, 2.1, 0.8], [140, 3.2, 0.95]]) {
      const pos = new Float32Array(n * 3), colr = new Float32Array(n * 3), c = new THREE.Color();
      for (let i = 0; i < n; i++) {
        const u = rnd() * 2 - 1, a = rnd() * Math.PI * 2, r = 8200, s = Math.sqrt(1 - u * u);
        pos.set([r * s * Math.cos(a), r * u, r * s * Math.sin(a)], i * 3);
        c.setHSL(rnd() < 0.7 ? 0.6 + rnd() * 0.06 : 0.08 + rnd() * 0.06, 0.35 + rnd() * 0.4, 0.62 + rnd() * 0.3);
        colr.set([c.r, c.g, c.b], i * 3);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.BufferAttribute(colr, 3));
      const pts = new THREE.Points(g, new THREE.PointsMaterial({ size, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: op, depthWrite: false, depthTest: false }));
      pts.renderOrder = -9;
      backdrop.add(pts);
    }
  }
  scene.add(new THREE.AmbientLight(0x9fb4d4, 0.85));
  const sun = new THREE.PointLight(0xfff4e0, 3.6, 0, 0);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0xbfd0ff, 0.75); // from the camera, so no planet is ever a black disc
  scene.add(fill, fill.target);

  // ── the sky: you at the centre, ventures around ──
  const skyLayer = new THREE.Group();
  scene.add(skyLayer);
  const you = new THREE.Group();
  const youGlow = glowSprite('#d9b45a', 0.9); youGlow.scale.setScalar(260);
  const youRays = glowSprite('#ffe6a6', 0.85, RAYS); youRays.scale.setScalar(420);
  const youCore = glowSprite('#fff6d8', 1); youCore.scale.setScalar(70);
  const youHit = hitMesh(60, { kind: 'center', id: 'human' });
  const youLabel = label('gate', '#d9b45a'); youLabel.position.set(0, -95, 0);
  you.add(youGlow, youRays, youCore, youHit, youLabel);
  skyLayer.add(you);
  for (const r of [420, 760, 1100]) skyLayer.add(circle(r, 0x8aa0c0, 0.05, 160));
  const ventureLayer = new THREE.Group();
  skyLayer.add(ventureLayer);

  const systems = new Map(); // project id -> system
  let S = null, opts = { showDone: false, showWeb: true };
  let level = 'sky', focus = null, focusPlanet = null; // focus: system id
  let cur = null; // the system of the project this page is about
  let T = 0, lastMs = 0;

  // ── a star system ──
  function makeSystem(id) {
    const group = new THREE.Group();
    // seen from across the sky: a beacon, a few dots for its planets, a name
    const far = new THREE.Group();
    const beacon = glowSprite('#ffffff', 0.95); const core = glowSprite('#ffffff', 1); const alert = glowSprite('#dc3c3d', 0, RING);
    const mini = new THREE.Group();
    const lbl = label('proj'); lbl.position.set(0, -78, 0);
    far.add(beacon, core, alert, mini);
    const hit = hitMesh(62, { kind: 'project', id });
    // up close
    const detail = new THREE.Group(); detail.visible = false;
    const starMat = starMaterial();
    const star = new THREE.Mesh(SPHERE_HI, starMat); star.scale.setScalar(2.7);
    const corona = glowSprite('#ffffff', 0.55); corona.scale.setScalar(13);
    const halo = glowSprite('#ffffff', 0.16); halo.scale.setScalar(34);
    const starHit = hitMesh(3.4, { kind: 'star', id });
    const starLbl = label('gate'); starLbl.position.set(0, -4.4, 0);
    const orbits = new THREE.Group();
    const bodies = new THREE.Group();
    detail.add(star, corona, halo, starHit, starLbl, orbits, bodies);
    group.add(far, lbl, hit, detail);
    skyLayer.add(group);
    const sys = { id, group, far, beacon, core, alert, mini, lbl, hit, detail, star, starMat, corona, halo, starLbl, orbits, bodies, planets: new Map(), target: new THREE.Vector3(), placed: false, state: 'steady', needs: 0, orbitSig: '' };
    systems.set(id, sys);
    return sys;
  }

  function makePlanet(sys, id) {
    const g = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0, emissive: new THREE.Color('#ffd9a0'), emissiveIntensity: 1.6 });
    const mesh = new THREE.Mesh(SPHERE_HI, mat);
    const atmo = new THREE.Mesh(SPHERE_HI, atmosphereMaterial('#ffffff'));
    const tilt = new THREE.Group();
    tilt.rotation.set((hash(id + 'x') - 0.5) * 0.7, 0, (hash(id + 'z') - 0.5) * 0.7);
    const rings = new THREE.Group(); tilt.add(rings);
    const belt = new THREE.Mesh(new THREE.RingGeometry(1.5, 1.82, 64), new THREE.MeshBasicMaterial({ color: '#fbb315', transparent: true, opacity: 0.2, side: THREE.DoubleSide, depthWrite: false }));
    belt.rotation.x = -Math.PI / 2; tilt.add(belt);
    const hit = hitMesh(1.15, { kind: sys === cur ? 'category' : 'pcat', id: sys === cur ? id : `${sys.id}/${id}` });
    const lbl = label('big');
    g.add(mesh, atmo, tilt, hit, lbl);
    sys.bodies.add(g);
    const p = { id, g, mesh, mat, atmo, tilt, rings, belt, hit, lbl, moons: new Map(), r: 2, orbitR: 20, a0: 0, sig: '', ringSig: '', spin: 0.05 + hash(id + 's') * 0.08 };
    sys.planets.set(id, p);
    return p;
  }

  function makeMoon(p, key, id) {
    const g = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.05 });
    const core = new THREE.Mesh(SPHERE, mat);
    const glow = glowSprite('#ffffff', 0.5);
    const ring = glowSprite('#dc3c3d', 0, RING);
    g.add(core, glow, ring);
    const m = { key, id, g, core, mat, glow, ring, lbl: null, r: 4, a: hash(key) * Math.PI * 2, tr: 4, ta: 0, speed: 0.1, seed: hash(key) * 10, flare: 0, fresh: true };
    if (id) {
      g.add(hitMesh(1, { kind: 'item', id }));
      m.lbl = label(''); m.lbl.position.set(0, -0.9, 0); g.add(m.lbl);
    }
    p.moons.set(key, m);
    return m;
  }

  /** Bring one system in line with its description: {state, score, needs, name, sub, planets:[{id,name,sub,color,condition,lights,moons:[…]}]}. */
  function syncSystem(sys, d) {
    const st = starOf(d.state);
    sys.state = d.state; sys.needs = d.needs;
    sys.starMat.uniforms.hot.value.set(st.hot); sys.starMat.uniforms.cool.value.set(st.cool);
    sys.corona.material.color.set(st.glow); sys.halo.material.color.set(st.glow);
    sys.beacon.material.color.set(st.glow); sys.core.material.color.set(st.hot);
    const size = 150 + clamp(d.open + d.done, 0, 60) * 1.8;
    sys.beacon.scale.setScalar(size); sys.core.scale.setScalar(size * 0.26); sys.alert.scale.setScalar(size * 0.62);
    sys.beacon.material.opacity = d.state === 'dormant' ? 0.5 : 0.95;
    sys.lbl.userData.set(d.name, d.sub);
    sys.lbl.element.classList.toggle('current', sys === cur);
    sys.lbl.element.classList.toggle('alert', d.needs > 0);
    sys.starLbl.userData.set(`AI crew · ${st.word}`, d.starSub);
    sys.starLbl.element.style.color = st.glow;

    // planets: spread around the star, alternating two orbits once there are many
    const n = d.planets.length;
    const sig = d.planets.map((p) => p.id).join(',');
    d.planets.forEach((pd, k) => {
      const p = sys.planets.get(pd.id) || makePlanet(sys, pd.id);
      const count = pd.moons.length + pd.lights;
      p.r = 2.3 + Math.min(1.8, count * 0.09);
      p.orbitR = 25 + (n >= 4 ? (k % 2) * 13 : n === 3 ? (k % 2) * 7 : 0);
      p.a0 = (k / Math.max(1, n)) * Math.PI * 2 + 0.6;
      p.mesh.scale.setScalar(p.r); p.atmo.scale.setScalar(p.r * 1.16); p.hit.scale.setScalar(p.r * 1.15); p.belt.scale.setScalar(p.r);
      const color = safeCol(pd.color);
      const tsig = `${color}|${Math.min(pd.lights, 48)}`;
      if (p.sig !== tsig) {
        p.sig = tsig;
        for (const key of ['map', 'emissiveMap']) p.mat[key]?.dispose();
        const tex = planetTextures(sys.id + '/' + pd.id, color, pd.lights);
        p.mat.map = tex.map; p.mat.emissiveMap = tex.emissive; p.mat.needsUpdate = true;
      }
      p.burning = pd.condition === 'burning';
      p.atmo.material.uniforms.c.value.set(p.burning ? '#ff4a3d' : color);
      p.belt.visible = false; // the gate rings show queues now
      p.lbl.userData.set(pd.name, pd.sub + (p.burning ? ' · flaring' : pd.condition === 'contested' ? ' · queue at the gates' : ''));
      p.lbl.element.style.color = color;
      p.lbl.element.classList.toggle('alert', p.burning);
      p.lbl.position.set(0, p.r + 1.5, 0);

      // moons: one ring per stage, the furthest along sit closest; finished items land on the surface
      const rings = new Map();
      for (const md of pd.moons) if (!md.landed) { md.zone = zoneOf(md.stage, md.atPlan); rings.set(md.zone, [...(rings.get(md.zone) ?? []), md]); }
      const seen = new Set();
      for (const md of pd.moons) {
        seen.add(md.key);
        const m = p.moons.get(md.key) || makeMoon(p, md.key, md.id);
        const sizeM = md.landed ? 0.16 : 0.24 + Math.min(0.34, (md.wsjf ?? 0.6) * 0.035);
        if (m.prevStage != null && m.prevStage < 5 && md.stage === 5) m.flare = 1; // a finished item flares once
        m.prevStage = md.stage;
        m.landed = !!md.landed; m.pulse = !!md.pulse; m.stale = !!md.stale; m.size = sizeM; m.glowBase = md.glow;
        m.core.scale.setScalar(sizeM);
        m.mat.color.set(md.col); m.mat.emissive.set(md.col); m.mat.emissiveIntensity = 0.25 + md.glow * 1.1;
        m.glow.material.color.set(md.col); m.glow.material.opacity = md.landed ? 0.4 : 0.1 + md.glow * 0.3;
        m.glow.scale.setScalar(sizeM * (2.2 + md.glow * 2.2));
        m.ring.scale.setScalar(sizeM * 5.5);
        if (m.lbl) { m.lbl.userData.set(md.id.replace('OPP-', '')); m.lbl.element.style.color = md.landed ? '#6fae84' : ''; }
        if (m.landed) {
          const u = hash(md.key + 'u') * 2 - 1, a = hash(md.key + 'a') * Math.PI * 2, s = Math.sqrt(1 - u * u * 0.6);
          if (m.g.parent !== p.mesh) p.mesh.add(m.g);
          // the planet mesh is scaled by its radius, so undo that for the marker
          m.g.position.set(s * Math.cos(a), u * 0.75, s * Math.sin(a)).normalize().multiplyScalar(1.04);
          m.g.scale.setScalar(1 / p.r);
        } else {
          if (m.g.parent !== p.tilt) { p.tilt.add(m.g); m.g.scale.setScalar(1); }
          const ringList = rings.get(md.zone);
          const idx = ringList.indexOf(md);
          m.tr = p.r + md.zone;
          m.ta = (idx / ringList.length) * Math.PI * 2 + md.zone * 0.9;
          m.speed = 0.22 / Math.sqrt(m.tr); // everything circles the same way, slower further out
          if (m.fresh) { m.r = m.tr; m.a = m.ta; }
        }
        m.fresh = false;
      }
      for (const [key, m] of p.moons) if (!seen.has(key)) { disposeTree(m.g); p.moons.delete(key); }
      // the gate rings, lit by what is waiting at each; entries that aren't an item (apps, posts) ride the ring as motes
      const gs = pd.gates || {};
      const rsig = p.r.toFixed(2) + '|' + [...rings.keys()].sort().join(',') + '|' + JSON.stringify(gs);
      if (p.ringSig !== rsig) {
        p.ringSig = rsig;
        while (p.rings.children.length) disposeTree(p.rings.children[0]);
        for (const z of [ZONE.candidate, ZONE.scored, ZONE.selected, ZONE.building]) if (rings.has(z)) p.rings.add(circle(p.r + z, 0xaec3e6, 0.07, 72));
        for (const [gid, off, gcol] of RING_GATES) {
          const g = gs[gid] || { n: 0, bad: false, motes: [] };
          const col = g.bad ? '#dc3c3d' : gcol, R = p.r + off;
          const ring = new THREE.Mesh(new THREE.TorusGeometry(R, g.n ? 0.05 : 0.022, 6, 120), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: g.n ? 0.95 : 0.38 }));
          ring.rotation.x = Math.PI / 2; ring.userData = { pulse: g.n > 0 };
          p.rings.add(ring);
          if (sys === cur) {
            const hit = new THREE.Mesh(new THREE.TorusGeometry(R, 0.22, 6, 48), HIT);
            hit.rotation.x = Math.PI / 2; hit.userData = { kind: 'gate', id: gid };
            p.rings.add(hit);
          }
          const lbl = label('ring', col);
          lbl.userData.set(gid, g.n ? `${g.n} waiting` : '');
          const la = 0.55 + RING_GATES.findIndex((x) => x[0] === gid) * 0.42; // fan the four names out so they don't stack
          lbl.position.set(R * Math.sin(la), 0, R * Math.cos(la)); lbl.userData.near = true;
          p.rings.add(lbl);
          g.motes.slice(0, 8).forEach((state, k) => {
            const m = new THREE.Mesh(SPHERE, new THREE.MeshBasicMaterial({ color: state === 'clear' ? '#5b6b80' : state === 'waiting' ? '#ffd36b' : '#dc3c3d' }));
            m.scale.setScalar(0.13);
            const a = 0.5 + k * 0.32;
            m.position.set(R * Math.cos(a), 0, R * Math.sin(a));
            p.rings.add(m);
          });
        }
      }
    });
    for (const [id, p] of sys.planets) if (!d.planets.some((x) => x.id === id)) { disposeTree(p.g); sys.planets.delete(id); }
    if (sys.orbitSig !== sig + n) {
      sys.orbitSig = sig + n;
      while (sys.orbits.children.length) disposeTree(sys.orbits.children[0]);
      for (const r of new Set([...sys.planets.values()].map((p) => p.orbitR))) sys.orbits.add(circle(r, 0x8aa0c0, 0.1, 160));
      // far view: one dot per planet
      while (sys.mini.children.length) disposeTree(sys.mini.children[0]);
      d.planets.slice(0, 8).forEach((pd, k) => {
        const dot = glowSprite(safeCol(pd.color), 0.95); dot.scale.setScalar(20);
        dot.userData = { a: (k / Math.min(8, n)) * Math.PI * 2, r: 58 + (k % 2) * 16 };
        sys.mini.add(dot);
      });
    }
  }

  // ── the current project's extras: gates, crew, the Lodestar's light, comets ──
  const live = new THREE.Group(); // child of the current system's detail group, same frame
  const gateLayer = new THREE.Group(), unitLayer = new THREE.Group(), cometLayer = new THREE.Group(), waitLayer = new THREE.Group();
  const depLines = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat(0xaec3e6, 0.3));
  const webLines = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat(0xd9b45a, 0.22));
  const dragLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), lineMat(0xffd36b, 0.9));
  dragLine.visible = false; depLines.frustumCulled = webLines.frustumCulled = dragLine.frustumCulled = false;
  const guide = new THREE.Group(); // you, as the guiding light above the system
  const guideGlow = glowSprite('#d9b45a', 0.8); guideGlow.scale.setScalar(5);
  const guideRays = glowSprite('#ffe6a6', 0.8, RAYS); guideRays.scale.setScalar(9);
  const guideLbl = label('gate', '#d9b45a'); guideLbl.position.set(0, -2.6, 0);
  guide.add(guideGlow, guideRays, hitMesh(1.8, { kind: 'center', id: 'human' }), guideLbl);
  live.add(depLines, webLines, gateLayer, unitLayer, waitLayer, cometLayer, guide, dragLine);
  const gates = new Map(), units = new Map(), waits = new Map();
  let depPairs = [], webPairs = [];

  function upsertUnit(u) {
    let o = units.get(u.id);
    if (!o) {
      const g = new THREE.Group();
      const body = new THREE.Mesh(new THREE.OctahedronGeometry(0.28, 0), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true }));
      const wings = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.03, 0.2), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.7 }));
      const glow = glowSprite('#ffffff', 0.55); glow.scale.setScalar(1.4);
      const lbl = label('unit'); lbl.position.set(0, 0.25, 0);
      g.add(body, wings, glow, hitMesh(1.1, { kind: 'unit', id: u.id }), lbl);
      unitLayer.add(g);
      o = { g, body, wings, glow, lbl, seed: hash(u.id) * Math.PI * 2, speed: 0.5 + hash(u.id + 's') * 0.5, fresh: true };
      units.set(u.id, o);
    }
    const col = Object.hasOwn(ROLECOL, u.role) ? ROLECOL[u.role] : '#b8c2d0';
    o.stale = u.state === 'stale';
    for (const m of [o.body, o.wings, o.glow]) m.material.color.set(o.stale ? '#dc3c3d' : col);
    o.body.material.opacity = u.state === 'offline' ? 0.35 : u.state === 'idle' ? 0.75 : 1;
    o.glow.material.opacity = u.state === 'offline' ? 0.12 : 0.55;
    const short = u.id.startsWith(u.role + '-') ? u.id.slice(u.role.length + 1) : u.id.split('-')[0];
    o.lbl.userData.set(`${Object.hasOwn(ROLE_GLYPH, u.role) ? ROLE_GLYPH[u.role] : '?'} ${short}`);
    o.lbl.element.style.color = o.stale ? '#ff9c9d' : '';
    o.opp = u.opp; o.id = u.id;
  }

  // where things are, in the current system's frame
  const tmp = new THREE.Vector3();
  const local = (obj) => obj.getWorldPosition(new THREE.Vector3()).sub(cur.group.position);
  function moonOf(id) { if (!cur) return null; for (const p of cur.planets.values()) { const m = p.moons.get(id); if (m) return m; } return null; }
  const itemPos = (id) => { const m = moonOf(id); return m && m.g.visible ? local(m.g) : null; };
  const unitPos = (id) => units.get(id)?.g.position.clone();
  // Where a message goes: mirrors the 2D chart's targetPos().
  function targetPos(to, kind, opp) {
    // a plan or a review request goes to the item waiting on that ring, else to the planet where that gate is busiest
    if (kind === 'decision-request') return (opp && itemPos(opp)) || gates.get('plan')?.g.position.clone();
    if (kind === 'review' && to === 'reviewer') return (opp && itemPos(opp)) || gates.get('review')?.g.position.clone();
    if (units.has(to)) return unitPos(to);
    if (/^OPP-\d{4}$/.test(to)) { const h = S.items.find((i) => i.id === to)?.holder; return (h && unitPos(h)) || itemPos(to) || new THREE.Vector3(); }
    if (to === 'human' || to === 'all') return guide.position.clone();
    const role = S.units.find((u) => u.role === to);
    return (role && unitPos(role.id)) || new THREE.Vector3();
  }
  const sourcePos = (from) => unitPos(from) || (from === 'human' || S.units.some((u) => u.id === from && u.role === 'human') ? guide.position.clone() : new THREE.Vector3());
  function arc(a, b, lift = 0.28) {
    const mid = a.clone().add(b).multiplyScalar(0.5);
    mid.y += 1.5 + a.distanceTo(b) * lift;
    return new THREE.QuadraticBezierCurve3(a, mid, b);
  }

  // ── comets: messages in flight, and asks that circle the Lodestar until someone answers ──
  const comets = [];
  const TRAIL = 26;
  function comet(c, delay) {
    if (!cur || comets.length > 80) return;
    const a = sourcePos(c.from);
    for (const to of c.to) {
      const b = targetPos(to, c.kind, c.opp);
      if (!a || !b || a.distanceTo(b) < 0.5) continue;
      const col = Object.hasOwn(KINDCOL, c.kind) ? KINDCOL[c.kind] : '#c9d3e0';
      const head = glowSprite(col, 0); head.scale.setScalar(1.5);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL * 3), 3));
      const colors = new Float32Array(TRAIL * 3), cc = new THREE.Color(col);
      for (let i = 0; i < TRAIL; i++) { const f = Math.pow(1 - i / TRAIL, 1.6); colors.set([cc.r * f, cc.g * f, cc.b * f], i * 3); }
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      const trail = new THREE.Line(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
      trail.frustumCulled = false;
      cometLayer.add(head, trail);
      const curve = arc(a, b);
      comets.push({ curve, head, trail, col, start: performance.now() + delay, dur: reduced ? 1 : 1500 + curve.getLength() * 30, b });
    }
  }
  function ripple(at, col) {
    if (reduced) return; // no motion asked for: the comet simply arrives
    const r = glowSprite(col, 1, RING); r.position.copy(at); r.scale.setScalar(0.8);
    cometLayer.add(r);
    comets.push({ ripple: r, start: performance.now(), dur: 900 });
  }
  function stepComets(now) {
    for (let k = comets.length - 1; k >= 0; k--) {
      const c = comets[k];
      const t = (now - c.start) / c.dur;
      if (c.ripple) {
        if (t >= 1) { disposeTree(c.ripple); comets.splice(k, 1); continue; }
        c.ripple.scale.setScalar(0.8 + t * 4); c.ripple.material.opacity = 1 - t;
        continue;
      }
      if (t < 0) continue;
      if (t >= 1) { disposeTree(c.head); disposeTree(c.trail); comets.splice(k, 1); ripple(c.b, c.col); continue; }
      c.head.position.copy(c.curve.getPointAt(t)); c.head.material.opacity = 1;
      const pos = c.trail.geometry.attributes.position;
      for (let i = 0; i < TRAIL; i++) { const p = c.curve.getPointAt(Math.max(0, t - i * 0.011)); pos.setXYZ(i, p.x, p.y, p.z); }
      pos.needsUpdate = true; c.trail.material.opacity = 0.9;
    }
  }
  function syncWaits() {
    const asks = S.oracle.needsYou.filter((n) => n.kind === 'decision-request' || n.kind === 'question' || n.kind === 'blocker').slice(0, 14);
    asks.forEach((n, k) => {
      let o = waits.get(n.id);
      if (!o) {
        const g = new THREE.Group();
        const head = glowSprite('#ffffff', 1); head.scale.setScalar(1.25);
        const tail = glowSprite('#ffffff', 0.5); tail.scale.set(2.6, 0.7, 1);
        g.add(head, tail, hitMesh(0.75, { kind: 'need', id: n.id }));
        waitLayer.add(g);
        o = { g, head, tail, seed: hash(n.id) * Math.PI * 2 };
        waits.set(n.id, o);
      }
      const col = Object.hasOwn(KINDCOL, n.kind) ? KINDCOL[n.kind] : '#d9b45a';
      o.head.material.color.set(col); o.tail.material.color.set(col);
      o.r = 3.2 + (k % 3) * 0.9; o.speed = 0.5 - (k % 3) * 0.1; o.tiltA = (k * 0.7) % Math.PI;
    });
    for (const [id, o] of waits) if (!asks.some((n) => n.id === id)) { disposeTree(o.g); waits.delete(id); }
  }

  // ── describing projects ──
  const subline = (p) => `${starOf(p.state).word} · ${p.open} open${p.needsYou ? ` · ${p.needsYou} need you` : ''}`;
  function describeCurrent(p) {
    const star = S.project.star;
    const catOfItem = new Map(S.items.map((i) => [i.id, i.category]));
    const cats = S.project.categories;
    const home = (cats.find((c) => c.id === 'product') || cats[0])?.id; // where gate entries with no item ride (apps at the release gate)
    const G = {}, atPlan = new Set();
    for (const gate of S.gates) for (const e of gate.entries) {
      const cat = (e.opp && catOfItem.get(e.opp)) || home;
      const g = ((G[cat] ??= {})[gate.id] ??= { n: 0, bad: false, motes: [] });
      if (e.state !== 'clear') { g.n++; if (e.state !== 'waiting') g.bad = true; }
      if (gate.id === 'plan' && e.opp && e.state !== 'clear') atPlan.add(e.opp);
      if (gate.id === 'release' || gate.id === 'publish' || !e.opp) g.motes.push(e.state);
    }
    return {
      state: star.state, needs: S.oracle.needsYou.length, open: p.open, done: p.done, name: p.name, sub: subline(p),
      starSub: `${star.score}/100 · ${star.agents.active} active`,
      planets: S.project.categories.map((c) => ({
        id: c.id, name: c.name, sub: `${c.open} open · ${c.done} shipped`, color: c.color, condition: c.condition, lights: c.done, gates: G[c.id] || {},
        moons: S.items.filter((i) => i.category === c.id && ((i.stage >= 0 && i.stage < 5) || opts.showDone))
          .map((i) => ({ key: i.id, id: i.id, stage: i.stage, ...phase(i), wsjf: i.wsjf, stale: i.stale, atPlan: atPlan.has(i.id), landed: i.stage === 5 || i.stage < 0 })),
      })),
    };
  }
  function describeOther(p) {
    return {
      state: p.state, needs: p.needsYou, open: p.open, done: p.done, name: p.name, sub: subline(p),
      starSub: `${Math.round(p.score)}/100 · ${p.agents} active`,
      planets: (p.categories || []).map((c) => ({
        id: c.id, name: c.name, sub: `${c.open} open · ${c.done} shipped`, color: c.color, condition: 'calm', lights: c.done,
        moons: Array.from({ length: Math.min(c.open, 12) }, (_, k) => ({ key: '~' + k, id: null, ...STAND_IN[(k + hashInt(c.id)) % STAND_IN.length], wsjf: 1 + hash(c.id + k) * 8 })),
      })),
    };
  }

  // ── update from a snapshot, in place ──
  let ventureSig = '', pickables = [], introDone = false, curDesc = null;
  function update(snap, o) {
    S = snap; opts = { ...opts, ...o };
    const V = S.sky.ventures;
    const seen = new Set();
    const lines = [];
    V.forEach((v, vi) => {
      const va = 70 - vi * (360 / V.length);
      const n = v.projects.length, rho = n === 1 ? 0 : 130 + n * 20;
      const centre = polar(V.length === 1 && n === 1 ? 520 : 660, va);
      const pts = [];
      v.projects.forEach((p, pi) => {
        seen.add(p.id);
        const sys = systems.get(p.id) || makeSystem(p.id);
        if (p.current) cur = sys;
        sys.target.copy(centre).add(polar(rho, va + 180 + (pi / n) * 360 + hash(v.id) * 40, (hash(p.id) - 0.5) * 140));
        if (!sys.placed) { sys.group.position.copy(sys.target); sys.placed = true; }
        pts.push(sys.target.clone());
      });
      lines.push({ id: v.id, name: v.name, centre, rho, va, pts, count: n });
    });
    for (const [id, sys] of systems) if (!seen.has(id)) { disposeTree(sys.group); systems.delete(id); if (focus === id) { focus = null; level = 'sky'; } }
    if (cur && live.parent !== cur.detail) cur.detail.add(live);
    for (const v of V) for (const p of v.projects) syncSystem(systems.get(p.id), p.current ? (curDesc = describeCurrent(p)) : describeOther(p));

    // constellations: a line through each venture's projects, a faint heading from you to it, its name
    const sig = JSON.stringify(lines.map((l) => [l.id, l.name, l.pts.map((p) => p.toArray().map(Math.round))]));
    if (sig !== ventureSig) {
      ventureSig = sig;
      while (ventureLayer.children.length) disposeTree(ventureLayer.children[0]);
      for (const l of lines) {
        if (l.pts.length > 1) ventureLayer.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(l.pts.length > 2 ? [...l.pts, l.pts[0]] : l.pts), lineMat(0xaec3e6, 0.3)));
        ventureLayer.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([polar(110, l.va), l.centre.clone()]), lineMat(0xd9b45a, 0.12)));
        const name = label('venture', '#c9b27a');
        name.userData.set(l.name, `${l.count} project${l.count === 1 ? '' : 's'}`);
        name.position.copy(l.centre).setY(l.rho * 0.6 + 190);
        ventureLayer.add(name);
      }
    }

    // the current project's gates, crew and waiting asks
    if (cur) {
      guide.position.copy(cur.target).multiplyScalar(-1).setY(0).normalize().multiplyScalar(47).setY(20);
      // a gate "is" wherever most is waiting at it: that planet's ring is where its comets and fly-tos go
      const firstPlanet = cur.planets.values().next().value;
      for (const gate of S.gates) {
        let best = null, bestN = -1;
        for (const pd of curDesc.planets) { const n = pd.gates?.[gate.id]?.n ?? 0; if (n > bestN) { bestN = n; best = cur.planets.get(pd.id); } }
        const pl = best || firstPlanet;
        if (pl) gates.set(gate.id, { g: pl.g, planet: pl.id });
      }
      const perItem = {}; let idle = 0;
      for (const u of S.units) {
        if (u.role === 'human') continue;
        upsertUnit(u);
        const o2 = units.get(u.id);
        const onMoon = u.opp && moonOf(u.opp);
        o2.onMoon = !!onMoon;
        o2.slot = onMoon ? (perItem[u.opp] = (perItem[u.opp] || 0) + 1) - 1 : idle++;
      }
      for (const [id, o2] of units) if (!S.units.some((u) => u.id === id && u.role !== 'human')) { disposeTree(o2.g); units.delete(id); }
      syncWaits();
      const need = S.oracle.needsYou, top = need[0]?.severity;
      const ccol = Object.hasOwn(SEVCOL, top) ? SEVCOL[top] : '#d9b45a';
      guideGlow.material.color.set(ccol);
      guideLbl.userData.set('you', need.length ? `${need.length} waiting` : 'all clear');
      guideLbl.element.style.color = ccol;
      // dependency lines between moons, and who has been talking to whom
      depPairs = [];
      for (const it of S.items) { const a = moonOf(it.id); if (!a || a.landed) continue; for (const d of it.dependsOn) { const b = moonOf(d); if (b) depPairs.push([b, a]); } }
      depLines.geometry.dispose(); depLines.geometry = new THREE.BufferGeometry();
      depLines.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(Math.max(1, depPairs.length) * 6), 3));
      webPairs = [];
      if (opts.showWeb) {
        const cutoff = Date.parse(S.at) - 24 * 3600e3, got = new Set();
        for (const c of S.couriers) {
          if (Date.parse(c.at) < cutoff) continue;
          for (const to of c.to) { const k = `${c.from}>${to}>${c.kind === 'decision-request' || (c.kind === 'review' && to === 'reviewer') ? c.kind + c.opp : ''}`; if (!got.has(k) && webPairs.length < 36) { got.add(k); webPairs.push({ from: c.from, to, kind: c.kind, opp: c.opp }); } }
        }
      }
      webLines.geometry.dispose(); webLines.geometry = new THREE.BufferGeometry();
      webLines.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(Math.max(1, webPairs.length) * WEB_SEG * 6), 3));
    }
    const all = V.flatMap((v) => v.projects);
    const others = all.reduce((s, p) => s + (p.current ? 0 : p.needsYou), 0);
    youLabel.userData.set('you · the Lodestar', `${S.oracle.needsYou.length + others} waiting · ${all.length} project${all.length === 1 ? '' : 's'}`);
    pickables = [];
    skyLayer.traverse((x) => { if (x.material === HIT) pickables.push(x); });
    renderHud();
    if (!introDone && cur) {
      introDone = true;
      if (all.length > 1 && !reduced) { jump(viewSky()); setTimeout(() => { if (level === 'sky' && !userMoved) goSystem(cur.id, 2600); }, 1100); }
      else { level = 'system'; focus = cur.id; jump(viewSystem(cur)); renderHud(); }
    }
  }
  const WEB_SEG = 14;

  // ── camera: three depths, flown between ──
  let tween = null, follow = null, lastFollow = new THREE.Vector3(), userMoved = false, crumb = '';
  const azimuth = () => Math.atan2(camera.position.x - controls.target.x, camera.position.z - controls.target.z);
  const offsetAt = (dist, elev, az = azimuth()) => new THREE.Vector3(Math.sin(az) * Math.cos(elev) * dist, Math.sin(elev) * dist, Math.cos(az) * Math.cos(elev) * dist);
  const viewSky = () => ({ get: () => new THREE.Vector3(), offset: offsetAt(2900, deg(50), level === 'sky' ? azimuth() : 0) });
  const viewSystem = (sys) => ({ get: () => sys.group.position.clone(), offset: offsetAt(104, deg(40)) });
  function limits() {
    const [min, max] = level === 'sky' ? [600, 5200] : level === 'system' ? [14, 560] : [3.5, 110];
    controls.minDistance = min; controls.maxDistance = max;
  }
  function jump(view) {
    tween = null;
    controls.target.copy(view.get()); camera.position.copy(controls.target).add(view.offset);
    limits(); controls.update();
  }
  function flyTo(view, ms = 1500) {
    if (reduced) return jump(view);
    controls.minDistance = 0.1; controls.maxDistance = Infinity;
    tween = { t0: performance.now(), dur: ms, fromPos: camera.position.clone(), fromTgt: controls.target.clone(), view };
  }
  function goSky() { level = 'sky'; focus = null; follow = null; crumb = ''; flyTo(viewSky(), 1800); renderHud(); }
  function goSystem(id, ms = 1600) {
    const sys = systems.get(id); if (!sys) return;
    level = 'system'; focus = id; follow = null; crumb = '';
    flyTo(viewSystem(sys), ms); renderHud();
  }
  /** Fly close to one thing in a system (a planet, a moon, a gate…) and stay with it as it moves. */
  function goClose(sysId, obj, text, dist) {
    const sys = systems.get(sysId); if (!sys || !obj) return;
    const get = () => obj.getWorldPosition(new THREE.Vector3());
    level = 'close'; focus = sysId; crumb = text; follow = get;
    sys.detail.visible = true; sys.group.updateMatrixWorld(true);
    lastFollow.copy(get());
    flyTo({ get, offset: offsetAt(dist, deg(24)) }, 1300); renderHud();
  }
  function goPlanet(sysId, planetId) { const sys = systems.get(sysId), p = sys?.planets.get(planetId); if (p) goClose(sysId, p.g, p.lbl.element.firstChild.textContent, p.r * 4 + 11); }
  function focusOn(kind, id) {
    if (!cur) return false;
    const obj = kind === 'item' ? moonOf(id)?.g : kind === 'unit' ? units.get(id)?.g : kind === 'gate' ? gates.get(id)?.g : kind === 'category' ? cur.planets.get(id)?.g : kind === 'need' ? waits.get(id)?.g ?? guide : kind === 'center' ? guide : null;
    if (kind === 'category') return goPlanet(cur.id, id), true;
    if (kind === 'gate') { const at = gates.get(id); if (!at) return false; return goPlanet(cur.id, at.planet), true; }
    if (kind === 'star' || kind === 'project') return goSystem(systems.has(id) ? id : cur.id), true;
    if (!obj) return false;
    goClose(cur.id, obj, kind === 'item' ? id : kind === 'gate' ? `${id} gate` : kind === 'unit' ? id : 'you', kind === 'item' ? 9 : 12);
    return true;
  }

  // ── heads-up display: where you are, and what needs you ──
  const hud = document.createElement('div'); hud.className = 'skyhud';
  const crumbs = document.createElement('nav'); crumbs.className = 'crumbs'; crumbs.setAttribute('aria-label', 'Where you are in the sky');
  const needBtn = document.createElement('button'); needBtn.type = 'button'; needBtn.className = 'needbtn';
  const hint = document.createElement('span'); hint.className = 'hudhint';
  hud.append(crumbs, needBtn, hint);
  host.appendChild(hud);
  for (const ev of ['pointerdown', 'wheel', 'dblclick']) hud.addEventListener(ev, (e) => e.stopPropagation());
  function crumbBtn(text, go, here) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = text;
    if (here) b.setAttribute('aria-current', 'location'); else b.addEventListener('click', go);
    return b;
  }
  function renderHud() {
    crumbs.replaceChildren();
    const sep = () => { const s = document.createElement('span'); s.textContent = '›'; return s; };
    crumbs.append(crumbBtn('✦ Sky', goSky, level === 'sky'));
    const sys = focus && systems.get(focus);
    if (sys) crumbs.append(sep(), crumbBtn(sys.lbl.element.firstChild.textContent, () => goSystem(sys.id), level === 'system'));
    if (sys && level === 'close' && crumb) crumbs.append(sep(), crumbBtn(crumb, () => {}, true));
    if (!S) return;
    const mine = S.oracle.needsYou.length;
    const others = S.sky.ventures.flatMap((v) => v.projects).filter((p) => !p.current && p.needsYou).length;
    needBtn.textContent = mine + others ? `◎ Fly to what needs me · ${mine}${others ? ` + ${others} project${others === 1 ? '' : 's'}` : ''}` : '◎ Nothing needs you';
    needBtn.disabled = !(mine + others);
    hint.textContent = (level === 'sky' ? 'click a star to fly in' : level === 'system' ? 'click a planet · drag an agent onto a moon to send it' : 'scroll out to pull back') + ' · keys: n next need, h home, 0 sky';
  }
  let needIdx = 0;
  const GATE_FOR = { post: 'publish', release: 'release', merge: 'review', 'decision-request': 'plan' };
  needBtn.addEventListener('click', () => {
    if (!S || !cur) return;
    const stops = [...S.oracle.needsYou.map((n) => ({ n })), ...S.sky.ventures.flatMap((v) => v.projects).filter((p) => !p.current && p.needsYou).map((p) => ({ p }))];
    if (!stops.length) return;
    const stop = stops[needIdx++ % stops.length];
    userMoved = true;
    if (stop.p) { goSystem(stop.p.id); bridge.open('project', stop.p.id); return; }
    const n = stop.n;
    const waiting = waits.get(n.id);
    if (waiting) goClose(cur.id, waiting.g, 'waiting on you', 10);
    else if (n.opp && moonOf(n.opp)) focusOn('item', n.opp);
    else if (Object.hasOwn(GATE_FOR, n.kind) && gates.has(GATE_FOR[n.kind])) focusOn('gate', GATE_FOR[n.kind]);
    else goSystem(cur.id);
    bridge.open('need', n.id);
  });

  // ── interaction ──
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const shown = (x) => { for (let o = x; o; o = o.parent) if (!o.visible) return false; return true; };
  function pick(ev, only) {
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    for (const h of ray.intersectObjects(pickables, false)) if (shown(h.object) && (!only || h.object.userData.kind === only)) return h.object;
    return null;
  }
  let down = null, drag = null;
  const el = renderer.domElement;
  el.addEventListener('pointermove', (ev) => {
    if (drag) {
      if (!drag.active && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 6) { drag.active = true; dragLine.visible = true; el.style.cursor = 'grabbing'; bridge.hideTip(); }
      if (!drag.active) return;
      const over = pick(ev, 'item');
      drag.over = over && !moonOf(over.userData.id)?.landed ? over.userData.id : null;
      const a = units.get(drag.unit)?.g.position ?? tmp.set(0, 0, 0);
      let b = drag.over ? itemPos(drag.over) : null;
      if (!b) { b = new THREE.Vector3(); if (!ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -cur.group.position.y), b)) b.copy(a).add(cur.group.position); b.sub(cur.group.position); }
      dragLine.geometry.setFromPoints([a, b]);
      dragLine.material.opacity = drag.over ? 1 : 0.45;
      return;
    }
    if (ev.buttons) return bridge.hideTip();
    const p = pick(ev)?.userData;
    const html = p && bridge.tipHtml(p.kind, p.id);
    el.style.cursor = p ? 'pointer' : '';
    if (html) bridge.showTip(ev, html); else bridge.hideTip();
  });
  el.addEventListener('pointerleave', () => bridge.hideTip());
  el.addEventListener('pointerdown', (ev) => {
    down = { x: ev.clientX, y: ev.clientY };
    userMoved = true;
    const p = pick(ev)?.userData;
    // pressing on an agent starts a possible drag-to-dispatch instead of turning the sky
    if (p && p.kind === 'unit' && ev.button === 0) { drag = { unit: p.id, active: false, over: null }; controls.enabled = false; try { el.setPointerCapture(ev.pointerId); } catch { /* not capturable: the drag still works inside the chart */ } }
  });
  el.addEventListener('pointerup', (ev) => {
    const wasDrag = drag; drag = null; controls.enabled = !tween; dragLine.visible = false; el.style.cursor = '';
    if (wasDrag?.active) {
      if (wasDrag.over) bridge.act({ cmd: 'dispatch', label: `Send ${wasDrag.unit}`, args: { opp: wasDrag.over, to: wasDrag.unit } });
      down = null; return;
    }
    if (!down || Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 5) return;
    down = null;
    const p = pick(ev)?.userData;
    if (!p) return;
    bridge.hideTip();
    if (p.kind === 'project') return goSystem(p.id);
    if (p.kind === 'star') return bridge.open(cur && p.id === cur.id ? 'star' : 'project', p.id);
    if (p.kind === 'category') { goPlanet(cur.id, p.id); return bridge.open('category', p.id); }
    if (p.kind === 'pcat') { const [pid, cid] = p.id.split('/'); goPlanet(pid, cid); return bridge.open('project', pid); }
    if (p.kind === 'center') return level === 'sky' ? bridge.open('center', 'human') : goSky();
    bridge.open(p.kind, p.id);
  });
  el.addEventListener('pointercancel', () => { drag = null; dragLine.visible = false; controls.enabled = !tween; });
  el.addEventListener('dblclick', (ev) => {
    const p = pick(ev)?.userData;
    if (p && (p.kind === 'item' || p.kind === 'gate' || p.kind === 'unit')) focusOn(p.kind, p.id);
  });
  el.addEventListener('wheel', () => { userMoved = true; }, { passive: true });
  // keys, while the sky is up and nobody is typing: n next thing that needs you, h home system, 0 whole sky
  document.addEventListener('keydown', (e) => {
    if (!running || e.metaKey || e.ctrlKey || e.altKey || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')) return;
    if (e.key === 'n') needBtn.click(); else if (e.key === '0') { userMoved = true; goSky(); } else if (e.key === 'h' && cur) { userMoved = true; goSystem(cur.id); }
  });

  // ── loop ──
  let running = false, slow = 0, frames = 0;
  function resize() {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(w, h, false);
    el.style.width = w + 'px'; el.style.height = h + 'px';
    if (composer) { composer.setPixelRatio(pixelRatio); composer.setSize(w, h); }
    labels.setSize(w, h);
    camera.aspect = w / h; camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(host);
  const va = new THREE.Vector3(), vb = new THREE.Vector3();
  function frame(ms) {
    const dt = Math.min(0.1, lastMs ? (ms - lastMs) / 1000 : 0.016); lastMs = ms;
    if (!reduced) T += dt;
    // camera
    if (tween) {
      const k = ease(clamp((performance.now() - tween.t0) / tween.dur, 0, 1));
      const tgt = tween.view.get();
      controls.target.lerpVectors(tween.fromTgt, tgt, k);
      camera.position.lerpVectors(tween.fromPos, tgt.add(tween.view.offset), k);
      camera.lookAt(controls.target);
      if (k >= 1) { tween = null; limits(); controls.enabled = !drag; if (follow) lastFollow.copy(follow()); }
    } else {
      if (follow) { const p = follow(); camera.position.add(va.copy(p).sub(lastFollow)); controls.target.copy(p); lastFollow.copy(p); }
      controls.update();
      const dist = camera.position.distanceTo(controls.target);
      if (level === 'close' && dist > 78 && focus) goSystem(focus, 900);
      else if (level === 'system' && dist > 430) goSky();
    }
    backdrop.position.copy(camera.position);
    fill.position.copy(camera.position); fill.target.position.copy(controls.target);
    nebula.material.uniforms.t.value = T;
    youRays.material.rotation = T * 0.04;
    you.visible = camera.position.length() > 300;

    // systems: beacons from afar, full detail up close
    let nearest = null, nearestD = Infinity;
    for (const sys of systems.values()) {
      sys.group.position.lerp(sys.target, 0.08);
      const d = camera.position.distanceTo(sys.group.position);
      const near = d < 235 || (focus === sys.id && level !== 'sky' && !tween);
      sys.detail.visible = near;
      const fade = clamp((d - 200) / 220, 0, 1);
      sys.far.visible = fade > 0.02; sys.hit.visible = sys.lbl.visible = !near;
      if (sys.far.visible) {
        sys.beacon.material.opacity = (sys.state === 'dormant' ? 0.5 : 0.95) * fade; sys.core.material.opacity = fade;
        sys.alert.material.opacity = sys.needs ? fade * (reduced ? 0.8 : 0.5 + 0.4 * Math.sin(T * 3 + sys.target.x)) : 0;
        for (const dot of sys.mini.children) { const a = dot.userData.a + T * 0.25; dot.position.set(Math.cos(a) * dot.userData.r, Math.sin(a) * dot.userData.r * 0.28, Math.sin(a) * dot.userData.r); dot.material.opacity = 0.95 * fade; }
      }
      if (!near) continue;
      if (d < nearestD) { nearestD = d; nearest = sys; }
      sys.starMat.uniforms.t.value = T + sys.target.x;
      sys.starMat.uniforms.flare.value = sys.state === 'strained' && !reduced ? 0.5 + 0.5 * Math.sin(T * 2.2) : 0;
      sys.corona.scale.setScalar(13 * (1 + (reduced ? 0 : 0.04 * Math.sin(T * 1.7))));
      for (const p of sys.planets.values()) {
        const a = p.a0 + T * 0.012;
        p.g.position.set(p.orbitR * Math.cos(a), 0, -p.orbitR * Math.sin(a));
        p.mesh.rotation.y = T * p.spin;
        p.atmo.material.uniforms.power.value = p.burning && !reduced ? 1.3 + 0.7 * Math.sin(T * 3) : p.burning ? 1.6 : 1;
        const close = camera.position.distanceTo(va.copy(p.g.position).add(sys.group.position)) < 52;
        for (const m of p.moons.values()) {
          if (!m.landed) {
            m.r += (m.tr - m.r) * 0.06;
            const want = m.ta + T * m.speed;
            m.a += Math.atan2(Math.sin(want - m.a), Math.cos(want - m.a)) * 0.1;
            m.g.position.set(m.r * Math.cos(m.a), 0, m.r * Math.sin(m.a));
          }
          let s = m.size * (2.2 + m.glowBase * 2.2);
          if (m.pulse && !reduced) s *= 1 + 0.2 * Math.sin(T * 2.4 + m.seed);
          if (m.flare > 0) { s *= 1 + m.flare * 3; m.flare = Math.max(0, m.flare - (reduced ? 1 : 0.012)); }
          m.glow.scale.setScalar(s);
          m.ring.material.opacity = m.stale ? (reduced ? 0.9 : 0.45 + 0.45 * Math.sin(T * 4)) : 0;
          if (m.lbl) m.lbl.visible = close;
        }
        for (const x of p.rings.children) {
          if (x.userData.near) x.visible = close;
          else if (x.userData.pulse) x.material.opacity = reduced ? 0.95 : 0.7 + 0.25 * Math.sin(T * 2.6);
        }
      }
    }
    if (nearest) sun.position.copy(nearest.group.position);
    ventureLayer.visible = !nearest || level === 'sky';

    // the current project: crew, gates, lines, comets
    if (cur && cur.detail.visible) {
      cur.group.updateMatrixWorld(true);
      for (const o of units.values()) {
        const mp = o.onMoon && o.opp ? itemPos(o.opp) : null;
        const a = o.seed + T * o.speed;
        if (mp) { const r = 1 + o.slot * 0.34; vb.set(mp.x + r * Math.cos(a), mp.y + 0.3 * Math.sin(a * 1.7), mp.z + r * Math.sin(a)); }
        else { const b = o.seed + o.slot * 0.9 + T * 0.14; const r = CREW_R + (o.slot % 2) * 0.9; vb.set(r * Math.cos(b), 0.5 * Math.sin(b * 2 + o.seed), r * Math.sin(b)); }
        if (drag?.active && drag.unit === o.id) { /* stays put while its line is drawn */ }
        else if (o.fresh) { o.g.position.copy(vb); o.fresh = false; } else o.g.position.lerp(vb, 0.18);
        o.body.rotation.y = T * 1.2; o.wings.rotation.y = T * 1.2;
        if (o.stale && !reduced) o.body.material.opacity = 0.5 + 0.5 * Math.sin(T * 5);
        o.lbl.visible = camera.position.distanceTo(va.copy(o.g.position).add(cur.group.position)) < 70;
      }
      guideRays.material.rotation = T * 0.08;
      for (const o of waits.values()) {
        const a = o.seed + T * o.speed;
        o.g.position.set(o.r * Math.cos(a), 0, o.r * Math.sin(a)).applyAxisAngle(va.set(1, 0, 0), o.tiltA * 0.5).add(guide.position);
        o.tail.material.rotation = 0;
      }
      const dp = depLines.geometry.attributes.position;
      depPairs.forEach(([a, b], k) => { const p = local(a.g), q = local(b.g); dp.setXYZ(k * 2, p.x, p.y, p.z); dp.setXYZ(k * 2 + 1, q.x, q.y, q.z); });
      depLines.geometry.setDrawRange(0, depPairs.length * 2); dp.needsUpdate = true;
      const wp = webLines.geometry.attributes.position;
      let w = 0;
      for (const pair of webPairs) {
        const a = sourcePos(pair.from), b = targetPos(pair.to, pair.kind, pair.opp);
        if (!a || !b || a.distanceTo(b) < 0.5) continue;
        const curve = arc(a, b, 0.2);
        let prev = curve.getPoint(0);
        for (let k = 1; k <= WEB_SEG; k++) { const p = curve.getPoint(k / WEB_SEG); wp.setXYZ(w++, prev.x, prev.y, prev.z); wp.setXYZ(w++, p.x, p.y, p.z); prev = p; }
      }
      webLines.geometry.setDrawRange(0, w); wp.needsUpdate = true;
      stepComets(ms);
    }

    const t0 = performance.now();
    if (composer) composer.render(); else renderer.render(scene, camera);
    labels.render(scene, camera);
    // keep it smooth: if frames run long, give up bloom first, then sharpness
    frames++;
    if (performance.now() - t0 > 40) slow++;
    if (frames === 120) {
      if (slow > 60) { if (composer) { composer.dispose?.(); composer = null; } else if (pixelRatio > 1) { pixelRatio = 1; resize(); } }
      frames = 0; slow = 0;
    }
  }
  const loop = (on) => { lastMs = 0; renderer.setAnimationLoop(on ? frame : null); };
  document.addEventListener('visibilitychange', () => loop(running && !document.hidden));

  return {
    update(snap, o) { update(snap, o); },
    // comets only fly while someone is looking, so they never pile up behind a hidden tab
    comets(list, stagger) { if (running && !document.hidden && cur?.detail.visible) list.slice(-24).forEach((c, i) => comet(c, i * stagger)); },
    focus(kind, id) { userMoved = true; return focusOn(kind, id); },
    start() { running = true; resize(); loop(!document.hidden); },
    stop() { running = false; loop(false); bridge.hideTip(); },
  };
}

if (bridge) {
  try {
    const view = create(document.getElementById('sky'));
    bridge.attach(view);
  } catch (e) {
    bridge.fail(e && e.message ? e.message : 'unknown error');
  }
}
