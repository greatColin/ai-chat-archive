const SVG_NS = 'http://www.w3.org/2000/svg';

const state = {
  timePreset: '30d',
  customFrom: '',
  customTo: '',
  granularity: 'auto',
  sources: new Set(),
  availableSources: [],
  selectedModel: null,
  overview: null,
  models: [],
  modelTrend: null,
  breakdown: [],
  pricing: null,
  pricingRows: [],
  pricingError: null,
  syncStatus: null,
  sort: { key: 'date', dir: 'desc' },
  loading: false,
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtInt(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function fmtCompact(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtCost(v) {
  if (v === null || v === undefined) return '未定价';
  const n = Number(v);
  if (n > 0 && n < 0.01) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(4)}`;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function localDateStr(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function timeRange() {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (state.timePreset === 'all') return { from: null, to: null };
  if (state.timePreset === 'custom') {
    return { from: state.customFrom || null, to: state.customTo || null };
  }
  if (state.timePreset === 'today') return { from: localDateStr(today), to: localDateStr(today) };
  const days = state.timePreset === '7d' ? 7 : 30;
  const start = new Date(today);
  start.setDate(start.getDate() - (days - 1));
  return { from: localDateStr(start), to: localDateStr(today) };
}

function buildParams(extra = {}) {
  const params = new URLSearchParams();
  const range = timeRange();
  if (range.from) params.set('from', range.from);
  if (range.to) params.set('to', range.to);
  if (state.sources.size > 0) params.set('sources', [...state.sources].join(','));
  if (state.granularity !== 'auto') params.set('granularity', state.granularity);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== null && v !== undefined && v !== '') params.set(k, v);
  }
  return params;
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

/* ------------------------------------------------------------------ */
/* Rendering: filters                                                  */
/* ------------------------------------------------------------------ */

function renderSourceChips() {
  const wrap = $('source-chips');
  const active = state.availableSources.filter((s) => s.sessions > 0 || s.hasUsage);
  const list = active.length > 0 ? active : state.availableSources;
  const parts = [];
  parts.push(`<button type="button" class="chip chip-all ${state.sources.size === 0 ? 'active' : ''}" data-source="">全部来源</button>`);
  for (const s of list) {
    const isActive = state.sources.has(s.id);
    parts.push(`<button type="button" class="chip ${isActive ? 'active' : ''}" data-source="${escapeHtml(s.id)}" title="${escapeHtml(s.label || s.id)}">${escapeHtml(s.id)}${s.sessions ? ` <span class="muted">${s.sessions}</span>` : ''}</button>`);
  }
  wrap.innerHTML = parts.join('');
}

function updateSegmented(containerId, attr, value) {
  for (const btn of $(containerId).querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset[attr] === value);
    btn.setAttribute('aria-checked', btn.dataset[attr] === value ? 'true' : 'false');
  }
}

function syncFilterUi() {
  updateSegmented('time-presets', 'preset', state.timePreset);
  updateSegmented('granularity', 'granularity', state.granularity);
  updateSegmented('trend-granularity', 'granularity', state.granularity);
  $('custom-range').hidden = state.timePreset !== 'custom';
  renderSourceChips();
}

/* ------------------------------------------------------------------ */
/* Rendering: stats                                                    */
/* ------------------------------------------------------------------ */

function renderStats() {
  const totals = state.overview?.totals;
  if (!totals) return;
  $('stat-tokens').textContent = fmtCompact(totals.tokens);
  $('stat-tokens').title = fmtInt(totals.tokens);
  $('stat-cost').textContent = fmtCost(totals.cost);
  $('stat-cost').title = fmtInt(totals.calls);
  $('stat-gross').textContent = fmtCost(totals.grossCost);
  $('stat-input').textContent = fmtCompact(totals.input);
  $('stat-input').title = fmtInt(totals.input);
  $('stat-output').textContent = fmtCompact(totals.output);
  $('stat-output').title = fmtInt(totals.output);
  $('stat-cache-read').textContent = fmtCompact(totals.cacheRead);
  $('stat-cache-read').title = fmtInt(totals.cacheRead);
  $('stat-cache-write').textContent = fmtCompact(totals.cacheWrite);
  $('stat-cache-write').title = fmtInt(totals.cacheWrite);
  $('stat-calls').textContent = fmtInt(totals.calls);
  $('stat-hit').textContent = totals.calls > 0 ? `${(totals.cacheHitRate * 100).toFixed(1)}%` : '—';
  const note = $('stat-cost-note');
  if (totals.unpricedCalls > 0) {
    note.textContent = `${totals.unpricedCalls} 次调用未定价，未计入费用`;
    note.style.color = '#b26a00';
  } else {
    note.textContent = '含倍率';
    note.style.color = '';
  }
}

/* ------------------------------------------------------------------ */
/* Rendering: charts                                                   */
/* ------------------------------------------------------------------ */

const tooltip = () => $('chart-tooltip');
function showTooltip(event, html) {
  const tip = tooltip();
  tip.innerHTML = html;
  tip.hidden = false;
  const pad = 14;
  const rect = tip.getBoundingClientRect();
  let x = event.clientX + pad;
  let y = event.clientY + pad;
  if (x + rect.width > window.innerWidth - 8) x = event.clientX - rect.width - pad;
  if (y + rect.height > window.innerHeight - 8) y = event.clientY - rect.height - pad;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
}
function hideTooltip() { tooltip().hidden = true; }

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text !== null) el.textContent = text;
  return el;
}

function niceMax(value) {
  if (value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  const n = value / base;
  let step;
  if (n <= 1) step = 1;
  else if (n <= 2) step = 2;
  else if (n <= 5) step = 5;
  else step = 10;
  return step * base;
}

function emptyChart(container, text) {
  container.innerHTML = `<div class="chart-empty">${escapeHtml(text)}</div>`;
}

function renderUsageChart() {
  const container = $('usage-chart');
  const buckets = state.overview?.buckets || [];
  if (buckets.length === 0) {
    emptyChart(container, '当前筛选范围内没有用量数据');
    return;
  }
  const totals = buckets.map((b) => b.input + b.output + b.cacheRead + b.cacheWrite);
  const maxTotal = Math.max(...totals, 1);
  const width = Math.max(container.clientWidth || 900, 320);
  const height = 250;
  const margin = { top: 14, right: 14, bottom: 34, left: 58 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const yMax = niceMax(maxTotal);
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': '用量趋势堆叠柱状图' });
  const g = svgEl('g', { transform: `translate(${margin.left},${margin.top})` });
  svg.appendChild(g);

  // grid + y labels
  for (let i = 0; i <= 4; i += 1) {
    const y = plotH - (plotH * i) / 4;
    g.appendChild(svgEl('line', { x1: 0, y1: y, x2: plotW, y2: y, stroke: i === 0 ? '#cfd8e3' : '#eef2f6', 'stroke-width': 1 }));
    g.appendChild(svgEl('text', { x: -8, y: y + 4, 'text-anchor': 'end', 'font-size': 10.5, fill: '#8a94a3' }, fmtCompact((yMax * i) / 4)));
  }

  const n = buckets.length;
  const step = plotW / n;
  const barW = Math.max(1, Math.min(38, step * 0.68));
  const series = [
    ['input', '#409EFF', '未缓存输入'],
    ['output', '#7b61ff', '输出'],
    ['cacheRead', '#1fb6a6', '缓存读'],
    ['cacheWrite', '#f2a93b', '缓存写'],
  ];
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 76))));

  buckets.forEach((b, i) => {
    const cx = i * step + step / 2;
    const x = cx - barW / 2;
    let yCursor = plotH;
    for (const [key, color] of series) {
      const value = b[key] || 0;
      const h = (value / yMax) * plotH;
      if (h > 0) {
        const rect = svgEl('rect', {
          x, y: yCursor - h, width: barW, height: Math.max(h, 0.5), fill: color, rx: barW > 6 ? 1 : 0,
        });
        rect.style.cursor = 'pointer';
        const tipHtml = `<b>${escapeHtml(b.key)}</b><br>`
          + `未缓存输入 ${fmtInt(b.input)}<br>输出 ${fmtInt(b.output)}<br>缓存读 ${fmtInt(b.cacheRead)}<br>缓存写 ${fmtInt(b.cacheWrite)}<br>`
          + `合计 ${fmtInt(b.input + b.output + b.cacheRead + b.cacheWrite)}<br>调用 ${fmtInt(b.calls)} · 费用 ${fmtCost(b.cost)}`;
        rect.addEventListener('mouseenter', (ev) => showTooltip(ev, tipHtml));
        rect.addEventListener('mousemove', (ev) => showTooltip(ev, tipHtml));
        rect.addEventListener('mouseleave', hideTooltip);
        g.appendChild(rect);
      }
      yCursor -= h;
    }
    if (i % labelEvery === 0 || i === n - 1) {
      const label = b.key.length > 10 ? b.key.slice(5) : b.key;
      g.appendChild(svgEl('text', { x: cx, y: plotH + 16, 'text-anchor': 'middle', 'font-size': 10.5, fill: '#8a94a3' }, label));
    }
  });

  container.innerHTML = '';
  container.appendChild(svg);
}

function renderModelTrend() {
  const container = $('model-trend-chart');
  const data = state.modelTrend;
  const modelName = data?.model ?? state.selectedModel ?? '';
  $('trend-model-tag').textContent = modelName || '未选择模型';
  const buckets = data?.buckets || [];
  if (!modelName || buckets.length === 0) {
    emptyChart(container, modelName ? '所选模型没有用量数据' : '先在模型列表中选择一个模型');
    return;
  }
  const values = buckets.map((b) => b.input + b.output + b.cacheRead + b.cacheWrite);
  const maxVal = Math.max(...values, 1);
  const width = Math.max(container.clientWidth || 900, 320);
  const height = 230;
  const margin = { top: 16, right: 16, bottom: 32, left: 58 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const yMax = niceMax(maxVal);
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': '模型趋势折线图' });
  const defs = svgEl('defs');
  const gradId = 'trend-grad';
  const grad = svgEl('linearGradient', { id: gradId, x1: 0, y1: 0, x2: 0, y2: 1 });
  grad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': '#409EFF', 'stop-opacity': '0.25' }));
  grad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': '#409EFF', 'stop-opacity': '0.02' }));
  defs.appendChild(grad);
  svg.appendChild(defs);
  const g = svgEl('g', { transform: `translate(${margin.left},${margin.top})` });
  svg.appendChild(g);

  for (let i = 0; i <= 4; i += 1) {
    const y = plotH - (plotH * i) / 4;
    g.appendChild(svgEl('line', { x1: 0, y1: y, x2: plotW, y2: y, stroke: i === 0 ? '#cfd8e3' : '#eef2f6', 'stroke-width': 1 }));
    g.appendChild(svgEl('text', { x: -8, y: y + 4, 'text-anchor': 'end', 'font-size': 10.5, fill: '#8a94a3' }, fmtCompact((yMax * i) / 4)));
  }

  const n = buckets.length;
  const xAt = (i) => (n === 1 ? plotW / 2 : (plotW * i) / (n - 1));
  const yAt = (v) => plotH - (v / yMax) * plotH;
  const points = values.map((v, i) => [xAt(i), yAt(v)]);
  const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(' ');
  const areaPath = `${linePath} L${points[points.length - 1][0].toFixed(2)},${plotH} L${points[0][0].toFixed(2)},${plotH} Z`;
  g.appendChild(svgEl('path', { d: areaPath, fill: `url(#${gradId})`, stroke: 'none' }));
  g.appendChild(svgEl('path', { d: linePath, fill: 'none', stroke: '#409EFF', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));

  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 76))));
  buckets.forEach((b, i) => {
    const [x, y] = points[i];
    const dot = svgEl('circle', { cx: x, cy: y, r: n > 60 ? 1.6 : 3, fill: '#fff', stroke: '#409EFF', 'stroke-width': 1.8 });
    dot.style.cursor = 'pointer';
    const tipHtml = `<b>${escapeHtml(b.key)}</b><br>${escapeHtml(modelName)}<br>`
      + `未缓存输入 ${fmtInt(b.input)}<br>输出 ${fmtInt(b.output)}<br>缓存读 ${fmtInt(b.cacheRead)}<br>缓存写 ${fmtInt(b.cacheWrite)}<br>`
      + `合计 ${fmtInt(b.input + b.output + b.cacheRead + b.cacheWrite)}<br>调用 ${fmtInt(b.calls)} · 费用 ${fmtCost(b.cost)}`;
    dot.addEventListener('mouseenter', (ev) => showTooltip(ev, tipHtml));
    dot.addEventListener('mousemove', (ev) => showTooltip(ev, tipHtml));
    dot.addEventListener('mouseleave', hideTooltip);
    g.appendChild(dot);
    if (i % labelEvery === 0 || i === n - 1) {
      const label = b.key.length > 10 ? b.key.slice(5) : b.key;
      g.appendChild(svgEl('text', { x, y: plotH + 16, 'text-anchor': 'middle', 'font-size': 10.5, fill: '#8a94a3' }, label));
    }
  });

  container.innerHTML = '';
  container.appendChild(svg);
}

