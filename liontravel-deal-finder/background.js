// Service worker: holds the scan state and tells the scanning tab where to go
// next. The tab itself (content.js) reads each results page and navigates.
importScripts('lib/core.js');
const C = globalThis.DealCore;

const DEFAULT_CONFIG = {
  template: C.DEFAULT_URL,
  from: '2027-03-01',
  to: '2027-03-31',
  minDays: 5,
  maxDays: 5,
  weekdays: [],
  latestReturn: '2027-06-30',
  keywords: '買一送一, 買1送1',
  maxPrice: 0,
  scope: '',
  delaySec: 3,
  maxWaitSec: 25,
  stopOnMatch: true,
  loop: false,
};

// ---------------------------------------------------------------- state ----
let chain = Promise.resolve();
// Serialize state changes: messages from the tab and the popup can overlap.
function locked(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function getScan() {
  const { scan } = await chrome.storage.local.get('scan');
  return scan || null;
}
const setScan = (scan) => chrome.storage.local.set({ scan });

async function getConfig() {
  const { config } = await chrome.storage.local.get('config');
  return { ...DEFAULT_CONFIG, ...(config || {}) };
}

function rulesOf(config) {
  return {
    keywords: C.splitKeywords(config.keywords),
    maxPrice: Number(config.maxPrice) || 0,
    scope: String(config.scope || '').trim(),
  };
}

function badge(scan) {
  let text = '';
  let color = '#4b5bdc';
  if (scan && scan.matches > 0) {
    text = String(scan.matches);
    color = '#1a9e55';
  } else if (scan && scan.running) {
    text = `${Math.min(scan.idx + 1, scan.plans.length)}`;
  }
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}

function notify(id, title, message) {
  chrome.notifications
    .create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority: 2, requireInteraction: true })
    .catch(() => {});
}

async function focusTab(tabId) {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    /* tab is gone */
  }
}

// ---------------------------------------------------------------- scan -----
async function start(config) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  await chrome.storage.local.set({ config: cfg });
  const built = C.buildPlans(cfg);
  if (!built.ok) return { ok: false, error: built.error };

  const prev = await getScan();
  const plans = built.plans.map((p) => ({ ...p, status: 'pending', note: '', minPrice: null }));
  let tabId = null;
  // Reuse the previous scanning tab if it is still open.
  if (prev && prev.tabId != null) {
    try {
      await chrome.tabs.get(prev.tabId);
      tabId = prev.tabId;
    } catch {
      tabId = null;
    }
  }
  const scan = {
    running: true,
    tabId,
    idx: 0,
    pass: 1,
    matches: 0,
    plans,
    rules: rulesOf(cfg),
    delayMs: Math.max(0, Number(cfg.delaySec) || 0) * 1000,
    maxWaitMs: Math.max(5, Number(cfg.maxWaitSec) || 25) * 1000,
    stopOnMatch: !!cfg.stopOnMatch,
    loop: !!cfg.loop,
    startedAt: Date.now(),
    navAt: Date.now(),
    finishedAt: 0,
    message: '',
  };
  if (tabId != null) {
    await setScan(scan);
    await chrome.tabs.update(tabId, { url: plans[0].url, active: true });
  } else {
    const tab = await chrome.tabs.create({ url: plans[0].url, active: true });
    scan.tabId = tab.id;
    await setScan(scan);
  }
  badge(scan);
  return { ok: true, total: plans.length };
}

async function stop(message = '已停止') {
  const scan = await getScan();
  if (!scan) return { ok: true };
  scan.running = false;
  scan.finishedAt = Date.now();
  scan.message = message;
  await setScan(scan);
  badge(scan);
  return { ok: true };
}

function taskFor(scan) {
  const plan = scan.plans[scan.idx];
  return {
    idx: scan.idx,
    total: scan.plans.length,
    pass: scan.pass,
    plan,
    label: C.planLabel(plan),
    rules: scan.rules,
    maxWaitMs: scan.maxWaitMs,
    matches: scan.matches,
  };
}

// Content script on a results page asks whether it should check this page.
async function hello(tabId, url) {
  const scan = await getScan();
  if (!scan || !scan.running || scan.tabId !== tabId) return { task: null };
  const plan = scan.plans[scan.idx];
  // The person browsed somewhere else in the scanning tab: pause instead of
  // dragging them back.
  const expected = C.urlMatchesPlan(url, plan) || Date.now() - scan.navAt < 20000;
  if (!expected) {
    scan.running = false;
    scan.message = '分頁被手動切換到別的頁面，已暫停';
    await setScan(scan);
    badge(scan);
    return { task: null };
  }
  return { task: taskFor(scan) };
}

