// The theme as the 3D stage reads it. The site's shared parts own the theme: ../shared/theme/boot.js sets
// data-theme on <html> before the first paint ("signal" or "second-watch"), and the top bar's Dark switch
// (../shared/shell.js) changes it and fires "stakeout:theme" on document. onThemeChange(callback) hands the stage
// the theme's resolved tokens at once, again on every change, and once more when the theme's fonts are in, since
// the stage draws its plate and slat text with them.
//
// The object: { name, dark, reducedMotion, fontsLoaded, bg, bg2, ink, ink2, ..., sceneKeyIntensity, ..., fontTitle,
// fontText, fontData, ... }. Colours are '#rrggbb'; numbers are numbers; the rest is the CSS text.

const COLOR_TOKENS = [
  'bg', 'bg-2', 'ink', 'ink-2', 'line', 'accent', 'accent-ink', 'accent-text', 'mark', 'wordmark', 'focus',
  'grade-a', 'grade-a-ink', 'grade-b', 'grade-b-ink', 'grade-c', 'grade-c-ink', 'grade-d', 'grade-d-ink',
  'ok', 'warn', 'alarm',
  'scene-bg', 'scene-fog', 'scene-key', 'scene-fill', 'scene-rim', 'mat-mark', 'mat-ground', 'glow',
];
const NUMBER_TOKENS = [
  'radius', 'mat-metalness', 'mat-roughness',
  'scene-key-intensity', 'scene-fill-intensity', 'scene-rim-intensity', 'scene-env-intensity', 'scene-exposure',
  'line-width', 'cell-radius', 'cell-gap', 'texture-opacity',
  'title-weight', 'title-lh', 'title-scale', 'text-weight', 'data-scale',
];
const STRING_TOKENS = [
  'shadow', 'font-title', 'font-text', 'font-data', 'title-tracking', 'title-case', 'data-tracking', 'texture', 'texture-size',
];

// The faces each theme draws with (its title, text and data fonts, linked in the page's head), and the wordmark's
// Space Mono 700.
const FACES = {
  signal: [['Hanken Grotesk', [600, 700]], ['Public Sans', [400, 600]], ['Reddit Mono', [400, 600]], ['Space Mono', [700]]],
  'second-watch': [['Space Grotesk', [500, 700]], ['Inter', [400, 500, 600, 700]], ['Space Mono', [400, 700]]],
};

const root = document.documentElement;
const themeName = () => (root.getAttribute('data-theme') === 'second-watch' ? 'second-watch' : 'signal');

function toHex(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim().toLowerCase();
  let m = s.match(/^#([0-9a-f]{3})$/);
  if (m) return '#' + m[1].split('').map((c) => c + c).join('');
  m = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/);
  if (m) return '#' + m[1];
  m = s.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
  if (m) return '#' + [m[1], m[2], m[3]].map((v) => Math.round(Math.min(255, Math.max(0, +v))).toString(16).padStart(2, '0')).join('');
  return null;
}
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const camel = (token) => token.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
const asNumber = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

// ---------------------------------------------------------------- fonts
const strip = (f) => String(f).replace(/^["']|["']$/g, '').trim();
function weightCovers(faceWeight, w) {
  const parts = String(faceWeight).split(/\s+/).map(Number).filter(Number.isFinite);
  if (!parts.length) return true;
  if (parts.length === 1) return parts[0] === w;
  return w >= parts[0] && w <= parts[1];
}
// document.fonts.check() answers true for a family with no face at all, so the faces are looked at one by one
function faceLoaded(family, weight) {
  if (!document.fonts) return false;
  for (const f of document.fonts) if (strip(f.family) === family && f.status === 'loaded' && weightCovers(f.weight, weight)) return true;
  return false;
}
const fontsReady = (name) => FACES[name].every(([family, weights]) => weights.every((w) => faceLoaded(family, w)));
const fontWaits = new Map();
function loadFonts(name) {
  if (!document.fonts) return Promise.resolve(false);
  if (fontsReady(name)) return Promise.resolve(true);
  if (fontWaits.has(name)) return fontWaits.get(name);
  const p = (async () => {
    for (let attempt = 0; attempt < 3 && !fontsReady(name); attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
      await Promise.race([
        Promise.all(FACES[name].flatMap(([family, weights]) => weights.map((w) => document.fonts.load(`${w} 24px "${family}"`, 'Aa09').catch(() => [])))),
        new Promise((r) => setTimeout(r, 10000)),
      ]);
    }
    return fontsReady(name);
  })();
  fontWaits.set(name, p);
  p.then((ok) => { if (!ok) fontWaits.delete(name); });
  return p;
}

/** The theme on the page now, as resolved tokens. */
export function readTokens() {
  const cs = getComputedStyle(root);
  const out = { name: themeName() };
  for (const t of COLOR_TOKENS) out[camel(t)] = toHex(cs.getPropertyValue('--' + t)) || '#000000';
  for (const t of NUMBER_TOKENS) out[camel(t)] = asNumber(cs.getPropertyValue('--' + t));
  for (const t of STRING_TOKENS) out[camel(t)] = cs.getPropertyValue('--' + t).trim();
  out.dark = luminance(out.bg) < 0.18;
  out.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  out.fontsLoaded = fontsReady(out.name);
  return out;
}

/** onThemeChange(callback) -> unsubscribe(). Calls back at once, on every theme change, and when the fonts are in. */
export function onThemeChange(callback) {
  let last = '';
  let on = true;
  const call = () => {
    if (!on) return;
    const v = readTokens();
    const sig = JSON.stringify(v);
    if (sig === last) return;
    last = sig;
    try { callback(v); } catch (e) { console.warn('stakeout theme listener failed', e); }
    if (!v.fontsLoaded) loadFonts(v.name).then(() => { if (themeName() === v.name) call(); });
  };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  document.addEventListener('stakeout:theme', call);
  reduced.addEventListener('change', call);
  call();
  return () => {
    on = false;
    document.removeEventListener('stakeout:theme', call);
    reduced.removeEventListener('change', call);
  };
}
