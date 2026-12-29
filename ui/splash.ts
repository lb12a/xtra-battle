// The loading screen. It shows what the server is really doing: every
// percentage and every line comes from /api/boot.
const box = document.getElementById('splash')!, $ = (s: string) => box.querySelector<HTMLElement>(s)!;
const segs = [...box.querySelectorAll('.seg')], wait = (ms: number) => new Promise((r) => setTimeout(r, ms)), born = performance.now();
let skip = false, fails = 0;
$('button').onclick = () => { skip = true; };

for (;;) {
  const b = await fetch('/api/boot', { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => null);
  if (!b) { if (++fails > 12) { box.classList.add('bad'); $('.what').textContent = 'The program does not respond. Please restart it.'; } await wait(400); continue; }
  fails = 0;
  if (b.theme) document.documentElement.dataset.theme = b.theme;
  if (b.lang) { localStorage.setItem('lang', b.lang); document.documentElement.lang = b.lang; }
  $('.what').textContent = b.error || b.what; $('.pct').textContent = `${Math.round(100 * b.p)}%`;
  $('.bar i').style.width = `${100 * b.p}%`;
  segs.forEach((s, i) => { s.classList.toggle('on', b.p >= (i + 1) / segs.length); s.classList.toggle('next', b.p < (i + 1) / segs.length && b.p >= i / segs.length); });
  if (b.error) { box.classList.add('bad'); break; }
  if (b.saved && !b.done && performance.now() - born > 2500) { $('button').textContent = b.skip; $('button').style.visibility = 'visible'; }
  if (b.done || (skip && b.saved)) {
    // The first look at the logo takes a moment; reloads skip it.
    const seen = sessionStorage.getItem('seen');
    if (!seen) await wait(Math.max(0, 1500 - (performance.now() - born)));
    sessionStorage.setItem('seen', '1');
    box.classList.add('ready');
    await import(new URL('app.js', location.href).href);
    if (!seen) await wait(1150);
    box.classList.add('go'); await wait(750); box.remove();
    break;
  }
  await wait(180);
}
export {};
