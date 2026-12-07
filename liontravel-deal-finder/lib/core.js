// Pure logic shared by the popup, the service worker and the content script.
// No Chrome APIs here so it can be tested with plain node.
//
// Loaded as a classic script (popup <script>, importScripts, content_scripts),
// so it attaches to globalThis instead of using ES exports.
(function (root) {
  'use strict';

  const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  const DEFAULT_URL =
    'https://flight.liontravel.com/search?DepCity1=TPE&Depart1=&ArrCity1=TYO&Arrive1=&DepCountry1=TW&ArrCountry1=JP' +
    '&PreferAirlines=JX&SeekLcc=0&DepDate1=2027-03-07&DepDate2=2027-03-11&DepCity2=TYO&Depart2=&ArrCity2=TPE&Arrive2=' +
    '&DepCountry2=JP&ArrCountry2=TW&Rtow=1&ClsType=1&Adt=2&Chd=0&Inf=0&Cd=0&NoTrans=T&fr=ev58877C0301C0201M03';
  const MAX_PLANS = 600;

  // ------------------------------------------------------------- dates ----
  const ISO = /^\d{4}-\d{2}-\d{2}$/;

  function isIsoDate(s) {
    if (!ISO.test(s || '')) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }

  function addDays(iso, n) {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  function diffDays(a, b) {
    return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  }

  function weekday(iso) {
    return new Date(`${iso}T00:00:00Z`).getUTCDay();
  }

  // "3/7(日)"
  function shortDate(iso) {
    const [, m, d] = iso.split('-').map(Number);
    return `${m}/${d}(${WEEKDAYS[weekday(iso)]})`;
  }

  // ------------------------------------------------------- search URL ----
  // Reads the activity link. Everything except the dates is kept as-is, so
  // the event code (fr=...), airline, cabin and passenger count stay intact.
  function parseTemplate(url) {
    let u;
    try {
      u = new URL(String(url || '').trim());
    } catch {
      return { ok: false, error: '網址格式不正確' };
    }
    if (!/(^|\.)liontravel\.com$/i.test(u.hostname)) {
      return { ok: false, error: '請貼上雄獅機票（flight.liontravel.com）的搜尋網址' };
    }
    const p = u.searchParams;
    const dep = p.get('DepDate1') || '';
    const ret = p.get('DepDate2') || '';
    const roundTrip = p.get('Rtow') === '1' || (p.has('DepDate2') && p.get('Rtow') !== '0');
    const days = roundTrip && isIsoDate(dep) && isIsoDate(ret) ? diffDays(dep, ret) + 1 : null;
    return {
      ok: true,
      url: u.toString(),
      roundTrip,
      dep: isIsoDate(dep) ? dep : '',
      ret: isIsoDate(ret) ? ret : '',
      days: days && days > 0 ? days : null,
      from: p.get('DepCity1') || '',
      to: p.get('ArrCity1') || '',
      airline: p.get('PreferAirlines') || '',
      adults: Number(p.get('Adt') || 0),
    };
  }

  function buildUrl(template, dep, ret) {
    const u = new URL(template);
    u.searchParams.set('DepDate1', dep);
    if (ret) u.searchParams.set('DepDate2', ret);
    return u.toString();
  }

  // Every (departure, return) pair in the range.
  //   cfg.from / cfg.to      first and last departure date (inclusive)
  //   cfg.minDays / maxDays  trip length in 天 (5 天 = 3/7 → 3/11)
  //   cfg.weekdays           allowed departure weekdays, 0 = Sunday; empty = all
  //   cfg.latestReturn       optional last allowed return date
  function buildPlans(cfg) {
    const t = parseTemplate(cfg.template);
    if (!t.ok) return { ok: false, error: t.error, plans: [] };
    if (!isIsoDate(cfg.from) || !isIsoDate(cfg.to)) return { ok: false, error: '請填出發日期區間', plans: [] };
    if (cfg.to < cfg.from) return { ok: false, error: '出發日期區間的結束日早於開始日', plans: [] };
    let minDays = Math.floor(Number(cfg.minDays) || 0);
    let maxDays = Math.floor(Number(cfg.maxDays) || minDays);
    if (t.roundTrip) {
      if (minDays < 2) return { ok: false, error: '來回行程天數至少 2 天', plans: [] };
      if (maxDays < minDays) [minDays, maxDays] = [maxDays, minDays];
      if (minDays < 2) return { ok: false, error: '來回行程天數至少 2 天', plans: [] };
    }
    const wd = Array.isArray(cfg.weekdays) && cfg.weekdays.length ? new Set(cfg.weekdays.map(Number)) : null;
    const latest = isIsoDate(cfg.latestReturn) ? cfg.latestReturn : '';

    const plans = [];
    for (let dep = cfg.from; dep <= cfg.to; dep = addDays(dep, 1)) {
      if (wd && !wd.has(weekday(dep))) continue;
      if (!t.roundTrip) {
        plans.push({ dep, ret: '', days: 0, url: buildUrl(t.url, dep, '') });
      } else {
        for (let days = minDays; days <= maxDays; days++) {
          const ret = addDays(dep, days - 1);
          if (latest && ret > latest) continue;
          plans.push({ dep, ret, days, url: buildUrl(t.url, dep, ret) });
        }
      }
      if (plans.length > MAX_PLANS) {
        return { ok: false, error: `組合太多（超過 ${MAX_PLANS} 組），請縮小日期區間或天數範圍`, plans: [] };
      }
    }
    if (!plans.length) return { ok: false, error: '這個條件下沒有任何日期組合', plans: [] };
    return { ok: true, plans, roundTrip: t.roundTrip };
  }

  function planLabel(p) {
    if (!p.ret) return `${shortDate(p.dep)} 單程`;
    return `${shortDate(p.dep)} → ${shortDate(p.ret)}　${p.days}天${p.days - 1}夜`;
  }

  // ----------------------------------------------------- page matching ----
  function splitKeywords(s) {
    return String(s || '')
      .split(/[,，、\n]/)
      .map((k) => k.trim())
      .filter(Boolean);
  }

  // Ticket prices shown on the page: "NT$12,345", "TWD 12,345", "$12,345",
  // "12,345元". Small numbers (flight numbers, minutes) are ignored.
  function extractPrices(text) {
    const out = [];
    const re = /(?:NT\$|NTD|TWD|\$)\s*([\d,]{3,9})|([\d,]{4,9})\s*元/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
      const n = Number((m[1] || m[2]).replace(/,/g, ''));
      if (n >= 500 && n <= 3000000) out.push(n);
    }
    return out;
  }

  function normalize(s) {
    return String(s || '').replace(/\s+/g, '').toLowerCase();
  }

  // Decide whether a results page is a hit.
  //   rules.keywords   any of these appearing in the results counts
  //   rules.maxPrice   any ticket price at or below this counts
  function evaluate(text, rules) {
    const body = normalize(text);
    const keywords = (rules.keywords || []).filter(Boolean);
    const hits = keywords.filter((k) => body.includes(normalize(k)));
    const prices = extractPrices(text);
    const minPrice = prices.length ? Math.min(...prices) : null;
    const maxPrice = Number(rules.maxPrice) || 0;
    const priceHit = maxPrice > 0 && minPrice !== null && minPrice <= maxPrice;
    const reasons = [];
    if (hits.length) reasons.push(`出現「${hits.join('、')}」`);
    if (priceHit) reasons.push(`最低 $${minPrice.toLocaleString('en-US')} ≤ $${maxPrice.toLocaleString('en-US')}`);
    return { matched: reasons.length > 0, reasons, hits, minPrice };
  }

  // Words that mean the search is still running, or finished empty.
  const LOADING_WORDS = ['搜尋中', '查詢中', '載入中', '請稍候', '資料讀取中', 'loading'];
  const EMPTY_WORDS = ['查無', '沒有符合', '無符合', '無可售', '找不到'];

  function pageState(text) {
    const t = normalize(text);
    if (LOADING_WORDS.some((w) => t.includes(normalize(w)))) return 'loading';
    if (EMPTY_WORDS.some((w) => t.includes(normalize(w)))) return 'empty';
    return 'ready';
  }

  // Matches the page URL to a plan by its dates; the site may reorder or
  // add parameters, so the full URL is not compared.
  function urlMatchesPlan(url, plan) {
    try {
      const p = new URL(url).searchParams;
      return p.get('DepDate1') === plan.dep && (!plan.ret || p.get('DepDate2') === plan.ret);
    } catch {
      return false;
    }
  }

  const api = {
    WEEKDAYS,
    DEFAULT_URL,
    MAX_PLANS,
    isIsoDate,
    addDays,
    diffDays,
    weekday,
    shortDate,
    parseTemplate,
    buildUrl,
    buildPlans,
    planLabel,
    splitKeywords,
    extractPrices,
    evaluate,
    pageState,
    urlMatchesPlan,
  };
  root.DealCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
