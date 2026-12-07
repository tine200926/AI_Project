// End-to-end test: loads the real extension into Chromium and serves a mock
// of the Lion Travel results page in place of flight.liontravel.com.
//
//   node tests/e2e.mjs [--screenshots <dir>]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const C = require('../lib/core.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shotsArg = process.argv.indexOf('--screenshots');
const SHOTS = shotsArg > 0 ? path.resolve(process.argv[shotsArg + 1]) : '';

// ------------------------------------------------------- mock results ----
// Header always advertises the promotion (must be ignored). Results appear
// after a spinner. 3/9 has no flights; 3/10 has a 買一送一 fare far down.
const PROMO_DAY = '2027-03-10';
const served = [];
function resultsPage(url) {
  const p = new URL(url).searchParams;
  const dep = p.get('DepDate1');
  served.push(`${dep}>${p.get('DepDate2')}`);
  const cards = [];
  if (dep !== '2027-03-09') {
    for (let i = 0; i < 12; i++) {
      const promo = dep === PROMO_DAY && i === 9;
      cards.push(`<div class="card" style="height:140px;width:600px;border:1px solid #ccc;margin:8px">
        <div class="row"><span>JX80${i}</span> <span>08:${10 + i} TPE → 12:${20 + i} NRT</span></div>
        ${promo ? '<div class="tag"><span>買一</span><span>送一</span></div>' : ''}
        <div class="price">TWD <b>${(15000 + i * 731).toLocaleString('en-US')}</b></div></div>`);
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>雄獅機票</title></head><body>
<header style="height:60px">雄獅旅遊｜星宇 1+1 玩很大 買一送一 活動開跑</header>
<main id="app"><div id="spin">航班搜尋中，請稍候…</div></main>
<script>
setTimeout(() => {
  document.getElementById('app').innerHTML = ${JSON.stringify(cards.length ? cards.join('') : '<p>查無符合條件的航班</p>')};
}, 1200);
</script></body></html>`;
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ldf-profile-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  viewport: { width: 1100, height: 760 },
  args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`],
});
await context.route('https://flight.liontravel.com/**', (route) =>
  route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: resultsPage(route.request().url()) }),
);

