const C = globalThis.DealCore;
const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

const FIELDS = ['template', 'from', 'to', 'minDays', 'maxDays', 'latestReturn', 'keywords', 'maxPrice', 'delaySec', 'maxWaitSec', 'scope'];
const CHECKS = ['stopOnMatch', 'loop'];
let defaults = {};
let lastScan = null;

// --------------------------------------------------------------- form ----
function renderWeekdays(selected) {
  const box = $('weekdays');
  box.innerHTML = '';
  C.WEEKDAYS.forEach((w, i) => {
    const l = document.createElement('label');
    l.innerHTML = `<input type="checkbox" value="${i}"><span>${w}</span>`;
    l.querySelector('input').checked = selected.includes(i);
    box.appendChild(l);
  });
}

function readForm() {
  const cfg = {};
  for (const f of FIELDS) cfg[f] = $(f).value.trim();
  for (const f of CHECKS) cfg[f] = $(f).checked;
  cfg.minDays = Number(cfg.minDays) || 0;
  cfg.maxDays = Number(cfg.maxDays) || cfg.minDays;
  cfg.maxPrice = Number(cfg.maxPrice) || 0;
  cfg.delaySec = Number(cfg.delaySec);
  cfg.maxWaitSec = Number(cfg.maxWaitSec) || 25;
  cfg.weekdays = [...$('weekdays').querySelectorAll('input:checked')].map((i) => Number(i.value));
  return cfg;
}

function fillForm(cfg) {
  for (const f of FIELDS) $(f).value = cfg[f] ?? '';
  for (const f of CHECKS) $(f).checked = !!cfg[f];
  renderWeekdays(cfg.weekdays || []);
}

function describeTemplate() {
  const t = C.parseTemplate($('template').value);
  const info = $('urlInfo');
  if (!t.ok) {
    info.textContent = t.error;
    info.className = 'hint bad';
    $('route').textContent = '';
    return t;
  }
  info.className = 'hint';
  const bits = [t.roundTrip ? '來回' : '單程'];
  if (t.airline) bits.push(`指定 ${t.airline}`);
  if (t.adults) bits.push(`${t.adults} 位大人`);
  if (t.dep) bits.push(`網址原本日期 ${C.shortDate(t.dep)}${t.ret ? ` → ${C.shortDate(t.ret)}` : ''}`);
  info.textContent = `${bits.join('・')}。搜尋時只換日期，其他條件（含活動代碼）不變。`;
  $('route').textContent = t.from && t.to ? `${t.from} ⇄ ${t.to}` : '';
  $('daysRow').style.display = t.roundTrip ? '' : 'none';
  $('daysHint').style.display = t.roundTrip ? '' : 'none';
  return t;
}

function refreshEstimate() {
  const cfg = readForm();
  const built = C.buildPlans(cfg);
  const err = $('error');
  if (!built.ok) {
    $('estimate').textContent = '';
    err.textContent = built.error;
    err.hidden = false;
    return built;
  }
  err.hidden = true;
  const n = built.plans.length;
  const perSearch = (Number(cfg.delaySec) || 0) * 1.2 + 8; // ~8s for the results to load
  const mins = Math.max(1, Math.round((n * perSearch) / 60));
  $('estimate').textContent = `共 ${n} 組日期，全部掃完約 ${mins} 分鐘（找到就會提早停）。`;
  return built;
}

let saveTimer = 0;
function onEdit() {
  describeTemplate();
  refreshEstimate();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => send({ type: 'saveConfig', config: readForm() }), 300);
}

// When a new activity link is pasted, take its dates as the starting point.
function onTemplatePasted() {
  const t = describeTemplate();
  if (t.ok && t.dep) {
    $('from').value = t.dep;
    if (!$('to').value || $('to').value < t.dep) $('to').value = C.addDays(t.dep, 30);
    if (t.days) {
      $('minDays').value = t.days;
      $('maxDays').value = t.days;
    }
  }
  onEdit();
}

// ------------------------------------------------------------- status ----
const ICON = { pending: '·', none: '✕', timeout: '⌛', match: '✔' };

