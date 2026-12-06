// The story as data. Each beat is a pose of the mark: where every part sits (as an offset from its place in
// the whole mark, in grid cells), what the working around it shows, how the camera looks at it, and which
// plain labels point at what. The page moves between poses as the reader scrolls. The camera's distance and
// aim are not set here: stage3d.js fits whatever is visible into the object's frame, so nothing is cut off.

// The mark's eight parts on its 16 by 16 grid (x, y, width, height; y runs down as in the SVG).
export const PARTS = [
  { id: 'slat0', rect: [0, 0, 16, 3] },
  { id: 'slat1', rect: [0, 9, 16, 3] },
  { id: 'slat2', rect: [0, 13, 16, 3] },
  { id: 'postL', rect: [0, 4, 2, 4] },
  { id: 'postR', rect: [14, 4, 2, 4] },
  { id: 'gap', rect: [2, 4, 12, 4] },
  { id: 'agent', rect: [3, 4, 4, 4] },
  { id: 'heir', rect: [9, 4, 4, 4], hole: [10, 5, 2, 2] },
];
export const MARK_PATH = 'M0 0h16v3H0zM0 4h2v4H0zM14 4h2v4h-2zM3 4h4v4H3zM9 4h4v4H9zM10 5v2h2V5zM0 9h16v3H0zM0 13h16v3H0z';

// The four words. The chosen one is a plate that comes forward from a stack of four beside the agent.
export const WORDS = ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'];

// Public records that pass the watch (sample data: invented venues). `kind` sets nothing but the label.
export const RECORDS = [
  { id: 'r0', venue: 'Saltmarsh pool', what: 'price −6%' },
  { id: 'r1', venue: 'Larkspur token', what: 'forum talk' },
  { id: 'r2', venue: 'Teasel token', what: 'key used' },
  { id: 'r3', venue: 'Larkspur token', what: 'admin key mints' },
  { id: 'r4', venue: 'Oxbow pool', what: 'value −23%' },
];

// Every number a pose can set, with its value when the mark is whole and standing on the table.
const PART_IDS = ['slat0', 'slat1', 'slat2', 'postL', 'postR', 'gap', 'agent', 'heir', 'next'];
export const ASSEMBLED = (() => {
  const p = {};
  for (const id of PART_IDS) { p[`${id}.x`] = 0; p[`${id}.y`] = 0; p[`${id}.z`] = 0; p[`${id}.o`] = 1; p[`${id}.ph`] = 0; }
  p['gap.o'] = 0; // the gap is empty in the whole mark
  p['next.o'] = 0; // the next heir appears only after a handover
  Object.assign(p, {
    'agent.rx': 0, 'agent.ry': 0,
    'heir.ghost': 0, 'heir.fill': 0,
    lift: 0, plan: 0, flat: 0, town: 0, townLevel: 0,
    words: 0, w0: 0, w1: 0, w2: 0, w3: 0,
    rec: 0, loop: 0, r0: 0, r1: 0, r2: 0, r3: 0, r4: 0, hold: 0, sight: 0,
    venue: 0, drop: 0, money: 0, moneyOut: 0,
    slip: 0, slipUp: 0, arb: 0,
    mbars: 0, yes: 0.38, no: 0.62,
    sbars: 0, live: 0.5, heirS: 0.8,
    dim: 0, slatText: 0,
    // the town's court house (outside the mark: it is no part of the agent), its sightline to the watch house,
    // and its ruling, carried from the court to the governance street
    court: 0, courtSight: 0, ruling: 0,
    side: 1, 'cam.az': 18, 'cam.el': 8, 'cam.fov': 30, 'cam.zoom': 1,
  });
  return p;
})();

