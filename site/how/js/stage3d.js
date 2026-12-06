// The mark as a lit object standing on the page's own ground, taken apart along its depth. Everything it shows
// comes from a pose (see beats.js); every colour, light, material and face comes from the theme.
//
// The canvas covers the whole window and is transparent: the page's ground is the scene's ground, and the
// only thing drawn on it besides the object is its soft shadow. The camera is aimed and distanced every frame
// so that everything visible fits inside the object's frame (a rectangle main.js gives), so no part, phantom
// or label is ever cut off by the edge of the frame or the screen.
//
//   const stage = createStage({ canvas, labels, leaders });   // throws if WebGL cannot start
//   stage.setLayout({ hero, side, clip })                     // rectangles in CSS pixels
//   stage.setPose(pose, { fit, labels, link, beat })          // renders on demand
import {
  BoxGeometry, BufferGeometry, CanvasTexture, Color, DirectionalLight, EdgesGeometry, ExtrudeGeometry,
  Float32BufferAttribute, Fog, Group, LineBasicMaterial, LineSegments, MathUtils, Mesh, MeshBasicMaterial,
  MeshPhysicalMaterial, MeshStandardMaterial, NeutralToneMapping, Path, VSMShadowMap, PerspectiveCamera,
  PlaneGeometry, PMREMGenerator, RepeatWrapping, Scene, Shape, ShapeGeometry, ShadowMaterial, SRGBColorSpace,
  Vector3, WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/addons/RoomEnvironment.js';
import { onThemeChange } from './theme.js';
import { PARTS, WORDS, RECORDS, LABELS, PHONE_LABELS } from './beats.js';

const DEPTH = 1.6;
const BEVEL = 0.1;
const CORAL = '#FF4B32';

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const smooth = (t) => { const m = clamp01(t); return m * m * (3 - 2 * m); };
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const outQuint = (t) => 1 - Math.pow(1 - clamp01(t), 5);
const lerp = (a, b, t) => a + (b - a) * t;

// ---------------------------------------------------------------- geometry
function baseOf([x, y, w, h]) {
  // grid cell -> mark-local units: centred on the mark, y up
  return new Vector3(x + w / 2 - 8, 8 - (y + h / 2), 0);
}
function slab(rect, { hole = null, depth = DEPTH, bevel = BEVEL } = {}) {
  const [, , w, h] = rect;
  const x0 = -w / 2 + bevel, x1 = w / 2 - bevel, y0 = -h / 2 + bevel, y1 = h / 2 - bevel;
  const s = new Shape();
  s.moveTo(x0, y0); s.lineTo(x1, y0); s.lineTo(x1, y1); s.lineTo(x0, y1); s.lineTo(x0, y0);
  if (hole) {
    const cx = rect[0] + rect[2] / 2, cy = rect[1] + rect[3] / 2;
    const hx0 = hole[0] - cx - bevel, hx1 = hole[0] + hole[2] - cx + bevel;
    const hy1 = -(hole[1] - cy) + bevel, hy0 = -(hole[1] + hole[3] - cy) - bevel;
    const p = new Path();
    p.moveTo(hx0, hy0); p.lineTo(hx0, hy1); p.lineTo(hx1, hy1); p.lineTo(hx1, hy0); p.lineTo(hx0, hy0);
    s.holes.push(p);
  }
  const g = new ExtrudeGeometry(s, {
    depth: depth - bevel * 2, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 1,
  });
  g.translate(0, 0, -(depth - bevel * 2) / 2);
  g.computeBoundingBox();
  return g;
}
// The exact mark as one flat shape (mark-local units), for the closing image.
function markShape() {
  const shapes = [];
  const rect = (x, y, w, h, hole) => {
    const s = new Shape();
    const X = (v) => v - 8, Y = (v) => 8 - v;
    s.moveTo(X(x), Y(y + h)); s.lineTo(X(x + w), Y(y + h)); s.lineTo(X(x + w), Y(y)); s.lineTo(X(x), Y(y)); s.lineTo(X(x), Y(y + h));
    if (hole) {
      const [hx, hy, hw, hh] = hole;
      const p = new Path();
      p.moveTo(X(hx), Y(hy + hh)); p.lineTo(X(hx), Y(hy)); p.lineTo(X(hx + hw), Y(hy)); p.lineTo(X(hx + hw), Y(hy + hh)); p.lineTo(X(hx), Y(hy + hh));
      s.holes.push(p);
    }
    shapes.push(s);
  };
  for (const p of PARTS) if (p.id !== 'gap') rect(...p.rect, p.hole);
  return new ShapeGeometry(shapes);
}
// A box whose base sits at z = 0 and grows along +z (a building on a part's face).
function block(w, d) {
  const g = new BoxGeometry(w, d, 1);
  g.translate(0, 0, 0.5);
  g.computeBoundingBox();
  return g;
}

// ---------------------------------------------------------------- text textures (detached canvases)
function canvasTexture(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

const LOG_LINES = [
  'CALLS 03:41 LEAVE Oxbow pool · 03:12 STAY Saltmarsh pool ·',
  'BOOKS 04:00 fees +$1.84 · network -$0.03 · model -$0.41 ·',
  'GOVERNANCE 02:00 leash signed · 3 venues · $500 · stop 6% ·',
];

export function createStage({ canvas, labels, leaders }) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  if (!renderer.getContext()) throw new Error('no webgl');
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = VSMShadowMap;
  renderer.toneMapping = NeutralToneMapping;

  const scene = new Scene();
  scene.background = null;
  scene.fog = new Fog(new Color(), 60, 160);
  const pmrem = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  scene.environment = pmrem.fromScene(room, 0.04).texture;
  room.dispose?.();

  const camera = new PerspectiveCamera(30, 1, 0.5, 600);

  // ---- the pivot: the mark stands on the table, or lies on it (the town)
  const pivot = new Group();
  scene.add(pivot);

  // ---- materials
  const lacquer = () => new MeshPhysicalMaterial({ clearcoat: 0.45, clearcoatRoughness: 0.28 });
  const partMats = {};
  const phantoms = {};
  const phantomList = [];
  const phantomMat = () => { const m = new LineBasicMaterial({ transparent: true, opacity: 0 }); phantomList.push(m); return m; };
  const meshes = {};
  const base = {};

  for (const part of PARTS) {
    base[part.id] = baseOf(part.rect);
    let mesh;
    if (part.id === 'gap') {
      // The gap: a thin pane of glass that marks the window the watch looks through.
      const mat = new MeshPhysicalMaterial({ transparent: true, opacity: 0.12, roughness: 0.12, metalness: 0, depthWrite: false });
      partMats.gap = mat;
      const geo = new BoxGeometry(11.6, 3.6, 0.06);
      geo.computeBoundingBox();
      mesh = new Mesh(geo, mat);
      const edges = new LineSegments(new EdgesGeometry(geo), new LineBasicMaterial({ transparent: true }));
      mesh.add(edges);
      meshes.gapEdges = edges;
    } else {
      const mat = lacquer();
      partMats[part.id] = mat;
      mesh = new Mesh(slab(part.rect, { hole: part.hole }), mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const ph = new LineSegments(new EdgesGeometry(mesh.geometry, 30), phantomMat());
      mesh.add(ph);
      phantoms[part.id] = ph;
    }
    mesh.position.copy(base[part.id]);
    meshes[part.id] = mesh;
    pivot.add(mesh);
  }

  // The heir's ghost outline, and the plug that fills it when it takes the seat.
  const ghostLine = new LineBasicMaterial({ transparent: true, opacity: 0 });
  meshes.heir.add(new LineSegments(new EdgesGeometry(meshes.heir.geometry, 30), ghostLine));
  const plug = new Mesh(slab([10, 5, 2, 2], { bevel: 0.06, depth: DEPTH * 0.96 }), partMats.heir);
  plug.castShadow = true;
  meshes.heir.add(plug);

  // The next heir: a second hollow square that takes the empty place after a handover.
  const nextMat = lacquer();
  partMats.next = nextMat;
  const next = new Mesh(meshes.heir.geometry, nextMat);
  next.castShadow = true; next.receiveShadow = true;
  const nextLine = new LineBasicMaterial({ transparent: true, opacity: 0 });
  next.add(new LineSegments(new EdgesGeometry(next.geometry, 30), nextLine));
  base.next = base.heir.clone();
  meshes.next = next;
  pivot.add(next);

  // ---- the closing image: the exact mark, flat and unlit, on the parts' front plane
  const flatMat = new MeshBasicMaterial({ color: CORAL, transparent: true, opacity: 0, toneMapped: false, fog: false, depthWrite: false, depthTest: false });
  const flatMark = new Mesh(markShape(), flatMat);
  flatMark.position.z = DEPTH / 2 + 0.02;
  flatMark.renderOrder = 50;
  // at the close only the flat mark is drawn (layer 1); the solids stay in the scene for the camera's fit
  flatMark.layers.enable(1);
  flatMark.userData.fit = false;
  pivot.add(flatMark);

  // ---- plates: a box with a text face. Word plates, records, the venue and the question slip use them.
  const plates = [];
  function plate(w, h, d, texW, texH) {
    const g = new Group();
    const bodyMat = new MeshStandardMaterial({ roughness: 0.5, metalness: 0.05, transparent: true });
    const geo = new BoxGeometry(w, h, d);
    geo.computeBoundingBox();
    const body = new Mesh(geo, bodyMat);
    body.castShadow = true;
    body.receiveShadow = true;
    const tex = canvasTexture(texW, texH);
    const faceMat = new MeshBasicMaterial({ map: tex, transparent: true, toneMapped: false, depthWrite: false });
    const face = new Mesh(new PlaneGeometry(w * 0.94, h * 0.86), faceMat);
    face.position.z = d / 2 + 0.006;
    face.userData.fit = false;
    g.add(body, face);
    const p = { group: g, body, bodyMat, face, faceMat, tex, w, h, d };
    plates.push(p);
    return p;
  }
  function setPlate(p, o) {
    p.group.visible = o > 0.01;
    setOpacity(p.bodyMat, o);
    p.faceMat.opacity = o;
  }

  // The four word plates, stacked beside the agent: the height of the agent's square in all.
  const wordPlates = WORDS.map((word) => {
    const p = plate(5.2, 0.8, 0.36, 1024, 160);
    p.word = word;
    pivot.add(p.group);
    return p;
  });

  // Records that pass the watch.
  const recordPlates = RECORDS.map((r) => {
    const p = plate(4.2, 1.7, 0.22, 840, 340);
    p.rec = r;
    p.group.userData.fit = false; // their lane is fitted instead, so the camera stays still while they move
    pivot.add(p.group);
    return p;
  });
  // The sightline from the agent to the record it reads.
  const sightGeo = new BufferGeometry();
  sightGeo.setAttribute('position', new Float32BufferAttribute(new Float32Array(6), 3));
  const sightMat = new LineBasicMaterial({ transparent: true, opacity: 0 });
  const sight = new LineSegments(sightGeo, sightMat);
  sight.frustumCulled = false;
  sight.userData.fit = false;
  pivot.add(sight);

  // The venue of the leave story, with the agent's money on it as four small blocks.
  const venuePlate = plate(5.4, 1.5, 0.3, 1080, 300);
  pivot.add(venuePlate.group);
  const moneyMat = new MeshPhysicalMaterial({ roughness: 0.3, metalness: 0.7, clearcoat: 0.5, transparent: true });
  const money = [0, 1, 2, 3].map(() => {
    const geo = new BoxGeometry(0.9, 0.34, 0.9);
    geo.computeBoundingBox();
    const m = new Mesh(geo, moneyMat);
    m.castShadow = true;
    pivot.add(m);
    return m;
  });

  // The question slip and the arbitrator's square frame around it.
  const slip = plate(2.2, 2.8, 0.08, 256, 320);
  pivot.add(slip.group);
  const arbMat = new MeshStandardMaterial({ roughness: 0.35, metalness: 0.3, transparent: true });
  const arb = new Group();
  for (const [w, h, x, y] of [[3.6, 0.16, 0, 1.72], [3.6, 0.16, 0, -1.72], [0.16, 3.6, 1.72, 0], [0.16, 3.6, -1.72, 0]]) {
    const geo = new BoxGeometry(w, h, 0.16);
    geo.computeBoundingBox();
    const bar = new Mesh(geo, arbMat);
    bar.position.set(x, y, 0);
    bar.castShadow = true;
    arb.add(bar);
  }
  pivot.add(arb);

  // Bars: the market's YES and NO; the live version's and the heir's scores.
  const barGeo = new BoxGeometry(0.9, 1, 0.9);
  barGeo.translate(0, 0.5, 0);
  barGeo.computeBoundingBox();
  const mk = () => new MeshStandardMaterial({ roughness: 0.45, metalness: 0.05, transparent: true });
  const yesMat = mk(), noMat = mk(), liveMat = mk(), heirBarMat = mk();
  const barYes = new Mesh(barGeo, yesMat), barNo = new Mesh(barGeo, noMat);
  const barLive = new Mesh(barGeo, liveMat), barHeir = new Mesh(barGeo, heirBarMat);
  for (const b of [barYes, barNo, barLive, barHeir]) { b.castShadow = true; pivot.add(b); }

  // Engraved log lines along the slats, one topic each.
  const slatText = LOG_LINES.map((line, i) => {
    const tex = canvasTexture(4096, 256);
    tex.wrapS = RepeatWrapping;
    const mat = new MeshStandardMaterial({ map: tex, transparent: true, roughness: 0.5, depthWrite: false });
    const plane = new Mesh(new PlaneGeometry(15.4, 1.5), mat);
    plane.position.z = DEPTH / 2 + 0.015;
    plane.userData.fit = false;
    meshes[`slat${i}`].add(plane);
    return { tex, mat, line };
  });

  // The leash's dimension line: between the posts, with end ticks and extension lines.
  const dimGeo = new BufferGeometry();
  dimGeo.setAttribute('position', new Float32BufferAttribute(new Float32Array(10 * 3), 3));
  const dimMat = new LineBasicMaterial({ transparent: true });
  const dimLine = new LineSegments(dimGeo, dimMat);
  dimLine.frustumCulled = false;
  dimLine.userData.fit = false;
  pivot.add(dimLine);
  const dimMid = new Vector3();

  // ---- the town: each part, laid on its plan, rises as a block of buildings. Same lacquer, same light.
  // Footprints are in cells on the part's face; heights in cells. The slats are the log's three streets,
  // the posts the leash's gate posts, the filled square the agent's watch house, the hollow one the heir's.
  const townMat = lacquer();
  const buildings = [];
  function build(partId, list) {
    for (const [x, y, w, d, h] of list) {
      const b = new Mesh(block(w, d), townMat);
      b.position.set(x, y, DEPTH / 2 - 0.02);
      b.castShadow = true;
      b.receiveShadow = true;
      b.userData.h = h;
      meshes[partId].add(b);
      buildings.push(b);
    }
  }
  const street = (hs) => hs.map((h, i) => [-6 + i * 4, 0, 3.2, 2.2, h]);
  build('slat0', street([1.6, 1.1, 2.0, 1.3]));
  build('slat1', street([1.2, 1.9, 0.9, 1.5]));
  build('slat2', street([1.8, 0.9, 1.4, 1.1]));
  build('postL', [[0, 0, 1.2, 3.2, 2.8]]);
  build('postR', [[0, 0, 1.2, 3.2, 2.8]]);
  build('heir', [[0, 0, 3.0, 3.0, 4.0]]);
  build('next', [[0, 1.45, 3.1, 0.6, 2.2], [0, -1.45, 3.1, 0.6, 2.2], [1.45, 0, 0.6, 2.3, 2.2], [-1.45, 0, 0.6, 2.3, 2.2]]);

  // ---- the court house: the neutral third party, outside the town. It is no part of the mark, so it stands on
  // its own lot behind the calls street, in the neutral tones (not the mark's coral): a lot like a part's, a tower
  // like the town's blocks, and on top the arbitrator's square frame from the "unsure" scene, upright, a window on
  // the town. A sightline runs from the frame to the watch house, like the agent's own in the watch.
  const COURT_AT = new Vector3(0, 11.6, 0);   // mark-local: the lot's centre, 1.4 cells behind the mark's top edge
  const TOWER_H = 5.6;                         // in cells; the watch house is 4
  const courtLotMat = lacquer();
  const courtLot = new Mesh(slab([0, 0, 4.4, 4.4]), courtLotMat);
  courtLot.position.copy(COURT_AT);
  courtLot.castShadow = true;
  courtLot.receiveShadow = true;
  pivot.add(courtLot);
  const courtMat = lacquer();
  const courtTower = new Mesh(block(2.6, 2.6), courtMat);
  courtTower.position.set(0, 0.2, DEPTH / 2 - 0.02);
  courtTower.castShadow = true;
  courtTower.receiveShadow = true;
  courtLot.add(courtTower);
  const courtFrameMat = new MeshStandardMaterial({ roughness: 0.35, metalness: 0.3, transparent: true });
  const courtFrame = new Group();
  // the frame stands in the lot's x-z plane (upright once the mark lies on its plan), facing the town
  for (const [w, d, x, z] of [[3.2, 0.2, 0, 1.5], [3.2, 0.2, 0, -1.5], [0.2, 3.2, 1.5, 0], [0.2, 3.2, -1.5, 0]]) {
    const geo = new BoxGeometry(w, 0.2, d);
    geo.computeBoundingBox();
    const bar = new Mesh(geo, courtFrameMat);
    bar.position.set(x, 0, z);
    bar.castShadow = true;
    courtFrame.add(bar);
  }
  courtFrame.position.set(0, 0.2, 0);
  courtLot.add(courtFrame);
  const courtSightGeo = new BufferGeometry();
  courtSightGeo.setAttribute('position', new Float32BufferAttribute(new Float32Array(6), 3));
  const courtSightMat = new LineBasicMaterial({ transparent: true, opacity: 0 });
  const courtSight = new LineSegments(courtSightGeo, courtSightMat);
  courtSight.frustumCulled = false;
  courtSight.userData.fit = false;
  pivot.add(courtSight);
  // the ruling: a plate like the question slip (ink, with the ground's colour for its word), carried from the
  // court's frame to a roof of the governance street
  const rulingPlate = plate(3.2, 1.15, 0.22, 640, 230);
  rulingPlate.group.userData.fit = false; // it flies across the town; the camera stays still for it
  pivot.add(rulingPlate.group);
  const rulingFrom = new Vector3(), rulingTo = new Vector3();

  // ---- the ground: plain, it only receives the object's soft shadow
  const groundMat = new ShadowMaterial({ opacity: 0.3 });
  let groundBase = 0.3;
  const ground = new Mesh(new PlaneGeometry(400, 400), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  ground.userData.fit = false;
  scene.add(ground);

  // ---- lights: key from the upper right (the shadow falls toward the copy), fill, rim
  const key = new DirectionalLight();
  key.position.set(20, 34, 24);
  key.target.position.set(0, 6, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30, near: 1, far: 120 });
  key.shadow.radius = 14;
  key.shadow.blurSamples = 20;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.03;
  const fill = new DirectionalLight();
  fill.position.set(-24, 12, 20);
  const rim = new DirectionalLight();
  rim.position.set(-10, 20, -30);
  rim.target.position.set(0, 8, 0);
  scene.add(key, key.target, fill, rim, rim.target);

  // ---------------------------------------------------------------- theme
  let theme = null;
  const C = { plate: new Color(), plateInk: new Color(), coral: new Color(CORAL), alarm: new Color(), ink: new Color(), dark: new Color('#17191C'), lot: new Color() };
  const font = (weight, px, stack) => `${weight} ${px}px ${stack || 'monospace'}`;
  function textFace(p, lines, { align = 'center', colour = '#ffffff' } = {}) {
    const c = p.tex.image, g = c.getContext('2d');
    g.clearRect(0, 0, c.width, c.height);
    g.fillStyle = colour;
    g.textAlign = align;
    g.textBaseline = 'middle';
    const n = lines.length;
    lines.forEach((l, i) => {
      g.font = font(l.weight || 700, l.px, l.stack);
      // shrink to fit
      let px = l.px;
      while (g.measureText(l.text).width > c.width * 0.9 && px > 10) { px -= 2; g.font = font(l.weight || 700, px, l.stack); }
      const y = n === 1 ? c.height / 2 : c.height * (0.3 + (0.42 * i) / Math.max(1, n - 1));
      g.fillText(l.text, align === 'center' ? c.width / 2 : c.width * 0.06, y);
    });
    p.tex.needsUpdate = true;
  }
  function drawTextures() {
    if (!theme) return;
    const data = theme.fontData, title = theme.fontTitle, text = theme.fontText;
    for (const p of wordPlates) textFace(p, [{ text: p.word, px: 92, stack: data, weight: 700 }]);
    for (const p of recordPlates) {
      textFace(p, [
        { text: p.rec.venue, px: 84, stack: text, weight: 500 },
        { text: p.rec.what, px: 104, stack: data, weight: 700 },
      ]);
    }
    textFace(venuePlate, [{ text: 'Oxbow pool', px: 112, stack: text, weight: 700 }]);
    textFace(rulingPlate, [{ text: 'RULING', px: 120, stack: data, weight: 700 }]);
    {
      const c = slip.tex.image, g = c.getContext('2d');
      g.clearRect(0, 0, c.width, c.height);
      g.fillStyle = '#ffffff';
      g.font = font(700, 220, title);
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('?', 128, 172);
      slip.tex.needsUpdate = true;
    }
    slatText.forEach((s) => {
      const c = s.tex.image, g = c.getContext('2d');
      g.clearRect(0, 0, c.width, c.height);
      g.fillStyle = '#ffffff';
      g.font = font(700, 100, data);
      const size = Math.min(150, 100 * (c.width / g.measureText(s.line + ' ').width));
      g.font = font(700, size.toFixed(2), data);
      g.textBaseline = 'middle';
      g.fillText(s.line + ' ', 0, 136);
      s.tex.needsUpdate = true;
    });
  }

  function applyTheme(t) {
    theme = t;
    scene.fog.color.set(t.bg);
    key.color.set(t.sceneKey); key.intensity = t.sceneKeyIntensity;
    fill.color.set(t.sceneFill); fill.intensity = t.sceneFillIntensity;
    rim.color.set(t.sceneRim); rim.intensity = t.sceneRimIntensity;
    scene.environmentIntensity = t.sceneEnvIntensity;
    renderer.toneMappingExposure = t.sceneExposure;
    for (const id of ['slat0', 'slat1', 'slat2', 'postL', 'postR', 'agent', 'heir', 'next']) {
      const m = partMats[id];
      m.color.set(CORAL); m.metalness = t.matMetalness; m.roughness = t.matRoughness;
    }
    townMat.color.set(CORAL); townMat.metalness = t.matMetalness; townMat.roughness = t.matRoughness;
    // The agent is lit a little from inside: it is the one on watch.
    partMats.agent.emissive.set(CORAL);
    partMats.agent.emissiveIntensity = t.dark ? 0.1 : 0.03;
    partMats.gap.color.set(t.glow);
    meshes.gapEdges.material.color.set(t.ink2);
    ghostLine.color.set(t.glow);
    for (const m of phantomList) m.color.set(t.ink2);
    nextLine.color.set(t.glow);
    // Plates: a quiet tone between the ground and the ink, the words on them in ink.
    C.plate.set(t.bg).lerp(new Color(t.ink), t.dark ? 0.2 : 0.12);
    C.plateInk.set(t.ink);
    C.alarm.set(t.alarm);
    C.ink.set(t.ink);
    sightMat.color.set(t.ink2);
    const engrave = new Color(CORAL).lerp(new Color('#000000'), t.dark ? 0.6 : 0.55);
    for (const s of slatText) s.mat.color.copy(engrave);
    moneyMat.color.set(t.ink);
    // the lots under the town's buildings: the mark's coral sunk toward the ground, so the blocks stand out
    C.lot.set(CORAL).lerp(new Color(t.bg), t.dark ? 0.72 : 0.55);
    arbMat.color.set(t.accentText); arbMat.emissive.set(t.accentText); arbMat.emissiveIntensity = 0.25;
    slip.bodyMat.color.set(t.ink); slip.faceMat.color.set(t.bg);
    // the court house in the neutral tones: a lot between the ground and the ink, a tower of the quieter ink, the
    // frame and the ruling in ink (the arbitrator's frame in the "unsure" scene is the same shape)
    courtLotMat.color.set(t.bg).lerp(new Color(t.ink), t.dark ? 0.24 : 0.14);
    courtMat.color.set(t.ink2);
    for (const m of [courtLotMat, courtMat]) { m.metalness = t.matMetalness; m.roughness = t.matRoughness; }
    courtFrameMat.color.set(t.ink); courtFrameMat.emissive.set(t.ink); courtFrameMat.emissiveIntensity = 0.25;
    courtSightMat.color.set(t.ink2);
    rulingPlate.bodyMat.color.set(t.ink); rulingPlate.faceMat.color.set(t.bg);
    yesMat.color.set(t.warn); noMat.color.set(t.ink2);
    liveMat.color.set(CORAL); heirBarMat.color.set(t.glow);
    heirBarMat.emissive.set(t.glow); heirBarMat.emissiveIntensity = 0.15;
    dimMat.color.set(t.ink);
    groundBase = t.dark ? 0.42 : 0.16;
    groundMat.color.set(t.dark ? '#000000' : new Color(t.ink).lerp(new Color('#000000'), 0.5));
    drawTextures();
    invalidate();
  }

  // ---------------------------------------------------------------- pose
  let pose = null;
  let fitPose = null;
  let now = 0;          // ms, for the loops
  let tick = 0;         // scroll-driven offset for the engraved log lines
  let breathe = true;
  const setOpacity = (mat, o) => {
    mat.opacity = o;
    const tr = o < 0.999;
    if (mat.transparent !== tr) { mat.transparent = tr; mat.needsUpdate = true; }
  };
  const tmp = new Vector3();
  const tmp2 = new Vector3();

  // The watch's lane: where records travel, in mark-local units, at a share u (0..1) of their way across.
  function lanePoint(u, out) {
    const g = meshes.gap.position;
    return out.set(g.x + lerp(-4.6, 4.6, u), g.y, g.z - 0.25);
  }
  // On a loop, records come in from the left, stop to be read, and go on. Returns u per record.
  // Only the three look-alikes loop while STAY is lit; the real warning comes later, by scroll, and is held.
  const LOOPED = 3;
  const LOOP_STEP = 2.6, LOOP_LIFE = 4.2, LOOP_TOTAL = LOOP_STEP * LOOPED;
  // spaced (setPose's `spaced`, the page's phone layouts): the next record comes in only once the one before is
  // well on its way out, so two never stand over each other (at LOOP_STEP the next came in fast just as the one
  // before began to leave slowly, and their words ran together)
  const LOOP_STEP_SPACED = 3.4;
  let spaced = false;
  const loopState = RECORDS.map(() => ({ u: 0, reading: 0 }));
  function loopAt(ms) {
    const stepS = spaced ? LOOP_STEP_SPACED : LOOP_STEP;
    const total = stepS * LOOPED;
    const t = (ms / 1000) % total;
    RECORDS.forEach((_, k) => {
      let a = t - k * stepS;
      if (a < 0) a += total;
      const s = loopState[k];
      if (k >= LOOPED || a > LOOP_LIFE) { s.u = 0; s.reading = 0; return; }
      // in: 1.3 s, read: 1.3 s, out: 1.6 s
      if (a < 1.3) { s.u = 0.5 * outQuint(a / 1.3); s.reading = smooth((a - 0.9) / 0.4); }
      else if (a < 2.6) { s.u = 0.5; s.reading = 1; }
      else { s.u = 0.5 + 0.5 * ease((a - 2.6) / 1.6); s.reading = 1 - smooth((a - 2.6) / 0.5); }
    });
  }

  function applyPose(p) {
    // the pivot: standing on the table (lifted for the taken-apart poses) or lying on it
    const plan = clamp01(p.plan);
    pivot.rotation.x = -plan * Math.PI / 2;
    pivot.position.set(0, lerp(8 + p.lift, DEPTH / 2 + 0.01, plan), 0);

    for (const id of ['slat0', 'slat1', 'slat2', 'postL', 'postR', 'gap', 'agent', 'heir', 'next']) {
      const m = meshes[id];
      m.position.set(base[id].x + p[`${id}.x`], base[id].y + p[`${id}.y`], base[id].z + p[`${id}.z`]);
      const o = clamp01(p[`${id}.o`]);
      const ph = clamp01(p[`${id}.ph`] ?? 0);
      m.visible = o > 0.01 || ph > 0.01;
      if (id !== 'gap') m.castShadow = o > 0.5;
      if (phantoms[id]) phantoms[id].material.opacity = ph * 0.5;
      if (partMats[id] && !['gap', 'agent', 'heir', 'next'].includes(id)) {
        setOpacity(partMats[id], o);
        partMats[id].depthWrite = o > 0.5;
      }
    }
    meshes.agent.rotation.set(p['agent.rx'], p['agent.ry'], 0);
    const go = clamp01(p['gap.o']);
    partMats.gap.opacity = 0.12 * go;
    meshes.gapEdges.material.opacity = 0.8 * go;
    setOpacity(partMats.agent, clamp01(p['agent.o']));
    partMats.agent.depthWrite = p['agent.o'] > 0.5;
    const nO = clamp01(p['next.o']);
    setOpacity(nextMat, nO < 0.5 ? nO * 0.4 : (nO - 0.5) * 2 * 0.8 + 0.2);
    nextLine.opacity = 1 - nO;
    const ghost = clamp01(p['heir.ghost']);
    const heirO = clamp01(p['heir.o']);
    setOpacity(partMats.heir, (1 - ghost * 0.86) * heirO);
    partMats.heir.depthWrite = ghost < 0.5 && heirO > 0.5;
    ghostLine.opacity = ghost * 0.9;
    meshes.heir.castShadow = ghost < 0.5;
    const fillS = clamp01(p['heir.fill']);
    plug.visible = fillS > 0.01 && heirO > 0.01;
    plug.scale.setScalar(0.6 + 0.4 * fillS);

    // the closing image
    const fl = clamp01(p.flat);
    flatMark.visible = fl > 0.01;
    flatMat.opacity = fl;
    // the closing image is the mark alone: the shadow goes with the solid parts
    groundMat.opacity = groundBase * (1 - fl);

    // the town
    // the buildings rise only once the mark lies on its plan
    const town = clamp01(p.town) * smooth((plan - 0.55) / 0.45);
    for (const id of ['slat0', 'slat1', 'slat2', 'postL', 'postR', 'heir', 'next']) partMats[id].color.copy(C.coral).lerp(C.lot, town);
    for (const b of buildings) {
      b.visible = town > 0.005 && b.parent.visible;
      b.scale.z = Math.max(0.001, b.userData.h * town);
    }

    // the court house: its lot fades in, its tower rises as the town's blocks did, then the frame comes on top
    const rise = clamp01(p.court) * smooth((plan - 0.55) / 0.45);
    const lotO = clamp01(rise * 2);
    courtLot.visible = lotO > 0.01;
    for (const m of [courtLotMat, courtMat]) { setOpacity(m, lotO); m.depthWrite = lotO > 0.5; }
    courtLot.castShadow = courtTower.castShadow = lotO > 0.5;
    courtTower.visible = rise > 0.005;
    courtTower.scale.z = Math.max(0.001, TOWER_H * rise);
    const fo = smooth((rise - 0.6) / 0.4);
    courtFrame.visible = fo > 0.01;
    setOpacity(courtFrameMat, fo);
    courtFrame.position.z = DEPTH / 2 - 0.02 + TOWER_H * rise + 0.15 + 1.6;
    // its sightline, from the frame's sill down to the watch house's roof
    const cso = clamp01(p.courtSight) * fo;
    courtSight.visible = cso > 0.01;
    courtSightMat.opacity = 0.75 * cso;
    if (courtSight.visible) {
      const Hp = meshes.heir.position;
      const arr = courtSightGeo.attributes.position.array;
      arr[0] = COURT_AT.x; arr[1] = COURT_AT.y + 0.2; arr[2] = courtFrame.position.z - 1.5;
      arr[3] = Hp.x; arr[4] = Hp.y; arr[5] = Hp.z + DEPTH / 2 + 4.0 * town + 0.3;
      courtSightGeo.attributes.position.needsUpdate = true;
    }
    // the ruling: from the frame, over the town, onto the second roof of the governance street (the bottom slat)
    const ro = clamp01(p.ruling);
    const rk = ease(ro);
    const S2 = meshes.slat2.position;
    rulingFrom.set(COURT_AT.x, COURT_AT.y + 0.2, courtFrame.position.z);
    rulingTo.set(S2.x - 2, S2.y, S2.z + DEPTH / 2 - 0.02 + 0.9 * town + 0.6);
    rulingPlate.group.position.lerpVectors(rulingFrom, rulingTo, rk);
    rulingPlate.group.position.z += Math.sin(rk * Math.PI) * 2.4;
    rulingPlate.group.rotation.set(plan * Math.PI / 2, 0, 0);
    setPlate(rulingPlate, smooth(ro * 3) * fo);

    // the four word plates, stacked beside the agent; the chosen one comes forward in coral
    const wv = clamp01(p.words);
    const A = meshes.agent.position;
    wordPlates.forEach((wp, i) => {
      const f = clamp01(p[`w${i}`]);
      const e = ease(f);
      wp.group.position.set(A.x + 2 + 1 + 2.6 + 0.3 * e, A.y + 1.6 - i * (0.8 + 0.8 / 3), A.z + 1.1 * e - 0.1 * (1 - e));
      setPlate(wp, wv * (0.85 + 0.15 * e));
      wp.bodyMat.color.copy(C.plate).lerp(C.coral, e);
      wp.bodyMat.emissive.copy(C.coral);
      wp.bodyMat.emissiveIntensity = 0.12 * e;
      wp.faceMat.color.copy(C.plateInk).lerp(new Color('#17191C'), e);
    });

    // records in the watch: by pose, or on a loop
    const rv = clamp01(p.rec);
    const loop = clamp01(p.loop);
    // under reduced motion the loop stands still, on the moment the first record is being read
    if (loop > 0) loopAt(breathe ? now : 1900);
    let readX = null, readAmt = 0;
    recordPlates.forEach((rp, k) => {
      const u = lerp(p[`r${k}`], loopState[k].u, loop);
      const edge = smooth(u / 0.16) * (1 - smooth((u - 0.84) / 0.16));
      lanePoint(u, rp.group.position);
      setPlate(rp, rv * edge);
      const held = clamp01(p.hold) * (k >= 3 ? 1 : 0);
      rp.bodyMat.color.copy(C.plate).lerp(C.alarm, held * 0.9);
      rp.faceMat.color.copy(C.plateInk).lerp(C.dark, held);
      const reading = loop > 0.5 ? loopState[k].reading : 1 - Math.min(1, Math.abs(u - 0.5) / 0.2);
      if (rv * edge * reading > readAmt) { readAmt = rv * edge * reading; readX = rp.group.position.clone(); }
    });
    // the agent's sightline to what it reads, and a small turn toward it
    const so = clamp01(p.sight) * readAmt;
    sight.visible = so > 0.01;
    sightMat.opacity = 0.75 * so;
    if (readX) {
      meshes.agent.updateMatrixWorld();
      const from = tmp.set(A.x, A.y + 2, A.z + DEPTH / 2);
      const arr = sightGeo.attributes.position.array;
      arr[0] = from.x; arr[1] = from.y; arr[2] = from.z;
      arr[3] = readX.x; arr[4] = readX.y - 0.85; arr[5] = readX.z;
      sightGeo.attributes.position.needsUpdate = true;
      meshes.agent.rotation.y += clamp01(p.sight) * MathUtils.clamp((readX.x - A.x) / 40, -0.12, 0.12) * readAmt;
    }

    // the venue of the leave story, behind the window; its money; the agent's own account beside it
    const vo = clamp01(p.venue);
    const G = meshes.gap.position;
    const drop = ease(clamp01(p.drop));
    venuePlate.group.position.set(G.x + 2.2, G.y - 0.6 - drop * 2.2, G.z - 3.2);
    venuePlate.group.rotation.set(0, 0, -0.32 * drop);
    setPlate(venuePlate, vo * (1 - 0.45 * drop));
    venuePlate.bodyMat.color.copy(C.plate);
    venuePlate.faceMat.color.copy(C.plateInk);
    const mo = clamp01(p.money);
    const top = tmp2.set(G.x + 2.2 - 1.5, G.y + 0.32, G.z - 3.2);
    const home = new Vector3(A.x - 3.4, A.y - 1.83, A.z + 0.2);
    money.forEach((c, i) => {
      c.visible = mo > 0.01;
      const k = ease(clamp01(p.moneyOut - i));
      const from = top.clone().add(new Vector3(i * 1.0, 0, 0));
      const to = home.clone().add(new Vector3(0, i * 0.36, 0));
      c.position.lerpVectors(from, to, k);
      c.position.y += Math.sin(k * Math.PI) * 2.2;
      c.userData.fit = mo > 0.01;
    });
    setOpacity(moneyMat, mo);

    // the question slip rises above the agent; the arbitrator's frame closes round it
    const sl = clamp01(p.slip);
    const up = ease(clamp01(p.slipUp));
    slip.group.position.set(A.x, A.y + 4.4 + up * 0.5 - (1 - sl) * 1.2, A.z + 0.4);
    slip.group.rotation.set(0, 0, -0.05 * (1 - up));
    setPlate(slip, sl);
    const ao = clamp01(p.arb);
    arb.visible = ao > 0.01;
    arb.position.copy(slip.group.position);
    arb.scale.setScalar(1.2 - 0.2 * ao);
    setOpacity(arbMat, ao);

    // the market's bars, above the word plates; the score bars under the two squares
    const mbo = clamp01(p.mbars);
    const barBase = new Vector3(A.x + 4.4, A.y + 2.4, A.z);
    barYes.position.copy(barBase); barNo.position.copy(barBase).add(new Vector3(1.3, 0, 0));
    barYes.scale.set(1, Math.max(0.001, p.yes * 5 * mbo), 1);
    barNo.scale.set(1, Math.max(0.001, p.no * 5 * mbo), 1);
    barYes.visible = barNo.visible = mbo > 0.01;
    setOpacity(yesMat, mbo); setOpacity(noMat, mbo);
    const sb = clamp01(p.sbars);
    barLive.position.copy(meshes.agent.position).add(new Vector3(0, -7, 0));
    barHeir.position.copy(meshes.heir.position).add(new Vector3(0, -7, 0));
    barLive.scale.set(2.2, Math.max(0.001, p.live * 4.4 * sb), 1);
    barHeir.scale.set(2.2, Math.max(0.001, p.heirS * 4.4 * sb), 1);
    barLive.visible = barHeir.visible = sb > 0.01;
    setOpacity(liveMat, sb); setOpacity(heirBarMat, sb);

    // engraved log
    const st = clamp01(p.slatText);
    slatText.forEach((s, i) => {
      s.mat.opacity = st * clamp01(p[`slat${i}.o`]);
      s.tex.offset.x = tick * (i % 2 ? -1 : 1) * 0.6 + i * 0.13;
    });

    // the leash's dimension line
    const dm = clamp01(p.dim);
    dimLine.visible = dm > 0.01;
    dimMat.opacity = dm;
    const L = meshes.postL.position, R = meshes.postR.position;
    const lx = L.x + 1, rx = R.x - 1, y = L.y - 3.1, z = L.z + DEPTH / 2;
    const arr = dimGeo.attributes.position.array;
    const seg = [
      [lx, y, z, rx, y, z],
      [lx, y - 0.4, z, lx, y + 0.4, z],
      [rx, y - 0.4, z, rx, y + 0.4, z],
      [lx, L.y - 2.1, z, lx, y - 0.5, z],
      [rx, R.y - 2.1, z, rx, y - 0.5, z],
    ];
    seg.flat().forEach((v, i) => { arr[i] = v; });
    dimGeo.attributes.position.needsUpdate = true;
    dimMid.set((lx + rx) / 2, y, z);

    // the records' lane is fitted as a whole while records are shown
    laneShown = rv > 0.01;
    scene.updateMatrixWorld(true);
  }
  let laneShown = false;

  // ---------------------------------------------------------------- fitting the camera to the frame
  let width = 1, height = 1;
  let layout = { hero: { x: 0, y: 0, w: 1, h: 1 }, side: { x: 0, y: 0, w: 1, h: 1 }, clip: null, pad: 16 };
  const frame = { x: 0, y: 0, w: 1, h: 1 };
  const pts = [];
  const corner = new Vector3();
  function isShown(o) {
    for (let n = o; n; n = n.parent) if (!n.visible) return false;
    return true;
  }
  function collect() {
    pts.length = 0;
    const push = (v) => pts.push(v.clone());
    pivot.traverse((o) => {
      if (!o.geometry || o.userData.fit === false) return;
      let skip = false;
      for (let n = o; n && n !== pivot; n = n.parent) if (n.userData.fit === false) { skip = true; break; }
      if (skip || !isShown(o)) return;
      const op = o.material && o.material.opacity !== undefined ? (o.material.transparent ? o.material.opacity : 1) : 1;
      if (op < 0.03) return;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      const b = o.geometry.boundingBox;
      for (let i = 0; i < 8; i++) {
        corner.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z);
        push(corner.applyMatrix4(o.matrixWorld));
      }
    });
    if (laneShown) {
      // the whole lane, with a record's size
      for (const u of [0, 1]) {
        lanePoint(u, corner);
        for (const [dx, dy, dz] of [[-2.1, -0.85, -0.11], [2.1, 0.85, 0.11], [-2.1, 0.85, 0.11], [2.1, -0.85, -0.11]]) {
          push(tmp.set(corner.x + dx, corner.y + dy, corner.z + dz).applyMatrix4(pivot.matrixWorld));
        }
      }
    }
    // the bars' tops are where they will grow to, so the camera does not breathe with them
    return pts;
  }

  const fwd = new Vector3(), right = new Vector3(), upv = new Vector3();
  const target = new Vector3();
  let fitState = { az: 0, el: 0, fov: 30, dist: 40, target: new Vector3() };
  function fit(p) {
    const az = MathUtils.degToRad(p['cam.az']), el = MathUtils.degToRad(p['cam.el']);
    const fov = p['cam.fov'];
    // camera basis: from the target toward the camera is `back`
    const back = new Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).normalize();
    fwd.copy(back).negate();
    right.crossVectors(fwd, new Vector3(0, 1, 0)).normalize();
    if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
    upv.crossVectors(right, fwd).normalize();
    const F = (height / 2) / Math.tan(MathUtils.degToRad(fov) / 2);
    const halfW = Math.max(20, frame.w / 2 - layout.pad), halfH = Math.max(20, frame.h / 2 - layout.pad);
    const P = collect();
    if (!P.length) return fitState;
    target.set(0, 0, 0);
    for (const v of P) target.add(v);
    target.divideScalar(P.length);
    let D = 40;
    for (let iter = 0; iter < 4; iter++) {
      D = 1;
      for (const v of P) {
        const d = tmp.subVectors(v, target);
        const x = d.dot(right), y = d.dot(upv), z = d.dot(back);
        D = Math.max(D, z + (F * Math.abs(x)) / halfW, z + (F * Math.abs(y)) / halfH);
      }
      // centre the projected extents on the frame
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const v of P) {
        const d = tmp.subVectors(v, target);
        const x = d.dot(right), y = d.dot(upv), z = d.dot(back);
        const sx = (F * x) / (D - z), sy = (F * y) / (D - z);
        minX = Math.min(minX, sx); maxX = Math.max(maxX, sx); minY = Math.min(minY, sy); maxY = Math.max(maxY, sy);
      }
      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
      target.addScaledVector(right, (cx * D) / F).addScaledVector(upv, (cy * D) / F);
    }
    D = 1;
    for (const v of P) {
      const d = tmp.subVectors(v, target);
      const x = d.dot(right), y = d.dot(upv), z = d.dot(back);
      D = Math.max(D, z + (F * Math.abs(x)) / halfW, z + (F * Math.abs(y)) / halfH);
    }
    fitState = { az: p['cam.az'], el: p['cam.el'], fov, dist: D * p['cam.zoom'], target: target.clone() };
    return fitState;
  }

  function placeCamera(p, drift) {
    const s = clamp01(p.side);
    frame.x = lerp(layout.hero.x, layout.side.x, s);
    frame.y = lerp(layout.hero.y, layout.side.y, s);
    frame.w = lerp(layout.hero.w, layout.side.w, s);
    frame.h = lerp(layout.hero.h, layout.side.h, s);
    if (camera.fov !== p['cam.fov']) camera.fov = p['cam.fov'];
    // fit on the steady pose (no arrival offsets, no loops), then place the camera
    applyPose(fitPose || p);
    const f = fit(fitPose || p);
    if (fitPose && fitPose !== p) applyPose(p);
    const az = MathUtils.degToRad(f.az + drift.az), el = MathUtils.degToRad(f.el + drift.el);
    const back = tmp2.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).normalize();
    camera.position.copy(f.target).addScaledVector(back, f.dist);
    camera.up.set(0, 1, 0);
    camera.lookAt(f.target);
    camera.aspect = width / height;
    // the target appears at the centre of the frame, not of the canvas
    const cx = frame.x + frame.w / 2, cy = frame.y + frame.h / 2;
    camera.setViewOffset(width, height, width / 2 - cx, height / 2 - cy, width, height);
    camera.near = Math.max(0.5, f.dist * 0.2);
    camera.far = f.dist * 4 + 100;
    camera.updateProjectionMatrix();
    scene.fog.near = f.dist * 1.1;
    scene.fog.far = f.dist * 3.2;
  }

  function resize() {
    width = canvas.clientWidth || 1;
    height = canvas.clientHeight || 1;
    renderer.setSize(width, height, false);
    invalidate();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);

  // ---------------------------------------------------------------- labels with leader lines
  const NS = 'http://www.w3.org/2000/svg';
  const labelEls = new Map();
  function labelEl(def) {
    let e = labelEls.get(def.id);
    if (!e) {
      const div = document.createElement('div');
      div.className = def.phone ? 'lbl lbl--phone' : 'lbl';
      div.textContent = def.text;
      labels.appendChild(div);
      const gEl = document.createElementNS(NS, 'g');
      if (def.phone) gEl.setAttribute('class', 'is-phone');
      const line = document.createElementNS(NS, 'line');
      const dot = document.createElementNS(NS, 'circle');
      dot.setAttribute('r', '3.5');
      gEl.append(line, dot);
      gEl.style.opacity = '0';
      leaders.appendChild(gEl);
      e = { div, g: gEl, line, dot, def, w: 0, h: 0 };
      labelEls.set(def.id, e);
    }
    return e;
  }
  for (const list of Object.values(LABELS)) for (const def of list) labelEl(def);
  for (const list of Object.values(PHONE_LABELS || {})) for (const def of list) labelEl(def);
  // the link from the copy: a leader with a small square at the copy's end
  const link = document.createElementNS(NS, 'g');
  link.setAttribute('class', 'link');
  const linkPath = document.createElementNS(NS, 'polyline');
  const linkSq = document.createElementNS(NS, 'rect');
  linkSq.setAttribute('width', '7'); linkSq.setAttribute('height', '7');
  const linkDot = document.createElementNS(NS, 'circle');
  linkDot.setAttribute('r', '3.5');
  link.append(linkPath, linkSq, linkDot);
  leaders.appendChild(link);

  let shown = [];
  let linkReq = null;
  const ANCHORS = () => ({
    rec0: recordPlates[0].group, rec1: recordPlates[1].group, rec2: recordPlates[2].group, rec3: recordPlates[3].group, rec4: recordPlates[4].group,
    word0: wordPlates[0].group, word1: wordPlates[1].group, word2: wordPlates[2].group, word3: wordPlates[3].group, words: wordPlates[1].group,
    slip: slip.group, arb, venue: venuePlate.group, money0: money[0], barYes, barNo, barLive, barHeir,
    court: courtLot, courtFrame, rulingPlate: rulingPlate.group,
  });
  let anchorMap = null;
  function anchorPoint(name, at) {
    anchorMap = anchorMap || ANCHORS();
    if (name === 'dim') return tmp.copy(dimMid).applyMatrix4(pivot.matrixWorld);
    if (name === 'lane') return lanePoint(0.5, tmp).add(new Vector3(...at)).applyMatrix4(pivot.matrixWorld);
    if (name === 'moneyHome') {
      const A = meshes.agent.position;
      return tmp.set(A.x - 3.4 + at[0], A.y - 1.83 + 0.36 * 3 + at[1], A.z + 0.2 + at[2]).applyMatrix4(pivot.matrixWorld);
    }
    const obj = anchorMap[name] || meshes[name];
    if (name.startsWith('bar')) return tmp.set(0, 1, 0).applyMatrix4(obj.matrixWorld);
    return obj.localToWorld(tmp.set(at[0], at[1], at[2]));
  }
  function project(v) {
    v.project(camera);
    return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height, z: v.z };
  }
  const labelRects = [];
  // A phone tag: beside its anchor on its own side, inside the frame (or layout.tagBox), clear of the tags placed
  // before it and of layout.avoid (the page's own controls over the picture). Wide labels never come here.
  const GAP = 10;
  let tagDots = [];   // the anchors of this frame's phone tags: no tag covers one, its own or another's
  function placePhoneTag(e, pt, w, h) {
    const box = layout.tagBox || { x: frame.x, y: frame.y, w: frame.w, h: frame.h };
    const x0 = box.x + 2, x1 = box.x + box.w - 2, y0 = box.y + 2, y1 = box.y + box.h - 2;
    const side = e.def.side || 'above';
    let bx = side === 'left' ? pt.x - GAP - w : side === 'right' ? pt.x + GAP : pt.x - w / 2;
    let by = side === 'above' ? pt.y - GAP - h : side === 'below' ? pt.y + GAP : pt.y - h / 2;
    const clampX = (x) => Math.min(Math.max(x, x0), x1 - w);
    const clampY = (y) => Math.min(Math.max(y, y0), y1 - h);
    bx = clampX(bx); by = clampY(by);
    const others = labelRects.filter((r) => r.phone).concat((layout.avoid || []), tagDots);
    const hit = (x, y) => others.find((r) => x < r.x + r.w + 4 && x + w > r.x - 4 && y < r.y + r.h + 4 && y + h > r.y - 4);
    // taken: the nearest free place, on rows a tag's height apart and on the columns beside the anchor; a place
    // back toward what it names (below a tag that wants to be above it, and so on) counts as further, so it
    // covers it last. Where nothing is free (a crowded small frame) it keeps the place it wanted.
    if (hit(bx, by)) {
      const want = { x: bx, y: by };
      const toward = (c) => (side === 'above' && c.y > want.y) || (side === 'below' && c.y < want.y) || (side === 'left' && c.x > want.x) || (side === 'right' && c.x < want.x);
      const xs = [...new Set([bx, pt.x - w / 2, pt.x + GAP, pt.x - GAP - w, x0, x1 - w].map((x) => Math.round(clampX(x))))];
      let best = null;
      for (let y = y0; y <= y1 - h + 0.5; y += Math.max(8, Math.round(h / 3))) {
        for (const x of xs) {
          if (hit(x, y)) continue;
          const c = Math.hypot(x - want.x, y - want.y) + (toward({ x, y }) ? 60 : 0);
          if (!best || c < best.c) best = { x, y, c };
        }
      }
      if (best) { bx = best.x; by = best.y; }
    }
    const lineX = Math.min(Math.max(pt.x, bx), bx + w);
    const lineY = Math.min(Math.max(pt.y, by), by + h);
    e.line.setAttribute('x1', pt.x.toFixed(1)); e.line.setAttribute('y1', pt.y.toFixed(1));
    e.line.setAttribute('x2', lineX.toFixed(1)); e.line.setAttribute('y2', lineY.toFixed(1));
    e.dot.setAttribute('cx', pt.x.toFixed(1)); e.dot.setAttribute('cy', pt.y.toFixed(1));
    e.div.style.transform = `translate(${Math.round(bx)}px, ${Math.round(by)}px)`;
    labelRects.push({ id: e.def.id, x: bx, y: by, w, h, ax: pt.x, ay: pt.y, phone: true });
  }
  function placeLabels() {
    const on = new Set(shown);
    labelRects.length = 0;
    tagDots = [];
    for (const id of shown) {
      const e = labelEls.get(id);
      if (!e || !e.def.phone) continue;
      const p = project(anchorPoint(e.def.at[0], e.def.at[1]));
      tagDots.push({ x: p.x - 5, y: p.y - 5, w: 10, h: 10 });
    }
    for (const [id, e] of labelEls) {
      const visible = on.has(id);
      e.div.classList.toggle('is-on', visible);
      e.g.style.opacity = visible ? '1' : '0';
      if (!visible) continue;
      const pt = project(anchorPoint(e.def.at[0], e.def.at[1]));
      const w = e.div.offsetWidth || 200, h = e.div.offsetHeight || 28;
      if (e.def.phone) { placePhoneTag(e, pt, w, h); continue; }
      let lx = pt.x + e.def.dx, ly = pt.y + e.def.dy;
      // the label's box, kept inside the frame (and so on the object's side of the page)
      let bx = e.def.center ? lx - w / 2 : e.def.dx < 0 ? lx - w : lx;
      let by = e.def.center ? (e.def.dy < 0 ? ly - h : ly) : ly - h / 2;
      const fx0 = frame.x + 4, fx1 = frame.x + frame.w - 4, fy0 = frame.y + 4, fy1 = frame.y + frame.h - 4;
      bx = Math.min(Math.max(bx, fx0), fx1 - w);
      by = Math.min(Math.max(by, fy0), fy1 - h);
      // the leader meets the nearest point of the label's box
      const lineX = Math.min(Math.max(pt.x, bx), bx + w);
      const lineY = Math.min(Math.max(pt.y, by), by + h);
      e.line.setAttribute('x1', pt.x.toFixed(1)); e.line.setAttribute('y1', pt.y.toFixed(1));
      e.line.setAttribute('x2', lineX.toFixed(1)); e.line.setAttribute('y2', lineY.toFixed(1));
      e.dot.setAttribute('cx', pt.x.toFixed(1)); e.dot.setAttribute('cy', pt.y.toFixed(1));
      e.div.style.transform = `translate(${Math.round(bx)}px, ${Math.round(by)}px)`;
      labelRects.push({ id, x: bx, y: by, w, h, ax: pt.x, ay: pt.y });
    }
    // the link from the copy's active paragraph to the part in focus
    if (linkReq && linkReq.anchor) {
      const pt = project(anchorPoint(linkReq.anchor[0], linkReq.anchor[1]));
      const a = linkReq.from;
      const elbow = linkReq.vertical ? `${a.x},${a.y} ${a.x},${a.y - 14}` : `${a.x},${a.y} ${a.x + 18},${a.y}`;
      linkPath.setAttribute('points', `${elbow} ${pt.x.toFixed(1)},${pt.y.toFixed(1)}`);
      linkSq.setAttribute('x', (a.x - 3.5).toFixed(1)); linkSq.setAttribute('y', (a.y - 3.5).toFixed(1));
      linkDot.setAttribute('cx', pt.x.toFixed(1)); linkDot.setAttribute('cy', pt.y.toFixed(1));
      link.style.opacity = String(linkReq.opacity ?? 1);
    } else {
      link.style.opacity = '0';
    }
  }

  // ---------------------------------------------------------------- render on demand, loops at about 30 fps
  let raf = 0;
  let hidden = document.visibilityState === 'hidden';
  let lastFrame = 0;
  function animating() {
    // the closing mark is held dead still and head-on, so nothing needs drawing again
    if (!pose || !breathe) return false;
    return clamp01(pose.flat) < 0.999;
  }
  function invalidate() { if (!raf && !hidden && pose) raf = requestAnimationFrame(frameFn); }
  let dirty = true;
  function frameFn(t) {
    raf = 0;
    const loopOn = animating();
    if (!dirty && loopOn && t - lastFrame < 32) { raf = requestAnimationFrame(frameFn); return; }
    lastFrame = t;
    dirty = false;
    now = t;
    const calm = breathe ? 1 - clamp01(pose.flat) : 0;
    const drift = { az: Math.sin(t / 2600) * 1.4 * calm, el: Math.sin(t / 3700) * 0.6 * calm };
    placeCamera(pose, drift);
    if (layout.clip) {
      const c = layout.clip;
      renderer.setScissorTest(true);
      renderer.setScissor(c.x, height - c.y - c.h, c.w, c.h);
      renderer.setViewport(0, 0, width, height);
    } else {
      renderer.setScissorTest(false);
    }
    renderer.clear();
    camera.layers.set(pose && clamp01(pose.flat) > 0.999 ? 1 : 0);
    renderer.render(scene, camera);
    placeLabels();
    if (loopOn) raf = requestAnimationFrame(frameFn);
  }
  function onVisibility() {
    hidden = document.visibilityState === 'hidden';
    if (hidden && raf) { cancelAnimationFrame(raf); raf = 0; }
    if (!hidden) invalidate();
  }
  document.addEventListener('visibilitychange', onVisibility);

  // ---------------------------------------------------------------- checks (used by the page's own tests)
  function screenBounds() {
    // every shown mesh's projected box, in CSS pixels
    const out = [];
    pivot.traverse((o) => {
      if (!o.geometry || !isShown(o)) return;
      const op = o.material && o.material.transparent ? o.material.opacity : 1;
      if (op < 0.03) return;
      if (o === ground) return;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      const b = o.geometry.boundingBox;
      if (!Number.isFinite(b.min.x)) return;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < 8; i++) {
        corner.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).applyMatrix4(o.matrixWorld);
        const s = project(corner);
        x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); y0 = Math.min(y0, s.y); y1 = Math.max(y1, s.y);
      }
      out.push({ name: o.name || o.type, x0, x1, y0, y1 });
    });
    return out;
  }
  function markRect(dz = 0) {
    // the projected corners of the 16 by 16 square (the closing mark's own frame), or of the same square moved dz
    // forward: where the face of a part that has come forward by dz sits
    const c = [[-8, 8], [8, 8], [8, -8], [-8, -8]].map(([x, y]) => project(tmp.set(x, y, DEPTH / 2 + 0.02 + dz).applyMatrix4(pivot.matrixWorld)));
    return c;
  }

  // Subscribed last, once everything the listener touches exists (it is called at once with the current theme).
  const offTheme = onThemeChange(applyTheme);
  // Canvas text needs the fonts: draw again once they are in (onThemeChange also calls with fontsLoaded).
  document.fonts?.ready.then(() => { drawTextures(); invalidate(); });

  return {
    setLayout(l) {
      layout = { ...layout, ...l };
      invalidate();
    },
    setPose(next, opts = {}) {
      pose = next;
      fitPose = opts.fit || null;
      shown = opts.labels || [];
      // labels that are no longer wanted go at once, without waiting for the next frame
      for (const [id, e] of labelEls) if (!shown.includes(id)) { e.div.classList.remove('is-on'); e.g.style.opacity = '0'; }
      linkReq = opts.link || null;
      tick = opts.tick || 0;
      breathe = Boolean(opts.breathe);
      spaced = Boolean(opts.spaced);
      dirty = true;
      invalidate();
    },
    redraw() { dirty = true; invalidate(); },
    debug() { return { frame: { ...frame }, bounds: screenBounds(), labels: labelRects.map((r) => ({ ...r })), mark: markRect(), width, height }; },
    // the front face's corners as they would project dz in front of the mark (for a page that brings a part forward)
    markAt(dz = 0) { return markRect(dz); },
    destroy() {
      offTheme();
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      cancelAnimationFrame(raf);
      pmrem.dispose();
      renderer.dispose();
    },
  };
}
