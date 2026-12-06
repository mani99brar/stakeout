// The watch lamp: a character drawn from the parts of the mark (the blind's slats, its two posts, and the two squares
// in its gap), not the mark itself. The solid square is the agent on watch, the hollow one its heir. Every look it
// takes comes from the record, and the page's "What its lamp shows" drawer lists them:
//   reading    grey, still: the record is still being read
//   unread     grey, eyes half shut: the record could not be read
//   waiting    grey outlines, shut: the mainnet agent has not started
//   awake      coral, blinking now and then: the agent writes to this record (a live record, or a test run not ended)
//   asleep     coral, shut: a test run whose topics are no longer written
//   guarded    the top slat drawn halfway down: exit-only is on, it may only take money out
//   heir lit   the hollow square in coral: a draft new version of its judgement is on the record
// It glances aside for a moment when a new entry reaches the log while the page is open. Under reduced motion it
// never moves: the looks above are still drawn, without the blink or the glance.

const SVG = `<svg class="cr-pet" viewBox="-1 -1 18 18" aria-hidden="true" focusable="false">
  <g class="cr-pet__frame">
    <rect x="0" y="9" width="16" height="3"/>
    <rect x="0" y="13" width="16" height="3"/>
    <rect x="0" y="4" width="2" height="4"/>
    <rect x="14" y="4" width="2" height="4"/>
  </g>
  <g class="cr-pet__eyes">
    <g class="cr-pet__eye cr-pet__eye--agent"><rect x="3" y="4" width="4" height="4"/></g>
    <g class="cr-pet__eye cr-pet__eye--heir"><path d="M9 4h4v4H9zM10 5v2h2V5z" fill-rule="evenodd"/></g>
  </g>
  <rect class="cr-pet__lid" x="0" y="0" width="16" height="3"/>
</svg>`;

const reduced = matchMedia('(prefers-reduced-motion: reduce)');

export function mountFace(host) {
  if (!host || host.querySelector('.cr-pet')) return;
  host.insertAdjacentHTML('afterbegin', SVG);
}

/** Set the look from what the page read: { mood, guarded, heir } (see the list above). */
export function setFace(host, { mood = 'reading', guarded = false, heir = false } = {}) {
  const svg = host && host.querySelector('.cr-pet');
  if (!svg) return;
  svg.dataset.mood = mood;
  svg.dataset.guarded = guarded ? 'yes' : 'no';
  svg.dataset.heir = heir ? 'yes' : 'no';
}

/** A short look aside when something new reached the log. */
export function glance(host) {
  const eyes = host && host.querySelector('.cr-pet__eyes');
  const svg = host && host.querySelector('.cr-pet');
  if (!eyes || reduced.matches || !eyes.animate || (svg && svg.dataset.mood !== 'awake')) return;
  eyes.animate(
    [{ transform: 'translateX(0)' }, { transform: 'translateX(0.9px)', offset: 0.25 }, { transform: 'translateX(0.9px)', offset: 0.75 }, { transform: 'translateX(0)' }],
    { duration: 1400, easing: 'cubic-bezier(0.77, 0, 0.175, 1)' },
  );
}

/** The look, in words, for the drawer and for screen readers. */
export function faceWords({ mood, guarded, heir }) {
  const m = {
    reading: 'Grey and still: the page is still reading the record.',
    unread: 'Grey, eyes half shut: the record could not be read.',
    waiting: 'Grey outlines, eyes shut: the agent has not started on this network.',
    awake: 'Awake: the agent writes to this record.',
    asleep: 'Asleep: this test run has ended, and its topics are no longer written.',
  }[mood] || '';
  return [m, guarded ? 'Its top slat is drawn halfway down: exit-only is on.' : null, heir ? 'Its hollow square is lit: a draft new version of its judgement is on the record.' : null].filter(Boolean);
}