// The mark taken apart: spread a little in its own plane and stepped along its depth, the log at the back,
// then the leash, the watch, the agent and, nearest, the heir.
const EXPLODED = {
  ...ASSEMBLED,
  lift: 3.6,
  'slat0.y': 3.4, 'slat0.z': -7,
  'slat1.y': -1.4, 'slat1.z': -5,
  'slat2.y': -3.4, 'slat2.z': -3,
  'postL.x': -3.4, 'postL.y': 0.9, 'postL.z': -1, 'postR.x': 3.4, 'postR.y': 0.9, 'postR.z': -1,
  'gap.y': 0.9, 'gap.z': 1, 'gap.o': 1,
  'agent.x': -1.8, 'agent.y': 0.9, 'agent.z': 3.5,
  'heir.x': 1.8, 'heir.y': 0.9, 'heir.z': 6,
  'cam.az': 30, 'cam.el': 13,
};

// A part in focus stays solid; the rest of the mark steps back as one, drawn as an outline, as on a
// teardown sheet. `back` is how far the rest steps back.
const SOLID = ['slat0', 'slat1', 'slat2', 'postL', 'postR', 'agent', 'heir'];
function focus(ids, back = -6) {
  const o = { lift: 1.2 };
  for (const id of SOLID) {
    if (ids.includes(id)) continue;
    o[`${id}.o`] = 0; o[`${id}.ph`] = 1; o[`${id}.z`] = back;
  }
  o['gap.o'] = ids.includes('gap') ? 1 : 0;
  return o;
}
const pose = (...parts) => Object.assign({}, ASSEMBLED, ...parts);

// The watch: the window (two posts and the gap between them) stands where it is; the agent comes forward
// under it with its four word plates; records pass the window, left to right.
const WATCH = {
  ...focus(['postL', 'postR', 'gap', 'agent']),
  'heir.ph': 0, 'slat0.ph': 0, 'slat1.ph': 0, 'slat2.ph': 0,
  'agent.x': -0.9, 'agent.y': -5.6, 'agent.z': 3.6, 'agent.rx': -0.12,
  words: 1, rec: 1, sight: 1,
  'cam.az': 12, 'cam.el': 7,
};
const lane = { r0: 0, r1: 0, r2: 0, r3: 0, r4: 0 };
// The leave story: the window and the agent as in the watch, the venue behind the window.
const LEAVE = {
  ...WATCH, rec: 0, sight: 0, venue: 1, money: 1, w2: 1, 'agent.rx': 0,
};
const UNSURE_SET = {
  ...focus(['agent']),
  'agent.x': -1.5, 'agent.y': -2.2, 'agent.z': 4, words: 1, slip: 1,
  'cam.az': 14, 'cam.el': 7,
};
const SIDE_BY_SIDE = {
  ...focus(['agent', 'heir']),
  'agent.z': 4, 'agent.x': -0.6, 'heir.z': 4, 'heir.x': 0.6,
  words: 0,
  'cam.az': 14, 'cam.el': 8,
};
const POSTS = (x) => ({
  ...focus(['postL', 'postR']),
  'postL.z': 4, 'postR.z': 4, 'postL.x': x, 'postR.x': -x, dim: 1,
  'cam.az': 12, 'cam.el': 10,
});
// The town: the whole mark lies down on its plan and each part rises as a block of buildings.
const TOWN = {
  ...ASSEMBLED, plan: 1, town: 1,
  'cam.az': 20, 'cam.el': 50,
};