/* ------------------------------------------------------------------ */
/* Rendering: tables                                                   */
/* ------------------------------------------------------------------ */

function renderModels() {
  const tbody = $('model-tbody');
  const models = state.models;
  $('model-empty').hidden = models.length > 0;
  tbody.innerHTML = models.map((m) => {
    const selected = m.model === state.selectedModel;
    const costHtml = m.priced
      ? `<div class="cost-cell"><span>${fmtCost(m.cost)}</span>${m.multiplier !== null && m.multiplier !== undefined && m.multiplier !== 1 ? `<span class="cost-orig">原价 ${fmtCost(m.grossCost)}</span>` : ''}</div>`
      : '<span class="tag unpriced-tag">未定价</span>';
    const sharePct = `${(m.share * 100).toFixed(1)}%`;
    return `<tr class="model-row ${selected ? 'selected' : ''}" data-model="${escapeHtml(m.model)}">
      <td><span class="model-name">${escapeHtml(m.model || '(未命名模型)')}</span></td>
      <td class="num" title="${fmtInt(m.tokens)}">${fmtCompact(m.tokens)}</td>
      <td class="num">${costHtml}</td>
      <td class="num">${fmtInt(m.input)}</td>
      <td class="num">${fmtInt(m.output)}</td>
      <td class="num">${fmtInt(m.cacheRead)}</td>
      <td class="num">${fmtInt(m.cacheWrite)}</td>
      <td class="num">${fmtInt(m.calls)}</td>
      <td><div class="share-wrap"><div class="share-bar"><span style="width:${Math.min(100, m.share * 100).toFixed(1)}%"></span></div><span class="share-pct">${sharePct}</span></div></td>
    </tr>`;
  }).join('');
}

