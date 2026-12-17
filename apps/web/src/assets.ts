// Static assets, kept as strings so the compiled app needs no file copying. Both are served from
// /assets with the page's CSP (`'self'` only); nothing is inlined into the HTML.

/*
 * Design decisions (one line each):
 * - Palette: warm paper neutrals so long sessions of reading tables stay easy on the eyes.
 * - Accent: burnt orange, used only for "this needs you" (pending approvals, the primary action);
 *   it is not a status color, so it never competes with red/green.
 * - Red and green mark outcomes only (failed / passed), always next to the status word.
 * - Type: the system UI stack; the dashboard is a daily tool on a private network, so native
 *   rendering and zero font downloads beat a brand face. Numbers use tabular figures to line up.
 * - Identity motif: the provenance tag. Recorded facts get a solid outline, estimates a dashed
 *   one, the same split the reports make between facts and estimates.
 * - Flat surfaces with 1px borders; no shadows, because nothing floats above anything else.
 * - Radius 6px on panels, 4px on controls, so panels read as containers and controls as controls.
 * - Motion: hover color changes only (MOTION 1), removed under prefers-reduced-motion.
 */
export const CSS = `
:root {
  color-scheme: light;
  --bg: #f6f4ef; --surface: #ffffff; --ink: #1c1b19; --muted: #5b5852; --line: #d9d4c9;
  --accent: #a8480c; --accent-ink: #ffffff; --bad: #a8231b; --good: #2d6a3a;
  --tint: rgba(28, 27, 25, 0.04);
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #151412; --surface: #1e1d1a; --ink: #ece8df; --muted: #a7a297; --line: #3a3731;
  --accent: #f0a25a; --accent-ink: #1c1b19; --bad: #f08a80; --good: #84c493;
  --tint: rgba(236, 232, 223, 0.05);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #151412; --surface: #1e1d1a; --ink: #ece8df; --muted: #a7a297; --line: #3a3731;
    --accent: #f0a25a; --accent-ink: #1c1b19; --bad: #f08a80; --good: #84c493;
    --tint: rgba(236, 232, 223, 0.05);
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; background: var(--bg); color: var(--ink);
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif;
  font-variant-numeric: tabular-nums;
}
a { color: inherit; text-underline-offset: 2px; }
a[href], button, summary, select, label[for], input[type="file"], input[type="checkbox"], input[type="radio"] { cursor: pointer; }
button:disabled, input:disabled, select:disabled { cursor: not-allowed; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
h1, h2, h3 { line-height: 1.25; margin: 0; }
h1 { font-size: 1.5rem; font-weight: 650; }
h2 { font-size: 1.05rem; font-weight: 650; }
h3 { font-size: 0.95rem; font-weight: 650; }
p { margin: 0; }
code, .mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.9em; }
.muted { color: var(--muted); }
.skip { position: absolute; left: -999px; top: 0; background: var(--surface); padding: 0.5rem 1rem; z-index: 10; }
.skip:focus { left: 1rem; }

/* Shell */
.top { background: var(--surface); border-bottom: 1px solid var(--line); }
.bar { max-width: 76rem; margin: 0 auto; padding: 0 1rem; display: flex; align-items: center; gap: 1rem; min-height: 3.25rem; flex-wrap: wrap; }
.brand { font-weight: 700; text-decoration: none; letter-spacing: -0.01em; }
.bar .nav-toggle { display: none; }
.nav { flex: 1; }
.nav ul { list-style: none; margin: 0; padding: 0; display: flex; gap: 0.25rem; flex-wrap: wrap; }
.nav a { display: inline-flex; align-items: center; min-height: 2.25rem; padding: 0 0.6rem; border-radius: 4px; text-decoration: none; color: var(--muted); }
.nav a:hover { background: var(--tint); color: var(--ink); }
.nav a[aria-current="page"] { color: var(--ink); font-weight: 650; box-shadow: inset 0 -2px 0 var(--ink); border-radius: 0; }
.who { display: flex; align-items: center; gap: 0.5rem; font-size: 0.875rem; color: var(--muted); }
main { max-width: 76rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; display: grid; gap: 1.5rem; }
/* Grid items default to min-width: auto, which lets a wide table push the page sideways. */
main > *, .grid-2 > *, .stack > * { min-width: 0; }
footer form { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
footer select { width: auto; min-height: 2.25rem; padding: 0.25rem 0.5rem; }
footer { max-width: 76rem; margin: 0 auto; padding: 1rem 1rem 2rem; border-top: 1px solid var(--line); display: flex; flex-wrap: wrap; gap: 0.75rem 1.5rem; align-items: center; font-size: 0.875rem; color: var(--muted); }
.page-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 0.75rem; }
.page-head p { color: var(--muted); margin-top: 0.25rem; }

/* Panels and lists */
.panel { background: var(--surface); border: 1px solid var(--line); border-radius: 6px; }
.panel > header { padding: 0.85rem 1rem; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; flex-wrap: wrap; }
.panel > header p { color: var(--muted); font-size: 0.875rem; }
.panel-body { padding: 1rem; display: grid; gap: 0.75rem; }
.grid-2 { display: grid; gap: 1.5rem; grid-template-columns: minmax(0, 1fr); align-items: start; }
@media (min-width: 56rem) { .grid-2 { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); } }
.rows { list-style: none; margin: 0; padding: 0; }
.rows > li { padding: 0.75rem 1rem; border-top: 1px solid var(--line); display: flex; gap: 0.75rem; align-items: baseline; flex-wrap: wrap; }
.rows > li:first-child { border-top: 0; }
.rows .grow { flex: 1 1 16rem; min-width: 0; overflow-wrap: anywhere; }
.empty { padding: 1rem; color: var(--muted); }
.group-title { padding: 0.85rem 1rem 0.25rem; }
.stack { display: grid; gap: 1.5rem; align-content: start; }
dl.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 0.35rem 1rem; margin: 0; }
dl.facts dt { color: var(--muted); }
dl.facts dd { margin: 0; overflow-wrap: anywhere; }

/* The one-thing-needs-you strip on the overview */
.needs { border-color: var(--accent); }
.needs > header h2::before { content: ""; display: inline-block; width: 0.55rem; height: 0.55rem; border-radius: 50%; background: var(--accent); margin-right: 0.5rem; vertical-align: 0.1em; }
.count { font-weight: 650; }

/* Tables */
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
th { text-align: left; font-weight: 600; color: var(--muted); padding: 0.55rem 0.75rem; border-bottom: 1px solid var(--line); white-space: nowrap; }
td { padding: 0.6rem 0.75rem; border-top: 1px solid var(--line); vertical-align: top; }
tbody tr:first-child td { border-top: 0; }
td.num, th.num { text-align: right; }
/* Titles keep a readable width; on a phone the table scrolls inside its panel instead. */
td .title { display: inline-block; min-width: 12rem; overflow-wrap: anywhere; }

/* Labels */
.status { display: inline-block; font-size: 0.8rem; font-weight: 600; padding: 0 0.4rem; border-radius: 4px; border: 1px solid currentColor; white-space: nowrap; }
.status-attention { color: var(--accent); }
.status-bad { color: var(--bad); }
.status-good { color: var(--good); }
.status-neutral { color: var(--muted); }
.prov { font-size: 0.75rem; padding: 0 0.35rem; border-radius: 4px; color: var(--muted); white-space: nowrap; }
.prov-fact { border: 1px solid var(--muted); }
.prov-est { border: 1px dashed var(--muted); }
.market { font-weight: 700; font-size: 0.8rem; }
.untrusted { overflow-wrap: anywhere; }
.untrusted::before { content: open-quote; } .untrusted::after { content: close-quote; }

/* Filters */
.filters { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.filters a { display: inline-flex; align-items: center; min-height: 2.25rem; padding: 0 0.7rem; border: 1px solid var(--line); border-radius: 4px; text-decoration: none; background: var(--surface); }
.filters a:hover { border-color: var(--ink); }
.filters a[aria-current="true"] { background: var(--ink); color: var(--bg); border-color: var(--ink); }

/* Forms and buttons */
form.inline { display: inline; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.btn { display: inline-flex; align-items: center; justify-content: center; min-height: 2.5rem; padding: 0 0.9rem; border-radius: 4px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); font: inherit; font-weight: 600; text-decoration: none; transition: background-color 80ms, border-color 80ms; }
.btn:hover { border-color: var(--ink); }
.btn:active { background: var(--tint); }
.btn-primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.btn-primary:hover { border-color: var(--ink); }
.btn-primary:active { filter: brightness(0.92); }
.btn-danger { color: var(--bad); }
.btn-danger:hover { border-color: var(--bad); }
.btn-small { min-height: 2.25rem; padding: 0 0.65rem; font-size: 0.875rem; }
.field { display: grid; gap: 0.3rem; }
.field label { font-weight: 600; font-size: 0.9rem; }
.field .hint { color: var(--muted); font-size: 0.85rem; }
input[type="text"], input[type="password"], input[type="date"], input[type="number"], select, textarea {
  font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 4px; padding: 0.55rem 0.65rem; min-height: 2.75rem; width: 100%;
}
input:hover, select:hover, textarea:hover { border-color: var(--muted); }
textarea { min-height: 10rem; font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.85rem; }
fieldset.field { border: 0; padding: 0; margin: 0; }
fieldset.field legend { font-weight: 600; font-size: 0.9rem; padding: 0; margin-bottom: 0.3rem; }
fieldset.field label { display: flex; align-items: center; gap: 0.5rem; min-height: 2.75rem; }
input[type="radio"], input[type="checkbox"] { width: 1.1rem; height: 1.1rem; accent-color: var(--accent); }
.form-grid { display: grid; gap: 1rem; max-width: 40rem; }
.row-form { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: flex-end; }
.row-form .field { flex: 1 1 12rem; }

/* Flash */
.flash { padding: 0.75rem 1rem; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); }
.flash-error { border-color: var(--bad); color: var(--bad); }
.flash-ok { border-color: var(--good); }

/* Content review */
.script { white-space: pre-wrap; overflow-wrap: anywhere; }
.scene { display: grid; grid-template-columns: 2.5rem minmax(0, 1fr); gap: 0.5rem; padding: 0.6rem 0; border-top: 1px solid var(--line); }
.scene:first-child { border-top: 0; }
.scene .n { color: var(--muted); font-weight: 650; }
video { width: 100%; max-width: 22rem; height: auto; aspect-ratio: 9 / 16; background: #000; border-radius: 6px; }

/* Creative Studio */
/* Steps double as an in-page index: long workspace, one decision per section. */
.steps { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; }
.steps a { display: inline-flex; align-items: center; min-height: 2.75rem; }
/* Concepts are compared side by side, so they share one shape; the chosen one gets a heavier rule. */
.cards { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); }
.card { border: 1px solid var(--line); border-radius: 6px; padding: 1rem; display: grid; gap: 0.75rem; align-content: start; min-width: 0; }
.card-selected { border: 2px solid var(--ink); }
.card h3 { margin: 0; font-size: 1.05rem; }
.card header p { margin: 0.2rem 0 0; }
.card .hook { margin: 0; font-size: 1.05rem; font-weight: 600; }
.card ol { margin: 0; padding-left: 1.2rem; }
details > summary { min-height: 2.75rem; display: flex; align-items: center; font-weight: 600; }
details[open] > summary { margin-bottom: 0.75rem; }
textarea.prose { font-family: inherit; font-size: 1rem; min-height: 4.5rem; }
.field-head { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
/* Copy buttons need the script; without it the text is still selectable in the textarea. */
[data-copy] { display: none; }
.js [data-copy] { display: inline-flex; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; padding: 0; margin: -1px; }
ul.plain { margin: 0.25rem 0 0; padding-left: 1.2rem; }
.assets li { align-items: flex-start; }
.thumb { width: 6rem; max-width: 6rem; height: auto; aspect-ratio: auto; border-radius: 4px; border: 1px solid var(--line); flex: 0 0 auto; }
video.thumb { aspect-ratio: 9 / 16; }
pre.json { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.85rem; margin: 0; }
fieldset.form-grid { border: 0; margin: 0; min-width: 0; }

/* AI keys: the active key is one choice in a list, so it reads as radio rows, not a table. */
.choices { border: 0; margin: 0; padding: 0; display: grid; gap: 0.5rem; min-width: 0; }
.choice { display: flex; gap: 0.75rem; align-items: center; padding: 0.6rem 0.75rem; border: 1px solid var(--line); border-radius: 6px; min-height: 2.75rem; min-width: 0; }
.choice-on { border: 2px solid var(--ink); }
.choice input { width: 1.1rem; height: 1.1rem; flex: 0 0 auto; }
.choice .grow { min-width: 0; overflow-wrap: anywhere; }
.check { display: flex; align-items: center; gap: 0.5rem; min-height: 2.75rem; }
fieldset.sub { border: 1px solid var(--line); border-radius: 6px; padding: 0.75rem; margin: 0; min-width: 0; }
fieldset.sub legend { font-weight: 600; font-size: 0.9rem; padding: 0 0.25rem; }
/* Fields for one provider only; without the script they stay visible under their legend. */
.js [data-for-provider][hidden] { display: none; }
code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.9em; overflow-wrap: anywhere; }

/* Login */
.login { max-width: 24rem; margin: 10vh auto 0; padding: 0 1rem; display: grid; gap: 1.25rem; }
.login .panel-body { gap: 1rem; }

@media (max-width: 47.99rem) {
  .js .bar .nav-toggle { display: inline-flex; margin-left: auto; }
  .js .nav { flex-basis: 100%; display: none; padding-bottom: 0.5rem; }
  .js .nav.open { display: block; }
  .nav ul { flex-direction: column; }
  .nav a { min-height: 2.75rem; width: 100%; }
  .nav a[aria-current="page"] { box-shadow: inset 3px 0 0 var(--ink); }
  .who { flex-basis: 100%; padding-bottom: 0.5rem; }
  .btn { min-height: 2.75rem; }
  .filters a { min-height: 2.75rem; }
  input[type="file"] { min-height: 2.75rem; width: 100%; }
  footer select { min-height: 2.75rem; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

export const JS = `
(function () {
  document.documentElement.classList.add('js');

  var toggle = document.getElementById('nav-toggle');
  var nav = document.getElementById('nav');
  if (toggle && nav) {
    toggle.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      toggle.setAttribute('aria-expanded', String(open));
      if (open) { var first = nav.querySelector('a'); if (first) first.focus(); }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && nav.classList.contains('open')) {
        nav.classList.remove('open');
        toggle.setAttribute('aria-expanded', 'false');
        toggle.focus();
      }
    });
  }

  // Reads a chosen CSV file into the textarea the form submits, so the upload is a normal form post.
  document.querySelectorAll('input[type="file"][data-fill]').forEach(function (input) {
    input.addEventListener('change', function () {
      var target = document.getElementById(input.getAttribute('data-fill'));
      var note = document.getElementById(input.getAttribute('data-note'));
      var file = input.files && input.files[0];
      if (!file || !target) return;
      if (file.size > 5 * 1024 * 1024) { if (note) note.textContent = 'That file is over 5 MB, the import limit.'; input.value = ''; return; }
      var reader = new FileReader();
      reader.onload = function () { target.value = String(reader.result || ''); if (note) note.textContent = 'Loaded ' + file.name + '. Check it below, then import.'; };
      reader.onerror = function () { if (note) note.textContent = 'Could not read that file.'; };
      reader.readAsText(file);
    });
  });

  // Copies a prompt (the textarea's current text, including unsaved edits) to the clipboard.
  document.querySelectorAll('[data-copy]').forEach(function (button) {
    var label = button.textContent;
    button.addEventListener('click', function () {
      var target = document.querySelector(button.getAttribute('data-copy'));
      if (!target) return;
      var done = function (ok) {
        button.textContent = ok ? 'Copied' : 'Select and copy manually';
        setTimeout(function () { button.textContent = label; }, 2000);
      };
      var fallback = function () {
        target.select();
        try { done(document.execCommand('copy')); } catch (e) { done(false); }
        button.focus();
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(target.value).then(function () { done(true); }, fallback);
      } else {
        fallback();
      }
    });
  });

  // Choosing a key saves at once; the button stays for keyboards and no-script browsers.
  document.querySelectorAll('form[data-autosubmit]').forEach(function (form) {
    form.addEventListener('change', function (e) {
      if (e.target && e.target.type === 'radio') form.requestSubmit();
    });
  });

  // Model suggestions follow the chosen provider.
  document.querySelectorAll('select[data-model-list]').forEach(function (select) {
    var input = document.getElementById(select.getAttribute('data-model-list'));
    var form = select.form;
    var sync = function () {
      if (input) { input.setAttribute('list', 'models-' + select.value); }
      if (form) form.querySelectorAll('[data-for-provider]').forEach(function (el) {
        el.hidden = el.getAttribute('data-for-provider') !== select.value;
      });
    };
    select.addEventListener('change', function () { sync(); if (input) input.value = ''; });
    sync();
  });

  // Asks before consequential actions (emergency stop, rejecting content, cancelling).
  document.querySelectorAll('form[data-confirm]').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      if (!window.confirm(form.getAttribute('data-confirm'))) e.preventDefault();
    });
  });
})();
`;