export const POSES = {
  hero: pose({ side: 0, 'cam.az': 14, 'cam.el': 6, 'cam.fov': 7 }),
  apart: pose(EXPLODED),

  'w-read': pose(WATCH, { loop: 1, w0: 1 }),
  'w-price': pose(WATCH, lane, { r0: 0.5, w0: 1 }),
  'w-noise': pose(WATCH, lane, { r0: 1, r1: 0.25, r2: 0.75, w0: 1 }),
  'w-hold': pose(WATCH, lane, { r0: 1, r1: 1, r2: 1, r3: 0.25, r4: 0.75, hold: 1 }),
  'w-word': pose(WATCH, lane, { r0: 1, r1: 1, r2: 1, r3: 0.25, r4: 0.75, hold: 1, w2: 1 }),

  'l-log': pose(LEAVE, { 'slat0.o': 1, 'slat0.ph': 0, 'slat0.z': -1.5, slatText: 1 }),
  'l-move': pose(LEAVE, { moneyOut: 4 }),
  'l-after': pose(LEAVE, { moneyOut: 4, drop: 1 }),

  'leash-sign': pose(POSTS(0)),
  'leash-raise': pose(POSTS(-2.6)),
  'leash-cut': pose(POSTS(2.6)),

  log: pose(focus(['slat0', 'slat1', 'slat2']), {
    'slat0.z': 4, 'slat1.z': 4, 'slat2.z': 4, 'slat0.y': 1.2, 'slat1.y': 0.4, 'slat2.y': -0.4, slatText: 1,
    'cam.az': 10, 'cam.el': 5,
  }),

  question: pose(UNSURE_SET),
  market: pose(UNSURE_SET, { mbars: 1, w1: 1 }),
  arbiter: pose(UNSURE_SET, { mbars: 1, w1: 1, slipUp: 1, arb: 1 }),

  draft: pose(SIDE_BY_SIDE),
  ghost: pose(SIDE_BY_SIDE, { 'heir.ghost': 1 }),
  score: pose(SIDE_BY_SIDE, { 'heir.ghost': 1, sbars: 1 }),
  seat: pose(SIDE_BY_SIDE, {
    'heir.fill': 1,
    'heir.x': -6, 'heir.z': 5.5,
    'agent.z': 1.5, 'agent.o': 0, 'agent.ph': 0.6,
    'next.z': 4, 'next.o': 0.35,
  }),

  town: pose(TOWN, { 'heir.x': -6, 'heir.fill': 1, 'agent.o': 0, 'next.o': 1 }),
  // A court house rises outside the town, behind the calls street, and looks down on the watch house.
  court: pose(TOWN, { 'heir.x': -6, 'heir.fill': 1, 'agent.o': 0, 'next.o': 1, court: 1, courtSight: 1, 'cam.az': 22, 'cam.el': 42 }),
  // Its ruling travels to the governance street; the gate posts are drawn in: a shorter leash.
  ruling: pose(TOWN, {
    'heir.x': -6, 'heir.fill': 1, 'agent.o': 0, 'next.o': 1, court: 1, ruling: 1,
    'postL.x': 0.8, 'postR.x': -0.8,
    'cam.az': 18, 'cam.el': 44,
  }),
  'town-shift': pose(TOWN, { 'heir.x': -6, 'heir.fill': 1, 'agent.o': 0, 'next.o': 1, town: 0, townLevel: 1, 'cam.az': 6, 'cam.el': 70 }),
  // The whole mark again, seen straight on: the seat is the solid square, the next heir the hollow one.
  lock: pose({ 'heir.x': -6, 'heir.fill': 1, 'agent.o': 0, 'next.o': 1, flat: 1, 'cam.az': 0, 'cam.el': 0, 'cam.fov': 10 }),
};