const BREAKDOWN_COLUMNS = {
  date: 'date', source: 'source', model: 'model', calls: 'calls', input: 'input',
  cacheRead: 'cacheRead', cacheWrite: 'cacheWrite', output: 'output', cost: 'cost',
};

function sortedBreakdown() {
  const { key, dir } = state.sort;
  const mul = dir === 'asc' ? 1 : -1;
  const rows = [...state.breakdown];
  rows.sort((a, b) => {
    const av = a[key];
    const bv = b[key];
    if (typeof av === 'number' || typeof bv === 'number') {
      return ((av ?? kaNumeric(a, key)) - (bv ?? kaNumeric(b, key))) * mul;
    }
    return String(av ?? '').localeCompare(String(bv ?? '')) * mul;
  });
  return rows;
}

function kaNumeric(row, key) {
  if (row[key] === null || row[key] === undefined) return key === 'cost' ? Infinity : 0;
  return Number(row[key]);
}

function renderBreakdown() {
  const tbody = $('breakdown-tbody');
  const rows = sortedBreakdown();
  $('breakdown-empty').hidden = rows.length > 0;
  tbody.innerHTML = rows.map((r) => {
    const cost = r.priced ? fmtCost(r.cost) : '<span class="tag unpriced-tag">未定价</span>';
    return `<tr>
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.source)}</td>
      <td>${escapeHtml(r.model || '(未命名模型)')}</td>
      <td class="num">${fmtInt(r.calls)}</td>
      <td class="num">${fmtInt(r.input)}</td>
      <td class="num">${fmtInt(r.cacheRead)}</td>
      <td class="num">${fmtInt(r.cacheWrite)}</td>
      <td class="num">${fmtInt(r.output)}</td>
      <td class="num">${cost}</td>
    </tr>`;
  }).join('');
  for (const th of $('breakdown-table').querySelectorAll('th[data-sort]')) {
    th.classList.toggle('sort-asc', th.dataset.sort === state.sort.key && state.sort.dir === 'asc');
    th.classList.toggle('sort-desc', th.dataset.sort === state.sort.key && state.sort.dir === 'desc');
  }
}

