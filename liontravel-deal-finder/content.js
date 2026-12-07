// Runs on flight.liontravel.com. When this tab is the scanning tab, it waits
// for the search results to finish loading, checks them, reports to the
// service worker, then either jumps to the next date pair or highlights the
// hit ("立即定位").
(function () {
  'use strict';
  if (window.__ldfLoaded) return;
  window.__ldfLoaded = true;
  const C = globalThis.DealCore;

  const POLL_MS = 600;
  const MIN_WAIT_MS = 1500; // results never render faster than this
  const SETTLE_MS = 3000; // no-hit verdict needs the page to stop changing
  const EXCLUDE =
    'header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], script, style, noscript, template, #ldf-host';

  const send = (msg) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => resolve(chrome.runtime.lastError ? null : r));
      } catch {
        resolve(null); // extension reloaded
      }
    });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------- page text ----
  // Visible text of the results, leaving out the site header/footer (which
  // may advertise the promotion on every page) and our own panel.
  function textNodes(scope) {
    const roots = scope ? [...document.querySelectorAll(scope)] : [document.body];
    const seen = new WeakMap();
    const ok = (el) => {
      if (seen.has(el)) return seen.get(el);
      const v = !el.closest(EXCLUDE) && (!el.checkVisibility || el.checkVisibility());
      seen.set(el, v);
      return v;
    };
    const nodes = [];
    for (const root of roots) {
      if (!root) continue;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) =>
          n.nodeValue.trim() && n.parentElement && ok(n.parentElement) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
      });
      for (let n = w.nextNode(); n; n = w.nextNode()) nodes.push(n);
    }
    return nodes;
  }

  function readPage(rules) {
    const nodes = textNodes(rules.scope);
    // Join per element so "買一" + "送一" split across spans still matches.
    const text = nodes.map((n) => n.nodeValue).join(' ');
    return { nodes, text };
  }

  // Waits until the page shows a hit, finishes empty, settles or times out.
  async function waitForVerdict(rules, maxWaitMs, onTick) {
    const t0 = Date.now();
    let lastLen = -1;
    let stableSince = Date.now();
    for (;;) {
      await sleep(POLL_MS);
      const { text } = readPage(rules);
      const elapsed = Date.now() - t0;
      const ev = C.evaluate(text, rules);
      const state = C.pageState(text);
      if (text.length !== lastLen) {
        lastLen = text.length;
        stableSince = Date.now();
      }
      const stableFor = Date.now() - stableSince;
      if (onTick) onTick(elapsed);
      if (ev.matched && elapsed >= MIN_WAIT_MS) return { ...ev, state };
      if (elapsed >= MIN_WAIT_MS && state === 'empty' && stableFor >= 1000) return { ...ev, state };
      // A finished results list always shows fares; without any, the list is
      // probably still behind a spinner, so keep waiting.
      if (elapsed >= MIN_WAIT_MS && state === 'ready' && stableFor >= SETTLE_MS && ev.minPrice != null) return { ...ev, state };
      if (elapsed >= maxWaitMs) return { ...ev, state, timedOut: true };
    }
  }

  // ------------------------------------------------------------ locate ----
  let marked = [];
  function clearMarks() {
    for (const el of marked) {
      el.style.outline = el.dataset.ldfOutline || '';
      el.style.boxShadow = el.dataset.ldfShadow || '';
      delete el.dataset.ldfOutline;
      delete el.dataset.ldfShadow;
    }
    marked = [];
  }

  // The flight card around a text hit: climb until the box is card-sized.
  function cardOf(el) {
    let cur = el;
    for (let i = 0; i < 8 && cur.parentElement && cur.parentElement !== document.body; i++) {
      const r = cur.getBoundingClientRect();
      if (r.height >= 90 && r.width >= 240) break;
      cur = cur.parentElement;
    }
    return cur;
  }

  function locate(rules, ev) {
    clearMarks();
    const { nodes } = readPage(rules);
    const norm = (t) => t.replace(/\s+/g, '').toLowerCase();
    const kws = (rules.keywords || []).map(norm).filter(Boolean);
    // A keyword may be split over a few neighbouring text nodes
    // ("<span>買一</span><span>送一</span>"): join up to 6 in a row and mark
    // their common ancestor.
    let hits = [];
    for (let i = 0; i < nodes.length && kws.length; i++) {
      let acc = '';
      for (let j = i; j < Math.min(nodes.length, i + 6); j++) {
        acc += norm(nodes[j].nodeValue);
        if (kws.some((k) => acc.includes(k))) {
          // Drop leading nodes the keyword does not need.
          let a = i;
          const fits = (from) => {
            let t = '';
            for (let x = from; x <= j; x++) t += norm(nodes[x].nodeValue);
            return kws.some((k) => t.includes(k));
          };
          while (a < j && fits(a + 1)) a++;
          let anc = nodes[a].parentElement;
          while (anc && !anc.contains(nodes[j])) anc = anc.parentElement;
          if (anc) hits.push({ parentElement: anc });
          i = j;
          break;
        }
      }
    }
    if (!hits.length && ev && ev.minPrice != null) {
      hits = nodes.filter((n) => C.extractPrices(n.nodeValue).includes(ev.minPrice));
    }
    if (!hits.length) return 0;
    const cards = [...new Set(hits.map((n) => cardOf(n.parentElement)))].slice(0, 20);
    for (const el of cards) {
      el.dataset.ldfOutline = el.style.outline;
      el.dataset.ldfShadow = el.style.boxShadow;
      el.style.outline = '3px solid #1a9e55';
      el.style.boxShadow = '0 0 0 6px rgba(26,158,85,.25)';
      marked.push(el);
    }
    cards[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
    return cards.length;
  }

  // ------------------------------------------------------------- panel ----
  let panel = null;
  function ui() {
    if (panel) return panel;
    const host = document.createElement('div');
    host.id = 'ldf-host';
    host.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      .box{font:14px/1.5 -apple-system,"Microsoft JhengHei","PingFang TC",sans-serif;background:#fff;color:#222;
        border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.25);padding:12px 14px;width:320px;border-top:5px solid #4b5bdc}
      .box.hit{border-top-color:#1a9e55}.box.done{border-top-color:#999}
      .t{font-weight:700;margin-bottom:4px}.l{font-size:15px;margin:2px 0}.m{color:#555;font-size:13px}
      .bar{height:4px;background:#eee;border-radius:2px;margin:8px 0;overflow:hidden}.bar i{display:block;height:100%;background:#4b5bdc;width:0}
      .row{display:flex;gap:6px;margin-top:8px}button{flex:1;border:0;border-radius:8px;padding:7px 8px;font:inherit;cursor:pointer;background:#eef;color:#334}
      button.go{background:#1a9e55;color:#fff}button[hidden]{display:none}
    </style>
    <div class="box"><div class="t"></div><div class="l"></div><div class="m"></div><div class="bar"><i></i></div>
    <div class="row"><button class="go" data-a="resume" hidden>繼續找下一個</button><button data-a="relocate" hidden>再定位一次</button><button data-a="stop">停止</button><button data-a="close" hidden>關閉</button></div></div>`;
    document.documentElement.appendChild(host);
    const $ = (s) => root.querySelector(s);
    panel = { host, box: $('.box'), t: $('.t'), l: $('.l'), m: $('.m'), bar: $('.bar i'), root };
    root.addEventListener('click', (e) => {
      const a = e.target && e.target.dataset && e.target.dataset.a;
      if (a && handlers[a]) handlers[a]();
    });
    return panel;
  }

  function show({ cls = '', title, line = '', msg = '', progress = null, buttons = ['stop'] }) {
    const p = ui();
    p.box.className = `box ${cls}`;
    p.t.textContent = title;
    p.l.textContent = line;
    p.m.textContent = msg;
    p.bar.parentElement.style.display = progress == null ? 'none' : '';
    if (progress != null) p.bar.style.width = `${Math.round(progress * 100)}%`;
    for (const b of p.root.querySelectorAll('button')) b.hidden = !buttons.includes(b.dataset.a);
  }

  let current = null; // { task, ev }
  const handlers = {
    stop: async () => {
      stopped = true;
      await send({ type: 'stop' });
      show({ cls: 'done', title: '已停止搜尋', line: current ? current.task.label : '', buttons: ['close'] });
    },
    close: () => {
      clearMarks();
      if (panel) panel.host.remove();
      panel = null;
    },
    relocate: () => current && locate(current.task.rules, current.ev),
    resume: async () => {
      clearMarks();
      const r = await send({ type: 'resume' });
      follow(r);
    },
  };

  let stopped = false;
  function follow(r) {
    if (!r || r.action === 'ignore') return;
    if (r.action === 'done') {
      show({ cls: 'done', title: '掃描完成', msg: r.message, buttons: ['close'] });
      return;
    }
    if (r.action === 'next') {
      const n = r.next;
      show({
        title: `下一組（${n.idx + 1}/${n.total}）${n.pass > 1 ? `・第 ${n.pass} 輪` : ''}`,
        line: n.label,
        msg: `${Math.round(r.delayMs / 100) / 10} 秒後搜尋…`,
        progress: n.idx / n.total,
      });
      setTimeout(() => {
        if (!stopped) location.href = r.url;
      }, r.delayMs);
    }
  }

  // -------------------------------------------------------------- scan ----
  async function run() {
    const r = await send({ type: 'hello', url: location.href });
    const task = r && r.task;
    if (!task) return;
    const head = `搜尋中（${task.idx + 1}/${task.total}）${task.pass > 1 ? `・第 ${task.pass} 輪` : ''}`;
    show({ title: head, line: task.label, msg: '等待搜尋結果…', progress: task.idx / task.total });
    const ev = await waitForVerdict(task.rules, task.maxWaitMs, (ms) => {
      if (!stopped) show({ title: head, line: task.label, msg: `等待搜尋結果… ${Math.floor(ms / 1000)} 秒`, progress: task.idx / task.total });
    });
    if (stopped) return;
    current = { task, ev };
    const reply = await send({ type: 'result', idx: task.idx, result: ev });
    if (!reply) return;
    if (reply.action === 'locate') {
      const n = locate(task.rules, ev);
      show({
        cls: 'hit',
        title: '找到符合的日期！',
        line: task.label,
        msg: `${ev.reasons.join('；')}${n ? '' : '（找不到可標示的位置，請自行往下看）'}`,
        buttons: reply.canContinue ? ['resume', 'relocate', 'close'] : ['relocate', 'close'],
      });
      return;
    }
    follow(reply);
  }

  // Popup's "檢查目前頁面".
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'probe') return false;
    const { text } = readPage(msg.rules);
    const ev = C.evaluate(text, msg.rules);
    const n = ev.matched ? locate(msg.rules, ev) : 0;
    sendResponse({ ...ev, state: C.pageState(text), located: n, textLength: text.length });
    return false;
  });

  run();
})();