// Plain labels with leader lines, per beat (wide screens only). `at` names an anchor in the scene and a
// local offset from it; `dx`, `dy` place the label in pixels from the anchor (a negative dx puts it left).
export const LABELS = {
  hero: [],
  apart: [
    { id: 'l-slats', at: ['slat0', [-6.5, 1.5, 0]], dx: -36, dy: -40, text: 'Three slats: the public log' },
    { id: 'l-posts', at: ['postR', [0, 2, 0]], dx: 48, dy: -56, text: 'Two posts: the leash' },
    { id: 'l-gap', at: ['gap', [4.5, -1.6, 0]], dx: 64, dy: 12, text: 'The gap: the watch' },
    { id: 'l-agent', at: ['agent', [-2, -2, 0.8]], dx: -56, dy: 52, text: 'Solid square: the agent' },
    { id: 'l-heir', at: ['heir', [2, -2, 0.8]], dx: 36, dy: 64, text: 'Hollow square: its heir' },
  ],
  'w-read': [
    { id: 'l-pass', at: ['lane', [0, 1, 0]], dx: 0, dy: -70, text: 'Public records pass the watch', center: true },
  ],
  'w-price': [
    { id: 'e-p1', at: ['rec0', [-1.2, 0.8, 0]], dx: -40, dy: -58, text: 'Two looks at the pool, 6% apart' },
    { id: 'e-p2', at: ['rec0', [-1.4, -0.8, 0]], dx: -56, dy: 40, text: 'Inside the position’s range' },
    { id: 'e-p3', at: ['rec0', [1.4, -0.8, 0]], dx: 56, dy: 40, text: 'The pool as deep as before' },
  ],
  'w-noise': [
    { id: 'e-n1', at: ['rec1', [0, 0.8, 0]], dx: -30, dy: -60, text: 'Talk, with no record behind it' },
    { id: 'e-n2', at: ['rec2', [0, 0.8, 0]], dx: 30, dy: -60, text: 'A token Oxbow pool does not hold' },
  ],
  'w-hold': [
    { id: 'e-h1', at: ['rec3', [0, 0.8, 0]], dx: -36, dy: -60, text: 'Oxbow pool holds Larkspur' },
    { id: 'e-h2', at: ['rec4', [0, 0.8, 0]], dx: 36, dy: -60, text: 'Money gone with no trade behind it' },
    { id: 'e-h3', at: ['words', [2.6, 0.4, 0.2]], dx: 56, dy: -10, text: 'Asks for a deep review' },
  ],
  'w-word': [
    { id: 'e-w1', at: ['word2', [2.6, 0, 0.2]], dx: 56, dy: 18, text: 'One word: LEAVE' },
  ],
  'l-log': [
    { id: 'l-call', at: ['slat0', [-5, 1.5, 0.8]], dx: -30, dy: -44, text: 'The call, on the calls topic first' },
  ],
  'l-move': [
    { id: 'l-money', at: ['moneyHome', [0, -0.4, 0]], dx: -20, dy: 64, text: 'Back to its own account' },
  ],
  'l-after': [
    { id: 'l-drained', at: ['venue', [-1.4, 0.5, 0]], dx: -36, dy: -52, text: 'Oxbow pool, drained in the story' },
    { id: 'l-safe', at: ['moneyHome', [0, -0.4, 0]], dx: -20, dy: 64, text: 'Its money, already out' },
  ],
  'leash-sign': [
    { id: 'l-limit', at: ['dim', [0, 0, 0]], dx: 0, dy: 52, text: 'A limit on each side', center: true },
  ],
  'leash-raise': [
    { id: 'l-raise', at: ['dim', [0, 0, 0]], dx: 0, dy: 52, text: 'Let out after four hours unchallenged', center: true },
  ],
  'leash-cut': [
    { id: 'l-cut', at: ['dim', [0, 0, 0]], dx: 0, dy: 52, text: 'Drawn in at once', center: true },
  ],
  log: [
    { id: 'l-calls', at: ['slat0', [-8, 0, 0.8]], dx: -28, dy: -28, text: 'Calls' },
    { id: 'l-books', at: ['slat1', [-8, 0, 0.8]], dx: -28, dy: 0, text: 'Books' },
    { id: 'l-appr', at: ['slat2', [-8, 0, 0.8]], dx: -28, dy: 28, text: 'Governance' },
  ],
  question: [
    { id: 'l-slip', at: ['slip', [0, 1.2, 0]], dx: -40, dy: -44, text: 'Unsure: it writes the question' },
  ],
  market: [
    { id: 'l-yes', at: ['barYes', [0, 0, 0]], dx: -30, dy: -40, text: 'YES 38%' },
    { id: 'l-no', at: ['barNo', [0, 0, 0]], dx: 36, dy: -26, text: 'NO 62%' },
  ],
  arbiter: [
    { id: 'l-arb', at: ['slip', [-1.4, 1.6, 0]], dx: -40, dy: -40, text: 'Disputed? An arbitrator rules' },
  ],
  draft: [
    { id: 'l-live', at: ['agent', [0, 2, 0.8]], dx: -28, dy: -64, text: 'The live version' },
    { id: 'l-draft', at: ['heir', [0, 2, 0.8]], dx: 28, dy: -64, text: 'Its heir, drafted from its record' },
  ],
  ghost: [
    { id: 'l-live2', at: ['agent', [0, 2, 0.8]], dx: -28, dy: -64, text: 'Live: its calls move money' },
    { id: 'l-ghost', at: ['heir', [0, 2, 0.8]], dx: 28, dy: -64, text: 'Ghost: six hours, moves nothing' },
  ],
  score: [
    { id: 'l-sl', at: ['barLive', [0, 0, 0]], dx: -40, dy: -30, text: 'Live, scored' },
    { id: 'l-sh', at: ['barHeir', [0, 0, 0]], dx: 40, dy: -30, text: 'Heir, scored on the same cases' },
  ],
  seat: [
    { id: 'l-seat', at: ['heir', [0, 2, 0.8]], dx: -28, dy: -64, text: 'The heir takes the seat' },
    { id: 'l-next', at: ['next', [2, -2, 0]], dx: 40, dy: 48, text: 'The next heir' },
  ],
  town: [
    { id: 't-calls', at: ['slat2', [-6, 0, 1.8]], dx: -44, dy: 48, text: 'Three streets: the log' },
    { id: 't-gate', at: ['postR', [0, 1.4, 4.2]], dx: 52, dy: -44, text: 'Gate posts: the leash' },
    { id: 't-watch', at: ['heir', [0, 0, 5.2]], dx: -52, dy: -64, text: 'The watch house: the agent' },
    { id: 't-heir', at: ['next', [0, -1.4, 3.2]], dx: 48, dy: 30, text: 'Next door: the heir’s house' },
  ],
  court: [
    { id: 'c-court', at: ['courtFrame', [-1.6, 0, 1.4]], dx: -44, dy: -8, text: 'Outside the town: a Kleros court' },
    { id: 'c-calls', at: ['slat0', [-7, 0, 1.8]], dx: -40, dy: -40, text: 'The calls street: every call, in public' },
    { id: 'c-gate', at: ['postL', [0, -1.4, 3.6]], dx: -44, dy: 40, text: 'Gate posts: the owner’s leash' },
  ],
  ruling: [
    { id: 'c-ruling', at: ['rulingPlate', [0, 0.6, 0]], dx: -40, dy: -44, text: 'The ruling, on the governance street' },
    { id: 'c-cut', at: ['postR', [0, 1.4, 3.6]], dx: 48, dy: -40, text: 'The leash, drawn in at once' },
  ],
  'town-shift': [],
  lock: [],
};