/* ------------------------------------------------------------------ */
/* Loading data                                                        */
/* ------------------------------------------------------------------ */

async function loadSources() {
  const data = await fetchJson('/api/sources');
  state.availableSources = data.sources || [];
  renderSourceChips();
}

async function loadData() {
  state.loading = true;
  try {
    const params = buildParams();
    const [overview, models, breakdown] = await Promise.all([
      fetchJson(`/api/overview?${params.toString()}`),
      fetchJson(`/api/models?${params.toString()}`),
      fetchJson(`/api/breakdown?${params.toString()}`),
    ]);
    state.overview = overview;
    state.models = models.models || [];
    state.breakdown = breakdown.rows || [];
    if (state.models.length === 0) {
      state.selectedModel = null;
    } else if (!state.selectedModel || !state.models.some((m) => m.model === state.selectedModel)) {
      state.selectedModel = state.models[0].model;
    }
    await loadModelTrend();
    renderStats();
    renderUsageChart();
    renderModels();
    renderBreakdown();
    renderModelTrend();
    $('footer-updated').textContent = `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    if (overview.pricingError) {
      $('footer-status').textContent = `价目表警告：${overview.pricingError}`;
      $('footer-status').className = 'footer-status error';
    } else if (!state.syncStatus?.running) {
      $('footer-status').textContent = '';
      $('footer-status').className = 'footer-status';
    }
  } catch (err) {
    $('footer-status').textContent = `加载失败：${err.message}`;
    $('footer-status').className = 'footer-status error';
  } finally {
    state.loading = false;
  }
}

async function loadModelTrend() {
  if (!state.selectedModel && state.selectedModel !== '') {
    state.modelTrend = null;
    return;
  }
  if (state.selectedModel === null) { state.modelTrend = null; return; }
  const params = buildParams({ model: state.selectedModel });
  state.modelTrend = await fetchJson(`/api/model-trend?${params.toString()}`);
}

async function loadSyncStatus() {
  try {
    const status = await fetchJson('/api/sync/status');
    state.syncStatus = status;
    renderFooterSync(status);
    if (status.running) startPolling();
  } catch { /* ignore */ }
}

function renderFooterSync(status) {
  const last = status?.lastSync;
  const footer = $('footer-sync');
  const statusEl = $('footer-status');
  if (status?.running) {
    statusEl.textContent = status.current === 'rebuild' ? '正在全量重建索引…' : '正在扫描来源…';
    statusEl.className = 'footer-status running';
  } else if (status?.lastError) {
    statusEl.textContent = `同步失败：${status.lastError}`;
    statusEl.className = 'footer-status error';
  }
  if (last) {
    const s = last;
    footer.textContent = `同步：检查 ${fmtInt(s.discovered)} 个来源项 · 新建 ${fmtInt(s.created)} · 追加 ${fmtInt(s.appended)} · 重建 ${fmtInt(s.rewritten)} · 跳过 ${fmtInt(s.skipped)} · 错误 ${fmtInt(s.errors)} · 缺失 ${fmtInt(s.missing)}（${new Date(s.finishedAt || s.startedAt).toLocaleString('zh-CN', { hour12: false })}）`;
  } else if (!status?.running) {
    footer.textContent = '尚无同步记录，点击右上角「刷新数据」开始扫描';
  }
}

function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    try {
      const status = await fetchJson('/api/sync/status');
      state.syncStatus = status;
      renderFooterSync(status);
      if (!status.running) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        setBusy(false);
        await loadData();
      }
    } catch { /* keep polling */ }
  }, 600);
}

function setBusy(busy) {
  $('btn-refresh').disabled = busy;
  $('btn-rebuild').disabled = busy;
}

async function triggerSync(rebuild) {
  setBusy(true);
  try {
    const url = rebuild ? '/api/rebuild' : '/api/sync';
    const status = await fetchJson(url, { method: 'POST' });
    state.syncStatus = status;
    renderFooterSync(status);
    if (status.running) startPolling();
    else setBusy(false);
  } catch (err) {
    setBusy(false);
    $('footer-status').textContent = `触发失败：${err.message}`;
    $('footer-status').className = 'footer-status error';
  }
}

/* ------------------------------------------------------------------ */
/* Pricing modal                                                       */
/* ------------------------------------------------------------------ */

function pricingRowHtml(row) {
  const v = (x) => (x === null || x === undefined ? '' : escapeHtml(String(x)));
  const isNew = state.pricingRows.indexOf(row) !== -1 && row.isNew;
  return `<tr data-idx="${state.pricingRows.indexOf(row)}">
    <td><input class="model-input" data-field="model" type="text" value="${v(row.model)}" placeholder="模型名称" ${row.locked ? 'readonly' : ''}></td>
    <td><input data-field="in" type="number" step="any" min="0" value="${v(row.in ?? 0)}"></td>
    <td><input data-field="out" type="number" step="any" min="0" value="${v(row.out ?? 0)}"></td>
    <td><input data-field="cacheRead" type="number" step="any" min="0" value="${v(row.cacheRead ?? 0)}"></td>
    <td><input data-field="cacheWrite" type="number" step="any" min="0" value="${v(row.cacheWrite ?? 0)}"></td>
    <td><input data-field="multiplier" type="number" step="any" min="0" value="${v(row.multiplier ?? 1)}"></td>
    <td><button class="remove-btn" type="button" title="移除" aria-label="移除">×</button></td>
  </tr>`;
}

function renderPricingModal() {
  $('pricing-modal').hidden = false;
  $('pricing-currency').textContent = state.pricing?.currency || 'USD';
  const errEl = $('pricing-error');
  if (state.pricingError) {
    errEl.hidden = false;
    errEl.textContent = state.pricingError;
  } else {
    errEl.hidden = true;
    errEl.textContent = '';
  }
  const unpriced = state.pricing?.unpriced || [];
  $('pricing-unpriced').innerHTML = unpriced.length > 0
    ? `<span>未定价模型：</span>${unpriced.map((m) => `<button type="button" class="chip" data-add-unpriced="${escapeHtml(m)}">+ ${escapeHtml(m)}</button>`).join('')}`
    : '';
  $('pricing-tbody').innerHTML = state.pricingRows.map(pricingRowHtml).join('');
}

async function openPricingModal() {
  try {
    const data = await fetchJson('/api/pricing');
    state.pricing = data;
    state.pricingError = data.error || null;
    state.pricingRows = Object.entries(data.models || {}).map(([model, entry]) => ({
      model, in: entry.in, out: entry.out, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite,
      multiplier: entry.multiplier ?? 1, locked: true, isNew: false,
    }));
    renderPricingModal();
  } catch (err) {
    $('footer-status').textContent = `读取价目表失败：${err.message}`;
    $('footer-status').className = 'footer-status error';
  }
}

function closePricingModal() {
  $('pricing-modal').hidden = true;
}

function collectPricingRows() {
  const rows = [];
  for (const tr of $('pricing-tbody').querySelectorAll('tr')) {
    const idx = Number(tr.dataset.idx);
    const original = state.pricingRows[idx];
    const row = { model: tr.querySelector('[data-field="model"]').value.trim() };
    for (const field of ['in', 'out', 'cacheRead', 'cacheWrite', 'multiplier']) {
      const raw = tr.querySelector(`[data-field="${field}"]`).value;
      const num = raw === '' ? (field === 'multiplier' ? 1 : 0) : Number(raw);
      row[field] = num;
    }
    rows.push({ row, original });
  }
  return rows;
}

async function savePricing() {
  const errEl = $('pricing-error');
  const rows = collectPricingRows();
  const models = {};
  for (const { row } of rows) {
    if (!row.model) {
      errEl.hidden = false;
      errEl.textContent = '模型名称不能为空';
      return;
    }
    for (const field of ['in', 'out', 'cacheRead', 'cacheWrite', 'multiplier']) {
      if (!Number.isFinite(row[field]) || row[field] < 0) {
        errEl.hidden = false;
        errEl.textContent = `模型 ${row.model} 的 ${field} 必须是不小于 0 的数字`;
        return;
      }
    }
    models[row.model] = { in: row.in, out: row.out, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, multiplier: row.multiplier };
  }
  try {
    const result = await fetchJson('/api/pricing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currency: state.pricing?.currency || 'USD', models }),
    });
    state.pricing = result;
    state.pricingError = result.error || null;
    closePricingModal();
    await loadData();
  } catch (err) {
    errEl.hidden = false;
    errEl.textContent = err.message;
  }
}

/* ------------------------------------------------------------------ */
/* Event wiring                                                        */
/* ------------------------------------------------------------------ */

function wireEvents() {
  $('time-presets').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-preset]');
    if (!btn) return;
    state.timePreset = btn.dataset.preset;
    syncFilterUi();
    loadData();
  });
  $('granularity').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-granularity]');
    if (!btn) return;
    state.granularity = btn.dataset.granularity;
    syncFilterUi();
    loadData();
  });
  $('trend-granularity').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-granularity]');
    if (!btn) return;
    state.granularity = btn.dataset.granularity;
    syncFilterUi();
    loadData();
  });
  $('date-from').addEventListener('change', (ev) => { state.customFrom = ev.target.value; if (state.timePreset === 'custom') loadData(); });
  $('date-to').addEventListener('change', (ev) => { state.customTo = ev.target.value; if (state.timePreset === 'custom') loadData(); });
  $('source-chips').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-source]');
    if (!btn) return;
    const source = btn.dataset.source;
    if (!source) {
      state.sources.clear();
    } else if (state.sources.has(source)) {
      state.sources.delete(source);
    } else {
      state.sources.add(source);
    }
    renderSourceChips();
    loadData();
  });
  $('model-tbody').addEventListener('click', async (ev) => {
    const tr = ev.target.closest('tr[data-model]');
    if (!tr) return;
    const model = tr.dataset.model;
    if (state.selectedModel === model) return;
    state.selectedModel = model;
    renderModels();
    try {
      await loadModelTrend();
      renderModelTrend();
    } catch (err) {
      $('footer-status').textContent = `加载模型趋势失败：${err.message}`;
      $('footer-status').className = 'footer-status error';
    }
  });
  $('breakdown-table').querySelector('thead').addEventListener('click', (ev) => {
    const th = ev.target.closest('th[data-sort]');
    if (!th) return;
    const key = th.dataset.sort;
    if (state.sort.key === key) state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
    else state.sort = { key, dir: key === 'date' ? 'desc' : 'desc' };
    renderBreakdown();
  });
  $('btn-refresh').addEventListener('click', () => triggerSync(false));
  $('btn-rebuild').addEventListener('click', () => {
    if (window.confirm('全量重建会重新解析全部来源并重写归档与索引，可能耗时较长，继续吗？')) triggerSync(true);
  });
  $('btn-pricing').addEventListener('click', openPricingModal);
  $('pricing-close').addEventListener('click', closePricingModal);
  $('pricing-cancel').addEventListener('click', closePricingModal);
  $('pricing-modal').addEventListener('click', (ev) => { if (ev.target === $('pricing-modal')) closePricingModal(); });
  $('pricing-save').addEventListener('click', savePricing);
  $('pricing-add').addEventListener('click', () => {
    state.pricingRows.push({ model: '', in: 0, out: 0, cacheRead: 0, cacheWrite: 0, multiplier: 1, locked: false, isNew: true });
    renderPricingModal();
  });
  $('pricing-tbody').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.remove-btn');
    if (!btn) return;
    const idx = Number(btn.closest('tr').dataset.idx);
    state.pricingRows.splice(idx, 1);
    renderPricingModal();
  });
  $('pricing-tbody').addEventListener('input', (ev) => {
    const input = ev.target.closest('input[data-field]');
    if (!input) return;
    const idx = Number(input.closest('tr').dataset.idx);
    const row = state.pricingRows[idx];
    if (!row) return;
    const field = input.dataset.field;
    if (field === 'model') row.model = input.value.trim();
    else row[field] = Number(input.value);
  });
  $('pricing-unpriced').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-add-unpriced]');
    if (!btn) return;
    const model = btn.dataset.addUnpriced;
    if (state.pricingRows.some((r) => r.model === model)) return;
    state.pricingRows.push({ model, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, multiplier: 1, locked: true, isNew: true });
    renderPricingModal();
  });
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      renderUsageChart();
      renderModelTrend();
    }, 150);
  });
}

async function init() {
  wireEvents();
  syncFilterUi();
  await loadSources();
  await loadData();
  await loadSyncStatus();
}

init();
