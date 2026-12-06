// Sets the theme before the first paint. Load it as a plain (blocking) script, first thing in <head>.
// Two themes: "signal" (white, every first visit) and "second-watch" (dark). The visitor's choice is kept under the
// same key the story page uses, "stakeout-theme", so a choice made on any page holds on every page.
// ?theme=signal or ?theme=second-watch shows that theme without storing it; any other ?theme value gives Signal.
// Any stored value other than "second-watch" (none, "signal", or another theme the story page offered) gives Signal.
(function () {
  var d = document.documentElement, q = null, s = null;
  try { q = new URLSearchParams(location.search).get('theme'); } catch (e) {}
  if (q === null) { try { s = localStorage.getItem('stakeout-theme'); } catch (e) {} }
  d.setAttribute('data-theme', (q !== null ? q : s) === 'second-watch' ? 'second-watch' : 'signal');
  if (q !== null) d.setAttribute('data-theme-pinned', '');
})();