// Phone layouts: the picture is too small for the words drawn on its plates (a record is about 90px wide on a
// phone), and the labels above are made for the wide frame. So a phone gets these instead: a few short tags at the
// page's body size, each on a short leader to what it names. `at` as above; `side` puts the tag above, below, left or
// right of the anchor (stage3d.js keeps tags inside the frame and off each other). Not used on wide screens.
const tag = (id, at, side, text) => ({ id: `p-${id}`, at, side, text, phone: true });
const STAY_TAG = (id) => tag(id, ['word0', [2.6, 0, 0.2]], 'right', 'STAY');
const TOWN_TAGS = [
  tag('t-streets', ['slat2', [-6, 0, 1.8]], 'below', 'Streets: the log'),
  tag('t-gate', ['postR', [0, 1.4, 3.2]], 'above', 'Gate posts: the leash'),
  tag('t-watch', ['heir', [0, 0, 4.2]], 'above', 'Watch house: the agent'),
  tag('t-heir', ['next', [0, 0, 2.2]], 'below', 'Heir’s house'),
];
export const PHONE_LABELS = {
  'w-read': [tag('recs', ['lane', [0, 0.9, 0]], 'above', 'Public records pass'), STAY_TAG('stay-r')],
  'w-price': [tag('r0', ['rec0', [0, 0.85, 0]], 'above', 'Saltmarsh pool: price −6%'), STAY_TAG('stay-p')],
  'w-noise': [tag('r1', ['rec1', [0, 0.85, 0]], 'above', 'Larkspur: forum talk'), tag('r2', ['rec2', [0, 0.85, 0]], 'above', 'Teasel: key used'), STAY_TAG('stay-n')],
  'w-hold': [tag('r3', ['rec3', [0, 0.85, 0]], 'above', 'Larkspur: key mints'), tag('r4', ['rec4', [0, 0.85, 0]], 'above', 'Oxbow pool: −23%')],
  'w-word': [tag('leave', ['word2', [2.6, 0, 0.2]], 'right', 'LEAVE')],
  'l-log': [tag('calls', ['slat0', [0, 1.5, 0.8]], 'above', 'The calls topic'), tag('leave-l', ['word2', [2.6, 0, 0.2]], 'right', 'LEAVE')],
  'l-move': [tag('venue', ['venue', [0, 0.75, 0]], 'above', 'Oxbow pool'), tag('money', ['moneyHome', [0, 0.2, 0]], 'left', 'Its money')],
  'l-after': [tag('drained', ['venue', [0, 0.75, 0]], 'above', 'Oxbow pool, drained'), tag('safe', ['moneyHome', [0, 0.2, 0]], 'left', 'Its money, out')],
  log: [
    tag('calls-s', ['slat0', [-8, 0, 0.8]], 'above', 'Calls'),
    tag('books-s', ['slat1', [-8, 0, 0.8]], 'above', 'Books'),
    tag('gov-s', ['slat2', [-8, 0, 0.8]], 'below', 'Governance'),
  ],
  question: [tag('slip', ['slip', [1.1, 0.6, 0]], 'right', 'Its question')],
  market: [tag('yes', ['barYes', [0, 0, 0]], 'above', 'YES 38%'), tag('no', ['barNo', [0, 0, 0]], 'right', 'NO 62%'), tag('partial', ['word1', [2.6, 0, 0.2]], 'right', 'PARTIAL')],
  arbiter: [tag('arb', ['arb', [1.8, 1.8, 0]], 'right', 'An arbitrator')],
  draft: [tag('live-d', ['agent', [0, 2, 0.8]], 'above', 'Live'), tag('heir-d', ['heir', [0, 2, 0.8]], 'above', 'Its heir')],
  ghost: [tag('live-g', ['agent', [0, 2, 0.8]], 'above', 'Live'), tag('heir-g', ['heir', [0, 2, 0.8]], 'above', 'Heir, a ghost')],
  score: [tag('live-s', ['barLive', [0, 0, 0]], 'left', 'Live, scored'), tag('heir-s', ['barHeir', [0, 0, 0]], 'right', 'Heir, scored')],
  seat: [tag('seat', ['heir', [0, 2, 0.8]], 'above', 'The heir, seated'), tag('next', ['next', [2, -2, 0]], 'right', 'Next heir')],
  town: TOWN_TAGS,
  court: [tag('court', ['courtFrame', [0, 0, 1.7]], 'above', 'The court'), ...TOWN_TAGS.slice(0, 2)],
  ruling: [tag('ruling', ['rulingPlate', [0, 0.6, 0]], 'above', 'Its ruling'), tag('cut', ['postR', [0, 1.4, 3.2]], 'above', 'Leash drawn in')],
};

