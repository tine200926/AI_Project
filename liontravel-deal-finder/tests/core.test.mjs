// node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const C = createRequire(import.meta.url)('../lib/core.js');

test('parseTemplate reads the activity link', () => {
  const t = C.parseTemplate(C.DEFAULT_URL);
  assert.equal(t.ok, true);
  assert.equal(t.roundTrip, true);
  assert.equal(t.dep, '2027-03-07');
  assert.equal(t.ret, '2027-03-11');
  assert.equal(t.days, 5);
  assert.equal(t.airline, 'JX');
  assert.equal(t.adults, 2);
  assert.equal(C.parseTemplate('https://example.com/?DepDate1=2027-01-01').ok, false);
  assert.equal(C.parseTemplate('not a url').ok, false);
});

test('buildUrl only changes the dates', () => {
  const u = new URL(C.buildUrl(C.DEFAULT_URL, '2027-04-01', '2027-04-05'));
  const orig = new URL(C.DEFAULT_URL);
  assert.equal(u.searchParams.get('DepDate1'), '2027-04-01');
  assert.equal(u.searchParams.get('DepDate2'), '2027-04-05');
  for (const [k, v] of orig.searchParams) if (!k.startsWith('DepDate')) assert.equal(u.searchParams.get(k), v, k);
  assert.equal(u.searchParams.get('fr'), 'ev58877C0301C0201M03');
  // Parameter order is kept.
  assert.deepEqual([...u.searchParams.keys()], [...orig.searchParams.keys()]);
});

test('buildPlans: date range × trip length', () => {
  const r = C.buildPlans({ template: C.DEFAULT_URL, from: '2027-03-07', to: '2027-03-09', minDays: 4, maxDays: 5 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.plans.map((p) => `${p.dep}>${p.ret}`), [
    '2027-03-07>2027-03-10', '2027-03-07>2027-03-11',
    '2027-03-08>2027-03-11', '2027-03-08>2027-03-12',
    '2027-03-09>2027-03-12', '2027-03-09>2027-03-13',
  ]);
  assert.equal(C.planLabel(r.plans[1]), '3/7(日) → 3/11(四)　5天4夜');
});

test('buildPlans: weekdays, latest return, month and year boundaries', () => {
  const r = C.buildPlans({ template: C.DEFAULT_URL, from: '2026-12-25', to: '2027-01-10', minDays: 5, maxDays: 5, weekdays: [5], latestReturn: '2027-01-12' });
  assert.deepEqual(r.plans.map((p) => `${p.dep}>${p.ret}`), ['2026-12-25>2026-12-29', '2027-01-01>2027-01-05', '2027-01-08>2027-01-12']);
  const leap = C.buildPlans({ template: C.DEFAULT_URL, from: '2028-02-27', to: '2028-02-27', minDays: 4 });
  assert.equal(leap.plans[0].ret, '2028-03-01');
});

test('buildPlans: errors', () => {
  assert.equal(C.buildPlans({ template: C.DEFAULT_URL, from: '2027-03-09', to: '2027-03-01', minDays: 5 }).ok, false);
  assert.equal(C.buildPlans({ template: C.DEFAULT_URL, from: '2027-03-01', to: '2027-03-09', minDays: 1 }).ok, false);
  assert.equal(C.buildPlans({ template: C.DEFAULT_URL, from: '2027-01-01', to: '2027-12-31', minDays: 2, maxDays: 10 }).ok, false);
  assert.equal(C.buildPlans({ template: C.DEFAULT_URL, from: '2027-03-01', to: '2027-03-02', minDays: 5, weekdays: [3] }).ok, false);
});

test('one-way links ignore trip length', () => {
  const ow = C.DEFAULT_URL.replace('Rtow=1', 'Rtow=0').replace('&DepDate2=2027-03-11', '');
  const r = C.buildPlans({ template: ow, from: '2027-03-01', to: '2027-03-03', minDays: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.plans.length, 3);
  assert.equal(r.plans[0].ret, '');
  assert.equal(new URL(r.plans[0].url).searchParams.get('DepDate1'), '2027-03-01');
});

test('extractPrices', () => {
  assert.deepEqual(C.extractPrices('TWD 12,345 / NT$ 9,876 / $8,000 / 7,500元 / JX800 / 2小時 / $12'), [12345, 9876, 8000, 7500]);
});

test('evaluate: keyword or price', () => {
  const rules = { keywords: ['買一送一'], maxPrice: 0 };
  assert.equal(C.evaluate('星宇 JX800 TWD 15,000', rules).matched, false);
  const hit = C.evaluate('星宇 JX800 買一 送一 TWD 15,000', rules); // split across spans
  assert.equal(hit.matched, true);
  assert.deepEqual(hit.hits, ['買一送一']);
  assert.equal(hit.minPrice, 15000);
  const p = C.evaluate('TWD 15,000 TWD 9,999', { keywords: [], maxPrice: 10000 });
  assert.equal(p.matched, true);
  assert.match(p.reasons[0], /9,999/);
});

test('pageState', () => {
  assert.equal(C.pageState('航班搜尋中，請稍候'), 'loading');
  assert.equal(C.pageState('查無符合條件的航班'), 'empty');
  assert.equal(C.pageState('JX800 TWD 15,000'), 'ready');
});

test('urlMatchesPlan', () => {
  const plan = { dep: '2027-04-01', ret: '2027-04-05' };
  assert.equal(C.urlMatchesPlan(C.buildUrl(C.DEFAULT_URL, '2027-04-01', '2027-04-05'), plan), true);
  assert.equal(C.urlMatchesPlan(C.DEFAULT_URL, plan), false);
});