let failures = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
  }
}
async function until(fn, ms = 30000, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  await sw.evaluate(() => {
    globalThis.__notes = [];
    chrome.notifications.create = (id, opts) => {
      globalThis.__notes.push({ id, ...opts });
      return Promise.resolve(id);
    };
  });
  const notes = () => sw.evaluate(() => globalThis.__notes.map((n) => `${n.title} | ${n.message}`));

  const popup = await context.newPage();
  await popup.setViewportSize({ width: 400, height: 900 });
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  const msg = (m) => popup.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const scan = async () => (await popup.evaluate(() => chrome.storage.local.get('scan'))).scan;

  await step('popup shows the activity defaults', async () => {
    assert.equal(await popup.inputValue('#template'), C.DEFAULT_URL);
    assert.equal(await popup.inputValue('#keywords'), '買一送一, 買1送1');
    assert.match(await popup.textContent('#urlInfo'), /來回・指定 JX・2 位大人/);
    assert.match(await popup.textContent('#estimate'), /共 31 組日期/);
    if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, 'popup.png') });
  });

  await step('editing range updates the count', async () => {
    await popup.fill('#from', '2027-03-07');
    await popup.fill('#to', '2027-03-12');
    await popup.click('summary');
    await popup.fill('#delaySec', '0');
    assert.match(await popup.textContent('#estimate'), /共 6 組日期/);
    await popup.fill('#maxDays', '6');
    assert.match(await popup.textContent('#estimate'), /共 12 組日期/);
    await popup.fill('#maxDays', '5');
  });

  let tab;
  await step('scan skips non-promo dates and stops on the promo date', async () => {
    const pagesBefore = context.pages().length;
    const r = await msg({ type: 'start', config: { ...(await popup.evaluate(() => readForm())) } });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.total, 6);
    tab = await until(() => context.pages().length > pagesBefore && context.pages().at(-1), 5000, 'scan tab');
    const s = await until(async () => {
      const x = await scan();
      return x && !x.running && x;
    }, 60000, 'scan to stop');
    assert.deepEqual(s.plans.map((p) => p.status), ['none', 'none', 'none', 'match', 'pending', 'pending']);
    assert.equal(s.plans[2].note, '查無航班');
    assert.match(s.plans[3].note, /買一送一/);
    assert.equal(s.matches, 1);
    // Header promo text alone never counted as a hit.
    assert.deepEqual(served, ['2027-03-07>2027-03-11', '2027-03-08>2027-03-12', '2027-03-09>2027-03-13', '2027-03-10>2027-03-14']);
    assert.ok(tab.url().includes('DepDate1=2027-03-10') && tab.url().includes('fr=ev58877C0301C0201M03'));
    assert.match((await notes()).join('\n'), /找到了！3\/10\(三\) → 3\/14\(日\)/);
  });

  await step('the promo fare is highlighted and scrolled into view', async () => {
    const info = await until(
      () =>
        tab.evaluate(() => {
          const el = [...document.querySelectorAll('.card')].find((c) => c.style.outline.includes('3px'));
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.top < 0 || r.bottom > innerHeight) return null; // still scrolling
          return { text: el.innerText, top: r.top, scrollY: window.scrollY, h: innerHeight };
        }),
      5000,
      'highlight',
    ).catch(async (e) => {
      const dbg = await tab.evaluate(() => [...document.querySelectorAll('[data-ldf-outline]')].map((el) => `${el.tagName}.${el.className} ${el.getBoundingClientRect().top}`));
      throw new Error(`${e.message} marked=${JSON.stringify(dbg)} scrollY=${await tab.evaluate(() => scrollY)}`);
    });
    assert.match(info.text, /JX809/);
    assert.ok(info.scrollY > 0 && info.top >= 0 && info.top < info.h, JSON.stringify(info));
    const panel = await tab.evaluate(() => document.getElementById('ldf-host').shadowRoot.querySelector('.box').innerText);
    assert.match(panel, /找到符合的日期！/);
    assert.match(panel, /繼續找下一個/);
    if (SHOTS) await tab.screenshot({ path: path.join(SHOTS, 'found.png') });
  });

  await step('popup lists the results', async () => {
    await popup.reload();
    await popup.waitForSelector('#list li.match');
    assert.match(await popup.textContent('#statusText'), /找到符合的日期：3\/10/);
    assert.equal(await popup.locator('#list li').count(), 6);
    if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, 'popup-results.png') });
  });

  await step('繼續找下一個 finishes the remaining dates', async () => {
    await tab.evaluate(() => document.getElementById('ldf-host').shadowRoot.querySelector('[data-a="resume"]').click());
    const s = await until(async () => {
      const x = await scan();
      return x && !x.running && x.plans[5].status !== 'pending' && x;
    }, 30000, 'resume to finish');
    assert.deepEqual(s.plans.map((p) => p.status), ['none', 'none', 'none', 'match', 'none', 'none']);
    assert.match(s.message, /掃描完成，找到 1 組/);
  });

  await step('price rule: stops on the first page with a fare under the limit', async () => {
    served.length = 0;
    const r = await msg({
      type: 'start',
      config: { ...(await popup.evaluate(() => readForm())), keywords: '', maxPrice: 15000, from: '2027-03-09', to: '2027-03-12' },
    });
    assert.equal(r.ok, true, r.error);
    const s = await until(async () => {
      const x = await scan();
      return x && !x.running && x;
    }, 30000, 'price scan');
    assert.deepEqual(s.plans.map((p) => p.status), ['none', 'match', 'pending', 'pending']);
    assert.match(s.plans[1].note, /\$15,000 ≤ \$15,000/);
    assert.equal(context.pages().filter((p) => p.url().includes('liontravel')).length, 1, 'reuses the scan tab');
  });

  await step('manual browsing in the scan tab pauses the scan', async () => {
    served.length = 0;
    const r = await msg({ type: 'start', config: { ...(await popup.evaluate(() => readForm())), from: '2027-03-11', to: '2027-03-20' } });
    assert.equal(r.ok, true);
    await until(() => tab.url().includes('DepDate1=2027-03-11'), 10000, 'first page');
    await tab.waitForLoadState('load');
    await sw.evaluate(async () => {
      const { scan } = await chrome.storage.local.get('scan');
      scan.navAt = 0; // pretend the 20 s grace period is over
      await chrome.storage.local.set({ scan });
    });
    await tab.goto('https://flight.liontravel.com/search?DepDate1=2027-05-01&DepDate2=2027-05-05');
    const s = await until(async () => {
      const x = await scan();
      return x && !x.running && x;
    }, 10000, 'pause');
    assert.match(s.message, /手動切換/);
  });

  await step('檢查目前頁面 (probe) works on any results page', async () => {
    await tab.waitForSelector('.card');
    const res = await sw.evaluate(async () => {
      const [t] = await chrome.tabs.query({ url: 'https://flight.liontravel.com/*' });
      return chrome.tabs.sendMessage(t.id, { type: 'probe', rules: { keywords: ['JX803'], maxPrice: 0, scope: '' } });
    });
    assert.equal(res.matched, true);
    assert.equal(res.located, 1);
  });
} finally {
  await context.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} failing` : '\nall passed');
process.exit(failures ? 1 : 0);