// Where the leader line from the copy meets the scene, per beat: a named anchor and a local offset.
export const LINKS = {
  apart: ['agent', [-2, 0, 0.8]],
  'w-read': ['agent', [-2, 0, 0.8]],
  'w-price': ['rec0', [-2.1, 0, 0.1]],
  'w-noise': ['rec1', [-2.1, 0, 0.1]],
  'w-hold': ['rec3', [-2.1, 0, 0.1]],
  'w-word': ['word2', [-2.6, 0, 0.2]],
  'l-log': ['slat0', [-8, 0, 0.8]],
  'l-move': ['money0', [0, 0, 0]],
  'l-after': ['venue', [-1.8, 0, 0]],
  'leash-sign': ['postL', [-1, 0, 0.8]],
  'leash-raise': ['postL', [-1, 0, 0.8]],
  'leash-cut': ['postL', [-1, 0, 0.8]],
  log: ['slat1', [-8, 0, 0.8]],
  question: ['slip', [-0.95, 0, 0]],
  market: ['word1', [-2.6, 0, 0.2]],
  arbiter: ['arb', [-1.6, 0, 0]],
  draft: ['heir', [-2, 0, 0.8]],
  ghost: ['heir', [-2, 0, 0.8]],
  score: ['barLive', [0, 0, 0]],
  seat: ['heir', [-2, 0, 0.8]],
  town: ['slat0', [-8, 0, 1]],
  court: ['courtFrame', [-1.5, 0, 0]],
  ruling: ['rulingPlate', [-1.5, 0, 0]],
  'town-shift': ['slat0', [-8, 0, 0.8]],
  lock: ['slat0', [-8.7, 0, 0.8]],
};