function renderScan(scan) {
  lastScan = scan;
  const running = !!(scan && scan.running);
  $('start').hidden = running;
  $('stop').hidden = !running;
  $('status').hidden = !scan;
  if (!scan) return;

  const done = scan.plans.filter((p) => p.status !== 'pending').length;
  let text;
  if (running) text = `搜尋中 ${Math.min(scan.idx + 1, scan.plans.length)}/${scan.plans.length}${scan.pass > 1 ? `（第 ${scan.pass} 輪）` : ''}`;
  else text = scan.message || `已檢查 ${done}/${scan.plans.length}`;
  if (scan.matches) text += `｜找到 ${scan.matches} 組`;
  $('statusText').textContent = text;

  const list = $('list');
  list.innerHTML = '';
  scan.plans.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = p.status + (running && i === scan.idx ? ' current' : '');
    li.title = '點一下在新分頁開啟這組日期';
    const price = p.minPrice != null ? `$${p.minPrice.toLocaleString('en-US')}` : '';
    li.innerHTML = '<span class="s"></span><span class="d"></span><span class="n"></span>';
    li.querySelector('.s').textContent = running && i === scan.idx ? '▶' : ICON[p.status] || '·';
    li.querySelector('.d').textContent = C.planLabel(p);
    li.querySelector('.n').textContent = [p.note, price].filter(Boolean).join(' ');
    li.addEventListener('click', () => chrome.tabs.create({ url: p.url }));
    list.appendChild(li);
  });
  const focus = list.querySelector('li.match') || list.querySelector('li.current');
  if (focus) focus.scrollIntoView({ block: 'nearest' });
}

// -------------------------------------------------------------- init -----
async function init() {
  const st = await send({ type: 'getState' });
  defaults = st.defaults;
  fillForm(st.config);
  describeTemplate();
  refreshEstimate();
  renderScan(st.scan);

  for (const f of FIELDS) $(f).addEventListener('input', f === 'template' ? onTemplatePasted : onEdit);
  for (const f of CHECKS) $(f).addEventListener('change', onEdit);
  $('weekdays').addEventListener('change', onEdit);

  $('resetUrl').addEventListener('click', () => {
    $('template').value = defaults.template;
    onTemplatePasted();
  });

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!refreshEstimate().ok) return;
    $('start').disabled = true;
    const r = await send({ type: 'start', config: readForm() });
    $('start').disabled = false;
    if (!r.ok) {
      $('error').textContent = r.error;
      $('error').hidden = false;
    }
  });
  $('stop').addEventListener('click', () => send({ type: 'stop' }));
  $('clear').addEventListener('click', async () => {
    if (lastScan && lastScan.running) await send({ type: 'stop' });
    await send({ type: 'clear' });
  });
  $('gotoTab').addEventListener('click', () => send({ type: 'focusScanTab' }));

  $('probe').addEventListener('click', async () => {
    const cfg = readForm();
    const rules = { keywords: C.splitKeywords(cfg.keywords), maxPrice: cfg.maxPrice, scope: cfg.scope };
    const err = $('error');
    err.hidden = false;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !/^https:\/\/flight\.liontravel\.com\//.test(tab.url || '')) {
        err.textContent = '請先切到雄獅機票的搜尋結果頁，再按「檢查目前頁面」。';
        return;
      }
      const r = await chrome.tabs.sendMessage(tab.id, { type: 'probe', rules });
      const price = r.minPrice != null ? `，頁面最低價 $${r.minPrice.toLocaleString('en-US')}` : '，頁面上沒讀到票價';
      err.textContent = r.matched
        ? `✔ 符合：${r.reasons.join('；')}（已標示 ${r.located} 處）`
        : `✕ 目前頁面不符合條件${price}`;
      err.style.color = r.matched ? 'var(--ok)' : '';
    } catch {
      err.textContent = '讀不到這個分頁，請重新整理雄獅頁面後再試。';
    }
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.scan) renderScan(changes.scan.newValue || null);
  });
}

init();
