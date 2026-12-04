# Live-page NFR checks

Run on every **new state** while the screen is displayed, then set the state's `nfr_scanned` to true. Many screens
share one URL, so these checks can't wait until after exploration. Turn outcomes into findings with
`playbooks/nfr-rules.md` and append them to `output/<project>/nfr/findings.jsonl` with
`source` = `explore run-NNN` and `state` = the state ID.

Skip a cookie or storage finding if the same run already recorded the same `rule_id` with the same summary for the
same URL. Those repeat on every screen.

The snippets below are passed **inline** to `browser_evaluate` as the `function` argument, exactly as written. They
need no state ID or other edits (the state ID goes in the finding, not the snippet), so never copy them into script
files or change them with shell commands. These checks need no shell at all. They return only measurements,
selectors and key names. **Never return personal data values.**

## 1. Accessibility (axe-core)

Load axe once per page (it is gone after a full navigation):

```js
() => window.axe ? 'loaded' : new Promise((ok, fail) => {
  const s = document.createElement('script');
  s.src = 'https://cdnjs.cloudflare.com/ajax/libs/axe-core/4.10.2/axe.min.js';
  s.onload = () => ok('loaded'); s.onerror = () => fail(new Error('axe could not load (CSP or offline)'));
  document.head.appendChild(s);
})
```

Run it:

```js
async () => {
  const r = await axe.run(document, {runOnly: {type: 'tag', values: ['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa','best-practice']},
                                     resultTypes: ['violations', 'incomplete']});
  return {
    violations: r.violations.map(v => ({id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl,
      wcag: v.tags.filter(t => t.startsWith('wcag')), count: v.nodes.length,
      targets: v.nodes.slice(0, 10).map(n => n.target.join(' '))})),
    passes: r.passes.length,
    incomplete: r.incomplete.map(i => i.id)
  };
}
```

Save the returned JSON to `explore/run-NNN-.../evidence/<state>-axe.json` with the Write tool. If axe can't load,
record one `axe-error` finding (category `other`, minor) and continue.

## 2. Responsive layout

For each viewport `390x844` (mobile), `768x1024` (tablet), `1280x900` (desktop):
1. `browser_resize` to that size.
2. `browser_take_screenshot` (full page) → `<run folder>/evidence/<state>-<viewport>.png`.
3. Run the layout probe:

```js
() => {
  const w = window.innerWidth;
  const label = e => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') +
    (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
  const overflowing = [];
  for (const e of document.body.querySelectorAll('*')) {
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.right > w + 1 && getComputedStyle(e).position !== 'fixed') overflowing.push(label(e));
    if (overflowing.length >= 10) break;
  }
  const small = [];
  for (const e of document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [onclick]')) {
    const r = e.getBoundingClientRect(), s = getComputedStyle(e);
    if (!r.width || !r.height || s.visibility === 'hidden' || s.display === 'none') continue;
    if (e.tagName === 'A' && s.display === 'inline') continue;
    if (r.width < 24 || r.height < 24) small.push(label(e) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
  }
  return {scroll_width: document.documentElement.scrollWidth, inner_width: w, overflowing, small_targets: small.slice(0, 15)};
}
```

Finally `browser_resize` back to `1280x900`.

## 3. Cookies

If the Playwright MCP offers a cookie-listing tool (for example `browser_cookie_list`) or `browser_run_code`, use it
to get every cookie's `name, secure, httpOnly, sameSite`. With `browser_run_code` the code is
`async (page) => page.context().cookies()`. Never record cookie values.

Otherwise, fall back to `() => document.cookie.split(';').map(c => c.split('=')[0].trim()).filter(Boolean)`. That
returns names only, and HttpOnly cookies are invisible to it. In that case add `"method": "document.cookie"` to
`details` and don't fail anything on Secure/SameSite you can't see.

## 4. Personal data in browser storage

Run this and record only what it returns:

```js
() => {
  const L = '(?<![\\d.])(?<!\\d[ -])', R = '(?!\\d|\\.\\d|[ -]\\d)';
  const P = {
    email: /[\w.+-]+@[\w-]+\.[\w.]+/,
    pan: /\b[A-Z]{5}\d{4}[A-Z]\b/,
    aadhaar: new RegExp(L + '[2-9]\\d{3}[ -]?\\d{4}[ -]?\\d{4}' + R),
    indian_mobile: new RegExp(L + '[6-9]\\d{9}' + R),
    card_number: new RegExp(L + '\\d(?:[ -]?\\d){14,18}' + R, 'g'),
    jwt: /\beyJ[\w-]+\.[\w-]+\.[\w-]+/
  };
  const luhn = d => { let s = 0; [...d].reverse().forEach((c, i) => { let n = +c * (i % 2 ? 2 : 1); s += n > 9 ? n - 9 : n; }); return s % 10 === 0; };
  const found = {}, keys = [];
  for (const [area, st] of [['localStorage', localStorage], ['sessionStorage', sessionStorage]]) {
    for (let i = 0; i < st.length; i++) {
      const k = st.key(i), v = st.getItem(k) || ''; keys.push(area + '.' + k);
      for (const [kind, re] of Object.entries(P)) {
        const hit = kind === 'card_number' ? (v.match(re) || []).some(m => luhn(m.replace(/\D/g, ''))) : re.test(v);
        if (hit) (found[kind] ||= []).push(area + '.' + k);
      }
    }
  }
  return {keys, found};
}
```

`found` empty → one passed `pii-in-client-storage` finding. Otherwise use `nfr-rules.md`: JWT → `token-in-client-storage`, anything else → `pii-in-client-storage` listing kinds and keys.