// The flat mark (no WebGL): which parts stand out, which word is chosen, and the caption under it.
export const FLAT = {
  hero: { focus: null, caption: '' },
  apart: { focus: null, caption: 'Three slats, two posts, a gap, a solid square and a hollow one.' },
  'w-read': { focus: ['gap', 'agent'], word: 'STAY', caption: 'Public records pass the watch. It reads each one.' },
  'w-price': { focus: ['gap', 'agent'], word: 'STAY', caption: 'A 6% price move, inside the range: a look-alike.' },
  'w-noise': { focus: ['gap', 'agent'], word: 'STAY', caption: 'Talk with no record, a key on a token it does not hold: let go.' },
  'w-hold': { focus: ['gap', 'agent'], caption: 'A mint on a token the pool holds: held, and a deep review asked.' },
  'w-word': { focus: ['agent'], word: 'LEAVE', caption: 'One word: LEAVE.' },
  'l-log': { focus: ['slat0', 'agent'], word: 'LEAVE', caption: 'The call goes on the log first.' },
  'l-move': { focus: ['agent', 'postL', 'postR'], word: 'LEAVE', caption: 'Code moves the money, inside the leash.' },
  'l-after': { focus: ['agent'], word: 'LEAVE', caption: 'Its money was out before the drain.' },
  'leash-sign': { focus: ['postL', 'postR'], caption: 'Two posts: the leash, a limit on each side.' },
  'leash-raise': { focus: ['postL', 'postR'], caption: 'A raise waits out four hours.' },
  'leash-cut': { focus: ['postL', 'postR'], caption: 'A cut comes at once.' },
  log: { focus: ['slat0', 'slat1', 'slat2'], caption: 'Three slats: calls, books and governance.' },
  question: { focus: ['agent'], caption: 'Unsure, the agent writes a question.' },
  market: { focus: ['agent'], word: 'PARTIAL', caption: 'A market opens on it for one hour; half comes out.' },
  arbiter: { focus: ['agent'], word: 'PARTIAL', caption: 'A disputed answer goes to an arbitrator.' },
  draft: { focus: ['heir'], caption: 'The hollow square: its heir, drafted from its record.' },
  ghost: { focus: ['agent', 'heir'], caption: 'The heir runs beside it as a ghost for six hours.' },
  score: { focus: ['agent', 'heir'], caption: 'Both are scored over the same cases.' },
  seat: { focus: ['heir'], caption: 'The better one takes the seat, said on the log first.' },
  town: { town: 1, caption: 'Laid on its plan, the mark is a town.' },
  court: { town: 1, court: 1, caption: 'Outside the town, a Kleros court watches over the agent.' },
  ruling: { town: 1, court: 1, caption: 'Its ruling comes in on the governance street, and the leash is cut.' },
  'town-shift': { town: 0.5, caption: 'The streets close up.' },
  lock: { town: 0, caption: '' },
};