// Picks the next plan and returns what the tab should do.
function advance(scan) {
  scan.idx++;
  if (scan.idx >= scan.plans.length) {
    if (scan.loop && scan.matches === 0) {
      scan.idx = 0;
      scan.pass++;
      for (const p of scan.plans) p.status = 'pending';
    } else {
      scan.running = false;
      scan.finishedAt = Date.now();
      scan.message = scan.matches ? `掃描完成，找到 ${scan.matches} 組` : '掃描完成，沒有找到符合的日期';
      if (!scan.matches) notify('done', '雄獅優惠日期搜尋：掃描完成', `${scan.plans.length} 組日期都沒有符合條件`);
      return { action: 'done', message: scan.message };
    }
  }
  scan.navAt = Date.now();
  // A little jitter so the requests do not look like a metronome.
  const delayMs = Math.round(scan.delayMs * (1 + Math.random() * 0.4));
  return { action: 'next', url: scan.plans[scan.idx].url, delayMs, next: taskFor(scan) };
}

async function result(tabId, msg) {
  const scan = await getScan();
  if (!scan || !scan.running || scan.tabId !== tabId || msg.idx !== scan.idx) return { action: 'ignore' };
  const plan = scan.plans[scan.idx];
  const r = msg.result || {};
  plan.status = r.matched ? 'match' : r.timedOut ? 'timeout' : 'none';
  plan.note = r.matched ? r.reasons.join('；') : r.timedOut ? '等待逾時' : r.state === 'empty' ? '查無航班' : '';
  plan.minPrice = r.minPrice ?? null;
  plan.pass = scan.pass;

  let reply;
  if (r.matched) {
    scan.matches++;
    notify(`match-${scan.idx}`, `找到了！${C.planLabel(plan)}`, plan.note);
    await focusTab(tabId);
    if (scan.stopOnMatch) {
      scan.running = false;
      scan.finishedAt = Date.now();
      scan.message = `找到符合的日期：${C.planLabel(plan)}`;
      reply = { action: 'locate', message: scan.message, canContinue: scan.idx + 1 < scan.plans.length };
    } else {
      reply = advance(scan);
    }
  } else {
    reply = advance(scan);
  }
  await setScan(scan);
  badge(scan);
  return reply;
}

// "繼續找下一個" from the overlay after a hit.
async function resume(tabId) {
  const scan = await getScan();
  if (!scan || scan.tabId !== tabId) return { action: 'ignore' };
  scan.running = true;
  scan.message = '';
  const reply = advance(scan);
  await setScan(scan);
  badge(scan);
  return reply;
}

// ------------------------------------------------------------ messages -----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab ? sender.tab.id : null;
  const handlers = {
    hello: () => hello(tabId, msg.url),
    result: () => result(tabId, msg),
    resume: () => resume(tabId),
    start: () => start(msg.config),
    stop: () => stop(msg.message),
    getState: async () => ({ scan: await getScan(), config: await getConfig(), defaults: DEFAULT_CONFIG }),
    saveConfig: async () => {
      await chrome.storage.local.set({ config: { ...DEFAULT_CONFIG, ...msg.config } });
      return { ok: true };
    },
    clear: async () => {
      await chrome.storage.local.remove('scan');
      badge(null);
      return { ok: true };
    },
    focusScanTab: async () => {
      const scan = await getScan();
      if (scan && scan.tabId != null) await focusTab(scan.tabId);
      return { ok: true };
    },
  };
  const h = handlers[msg && msg.type];
  if (!h) return false;
  locked(h).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  locked(async () => {
    const scan = await getScan();
    if (scan && scan.tabId === tabId && scan.running) await stop('搜尋分頁被關閉，已停止');
  });
});

chrome.notifications.onClicked.addListener((id) => {
  locked(async () => {
    const scan = await getScan();
    if (scan && scan.tabId != null) await focusTab(scan.tabId);
    chrome.notifications.clear(id);
  });
});

chrome.runtime.onStartup.addListener(() => {
  // A scan cannot survive a browser restart (its tab is gone).
  locked(async () => {
    const scan = await getScan();
    if (scan && scan.running) await stop('瀏覽器重新啟動，已停止');
  });
});
