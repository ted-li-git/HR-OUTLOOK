'use strict';

const api = window.hrOutlook;

let state = {
  items: [],
  settings: { autoSyncEnabled: true, intervalHours: 6, retentionDays: 30, lastSyncAt: null },
  logs: [],
  keywords: [],
  companies: [],
  platforms: [],
  tags: [],
  paths: { keywordFile: '', dataDir: '' },
  version: '1.0.0',
  syncing: false,
  nextSyncAt: null,
  platformCount: 0
};

let activeView = 'home';
let activeTab = 'recent';
let filters = { search: '', company: '', source: '', category: '', tag: '' };
let visibleCount = 30;
let keywordDirty = false;
let draggingRange = false;
let selectionMode = false;
const selectedIds = new Set();
let editingPlatformId = null;

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

function pad(num) {
  return String(num).padStart(2, '0');
}

function isSameDay(a, b) {
  const dateA = new Date(a);
  const dateB = new Date(b);
  return dateA.getFullYear() === dateB.getFullYear()
    && dateA.getMonth() === dateB.getMonth()
    && dateA.getDate() === dateB.getDate();
}

function formatClock(ts) {
  const date = new Date(ts);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDateTime(ts) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatRelative(ts) {
  if (!ts) return '未知时间';
  const diff = Date.now() - ts;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 60 * 60 * 1000 && isSameDay(ts, Date.now())) return `${Math.floor(diff / 3600000)} 小时前`;
  const diffDays = Math.floor(diff / 86400000);
  if (diffDays === 1) return '昨天';
  if (diffDays < 7) return `${diffDays} 天前`;
  const date = new Date(ts);
  if (date.getFullYear() === new Date().getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
  return formatDateTime(ts).slice(0, 10);
}

function formatNextSync(ts) {
  if (!ts) return '—';
  const diff = ts - Date.now();
  if (diff <= 0) return '即将自动同步';
  if (diff < 60 * 1000) return '不到 1 分钟后';
  if (diff < 60 * 60 * 1000) return `约 ${Math.floor(diff / 60000)} 分钟后`;
  if (isSameDay(ts, Date.now())) return `今天 ${pad(new Date(ts).getHours())}:${pad(new Date(ts).getMinutes())}`;
  const tomorrow = Date.now() + 86400000;
  if (isSameDay(ts, tomorrow)) return `明天 ${pad(new Date(ts).getHours())}:${pad(new Date(ts).getMinutes())}`;
  return formatDateTime(ts);
}

function formatInterval(hours) {
  if (hours === 168) return '每周一次';
  if (hours === 24) return '每天一次';
  if (hours % 24 === 0) return `每 ${hours / 24} 天`;
  if (hours === 1) return '每 1 小时';
  return `每 ${hours} 小时`;
}

function formatAuthority(value) {
  const number = Number(value);
  return Number.isFinite(number) ? String(number) : '1';
}

function todayLabel() {
  return new Date().toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'long'
  });
}

/* ---------------- 通用 UI ---------------- */

function describeRange(hours) {
  const value = Math.max(1, Number(hours) || 1);
  if (value < 24) return `近 ${value} 小时`;
  const days = Math.round(value / 24);
  return days >= 30 ? '近 1 个月' : `近 ${days} 天`;
}

function toast(message, type) {
  const wrap = $('toastWrap');
  const node = document.createElement('div');
  node.className = `toast${type ? ` is-${type}` : ''}`;
  node.textContent = message;
  wrap.appendChild(node);
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 220);
  }, 3200);
}

let modalResolve = null;

function closeModal(result) {
  $('modalMask').hidden = true;
  $('modalInputWrap').hidden = true;
  const resolver = modalResolve;
  modalResolve = null;
  document.removeEventListener('keydown', onModalKeydown);
  if (resolver) resolver(result);
}

function onModalKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeModal(false);
  }
}

function openDialog(options) {
  const {
    title,
    body,
    icon = '!',
    danger = false,
    confirmText = '确认',
    cancelText = '取消',
    confirmClass = danger ? 'btn-danger-solid' : 'btn-primary',
    requireInput = '',
    freeInput = false,
    inputValue = '',
    inputPlaceholder = '',
    inputHint = ''
  } = options;

  const mask = $('modalMask');
  const modal = mask.querySelector('.modal');
  const hasInput = Boolean(requireInput || freeInput);
  modal.classList.toggle('is-danger', Boolean(danger));
  $('modalIcon').textContent = icon;
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = body || '';

  const inputWrap = $('modalInputWrap');
  const input = $('modalInput');
  const confirmBtn = document.createElement('button');
  inputWrap.hidden = !hasInput;
  input.value = hasInput ? inputValue : '';
  input.placeholder = inputPlaceholder || requireInput;
  $('modalInputHint').textContent = inputHint || (requireInput ? `请输入「${requireInput}」以确认` : '');

  const actions = $('modalActions');
  actions.innerHTML = '';
  if (cancelText) {
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn btn-ghost';
    cancelBtn.textContent = cancelText;
    cancelBtn.addEventListener('click', () => closeModal(false));
    actions.appendChild(cancelBtn);
  }

  confirmBtn.className = `btn ${confirmClass}`;
  confirmBtn.textContent = confirmText;
  confirmBtn.disabled = Boolean(requireInput);
  confirmBtn.addEventListener('click', () => {
    if (requireInput && input.value.trim() !== requireInput) return;
    closeModal(freeInput ? input.value : true);
  });
  actions.appendChild(confirmBtn);

  input.oninput = requireInput
    ? () => { confirmBtn.disabled = input.value.trim() !== requireInput; }
    : null;
  if (hasInput) setTimeout(() => input.focus(), 60);

  mask.hidden = false;
  document.addEventListener('keydown', onModalKeydown);
  return new Promise((resolve) => { modalResolve = resolve; });
}

function confirmDialog(options) {
  return openDialog(options);
}

/* ---------------- 视图切换 ---------------- */

function setView(view) {
  activeView = view;
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.classList.toggle('is-active', item.dataset.view === view);
  });
  document.querySelectorAll('.view').forEach((section) => {
    section.classList.toggle('is-active', section.id === `view-${view}`);
  });

  const main = document.querySelector('.main');
  if (main) main.scrollTop = 0;
  if (view === 'library') {
    visibleCount = Math.max(visibleCount, 30);
    renderLibrary();
  }
  if (view === 'settings') renderSettings();
  if (view === 'tags') renderTagsPage();
}

/* ---------------- 渲染 ---------------- */

function renderAll() {
  renderSidebar();
  renderHome();
  renderLibrary();
  renderSettings();
  renderTagsPage();
}

function renderSidebar() {
  const items = (state.items || []).filter((item) => !item.excluded);
  $('navBadge').textContent = items.length;
  $('sideVersion').textContent = state.version || '1.0.0';

  const dot = $('sideDot');
  dot.classList.remove('is-syncing', 'is-ok');
  if (state.syncing) {
    dot.classList.add('is-syncing');
    $('sideSyncLabel').textContent = '正在同步…';
  } else if (state.settings.lastSyncAt) {
    dot.classList.add('is-ok');
    $('sideSyncLabel').textContent = `上次同步 ${formatRelative(state.settings.lastSyncAt)}`;
  } else {
    $('sideSyncLabel').textContent = '尚未同步';
  }
  $('sideNextLabel').textContent = state.settings.autoSyncEnabled
    ? `下次 ${formatNextSync(state.nextSyncAt)}`
    : '自动同步已关闭';
}

function renderHome() {
  $('homeDate').textContent = todayLabel();
  const items = (state.items || []).filter((item) => !item.excluded);
  const weekAgo = Date.now() - 7 * 86400000;
  $('statTotal').textContent = items.length;
  $('statWeek').textContent = items.filter((item) => (item.pubDate || 0) >= weekAgo).length;
  $('statFav').textContent = items.filter((item) => item.favorite).length;
  $('statPlatforms').textContent = (state.platforms || []).filter((platform) => platform.enabled).length;

  $('heroStatus').textContent = state.syncing
    ? '正在检索各平台…'
    : state.settings.lastSyncAt
      ? `上次同步：${formatRelative(state.settings.lastSyncAt)}`
      : '尚未同步';
  $('heroNext').textContent = state.settings.autoSyncEnabled
    ? `自动同步：${formatInterval(state.settings.intervalHours)}`
    : '自动同步：已关闭';
  $('heroRetention').textContent = `保留 ${state.settings.retentionDays} 天`;

  const syncBtn = $('btnSync');
  syncBtn.classList.toggle('is-loading', Boolean(state.syncing));
  syncBtn.disabled = Boolean(state.syncing);
  $('btnSyncText').textContent = state.syncing ? '同步中…' : '立即同步';
  renderLogs();
}

function renderLogs() {
  const list = $('logList');
  const logs = (state.logs || []).slice(-80).reverse();
  if (!logs.length) {
    list.innerHTML = '<div class="log-empty">暂无日志，点击“立即同步”开始第一次检索</div>';
    return;
  }
  list.innerHTML = logs.map((entry) => `
    <div class="log-row is-${escapeHtml(entry.level || 'info')}">
      <span class="log-dot"></span>
      <span class="log-time">${formatClock(entry.at)}</span>
      <span class="log-text">${escapeHtml(entry.message)}</span>
    </div>
  `).join('');
}

function applyFilters(items) {
  const search = filters.search.trim().toLowerCase();
  return items.filter((item) => {
    if (filters.category && item.category !== filters.category) return false;
    if (filters.company && item.company !== filters.company) return false;
    if (filters.source && item.sourceKey !== filters.source) return false;
    if (filters.tag && !(item.tags || []).includes(filters.tag)) return false;
    if (search) {
      const haystack = [
        item.title,
        item.company,
        item.summary,
        item.source,
        ...(item.keywords || []),
        ...(item.tags || [])
      ].join(' ').toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  }).sort((a, b) => {
    const authorityDiff = Number(b.authority || 1) - Number(a.authority || 1);
    return authorityDiff || (b.pubDate || 0) - (a.pubDate || 0);
  });
}

function getVisibleItems() {
  let source;
  if (activeTab === 'favorites') {
    source = (state.items || []).filter((item) => item.favorite && !item.excluded);
  } else if (activeTab === 'excluded') {
    source = (state.items || []).filter((item) => item.excluded);
  } else {
    source = (state.items || []).filter((item) => !item.excluded);
  }
  return applyFilters(source);
}

function fillSelect(select, options, currentValue, placeholder) {
  const signature = options.map((option) => `${option.value}:${option.label}`).join('|');
  if (select.dataset.signature === signature) return;
  select.dataset.signature = signature;
  select.innerHTML = [`<option value="">${escapeHtml(placeholder)}</option>`]
    .concat(options.map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`))
    .join('');
  if (currentValue) select.value = currentValue;
}

function resetSelectIfMissing(filterName, options, selectId) {
  if (!filters[filterName]) return;
  if (options.some((option) => option.value === filters[filterName])) return;
  filters[filterName] = '';
  $(selectId).value = '';
}

function renderBulkBar(visible) {
  $('bulkBar').hidden = !selectionMode;
  $('btnMultiSelect').classList.toggle('is-active', selectionMode);
  $('btnMultiSelect').textContent = selectionMode ? '退出多选' : '多选';
  $('selectedCount').textContent = selectedIds.size;
  const allSelected = visible.length > 0 && visible.every((item) => selectedIds.has(item.id));
  $('btnSelectAll').textContent = allSelected ? '取消全选' : '全选当前结果';
  $('btnQuickSelectAll').disabled = visible.length === 0;
  $('btnBulkExclude').hidden = activeTab === 'excluded';
  $('btnBulkRestore').hidden = activeTab !== 'excluded';
  $('btnBulkFavorite').hidden = activeTab === 'excluded';
  $('btnBulkUnfavorite').hidden = activeTab === 'excluded';
  for (const id of ['btnBulkFavorite', 'btnBulkUnfavorite', 'btnBulkDelete', 'btnBulkTag', 'btnBulkExclude', 'btnBulkRestore']) {
    $(id).disabled = selectedIds.size === 0;
  }
}

function renderLibrary() {
  const allItems = state.items || [];
  const recentItems = allItems.filter((item) => !item.excluded);
  const favorites = recentItems.filter((item) => item.favorite);
  const excludedItems = allItems.filter((item) => item.excluded);
  const existingIds = new Set(allItems.map((item) => item.id));
  for (const id of selectedIds) {
    if (!existingIds.has(id)) selectedIds.delete(id);
  }

  $('tabRecentCount').textContent = recentItems.length;
  $('tabFavCount').textContent = favorites.length;
  $('tabExcludedCount').textContent = excludedItems.length;
  $('libraryRange').textContent = '权威值优先排序';
  $('librarySub').textContent = `共 ${recentItems.length} 条链接 · 收藏 ${favorites.length} 条 · 已排除 ${excludedItems.length} 条`;

  document.querySelectorAll('#libraryTabs .tab').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.tab === activeTab);
  });

  const companies = [...new Set([
    ...(state.companies || []),
    ...allItems.map((item) => item.company).filter(Boolean)
  ])].sort((a, b) => a.localeCompare(b, 'zh-CN')).map((company) => ({ value: company, label: company }));

  const platformMap = new Map((state.platforms || []).map((platform) => [platform.id, platform.name]));
  const sources = [...new Set(allItems.map((item) => item.sourceKey).filter(Boolean))]
    .map((id) => ({ value: id, label: platformMap.get(id) || (allItems.find((item) => item.sourceKey === id) || {}).source || id }))
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
  for (const platform of state.platforms || []) {
    if (!sources.some((option) => option.value === platform.id)) {
      sources.push({ value: platform.id, label: platform.name });
    }
  }

  const tags = [...new Set([
    ...(state.tags || []),
    ...allItems.flatMap((item) => item.tags || [])
  ])]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .map((tag) => ({ value: tag, label: tag }));

  fillSelect($('companySelect'), companies, filters.company, '全部公司');
  fillSelect($('sourceSelect'), sources, filters.source, '全部来源');
  fillSelect($('tagSelect'), tags, filters.tag, '全部标签');
  resetSelectIfMissing('company', companies, 'companySelect');
  resetSelectIfMissing('source', sources, 'sourceSelect');
  resetSelectIfMissing('tag', tags, 'tagSelect');

  const visible = getVisibleItems();
  const slice = visible.slice(0, visibleCount);
  const list = $('itemList');
  renderBulkBar(visible);

  if (!visible.length) {
    list.innerHTML = '';
    $('emptyState').hidden = false;
    $('btnLoadMore').hidden = true;
    if (activeTab === 'favorites') {
      $('emptyTitle').textContent = '还没有收藏';
      $('emptyDesc').textContent = '在近期资料中点击星标，即可长期保留这条资料。';
    } else if (activeTab === 'excluded') {
      $('emptyTitle').textContent = '没有已排除的资料';
      $('emptyDesc').textContent = '将误检索内容标记为“非人事”后，会在这里保留记录并可供恢复。';
    } else if (filters.search || filters.company || filters.source || filters.category || filters.tag) {
      $('emptyTitle').textContent = '没有匹配的资料';
      $('emptyDesc').textContent = '试试更换公司、分类、标签或清空搜索关键词。';
    } else {
      $('emptyTitle').textContent = '还没有资料';
      $('emptyDesc').textContent = '回到主页点击“立即同步”，开始第一次检索。';
    }
    return;
  }

  $('emptyState').hidden = true;
  list.innerHTML = slice.map(renderItemCard).join('');
  $('btnLoadMore').hidden = visible.length <= slice.length;
}

function renderItemCard(item) {
  const keywords = (item.keywords || []).slice(0, 3)
    .map((keyword) => `<span class="meta-kw">#${escapeHtml(keyword)}</span>`)
    .join('');
  const tags = (item.tags || []).slice(0, 6)
    .map((tag) => `<span class="meta-tag">#${escapeHtml(tag)}</span>`)
    .join('');
  const summary = item.summary ? `<p class="news-summary">${escapeHtml(item.summary)}</p>` : '';
  const checkbox = selectionMode
    ? `<label class="select-check" title="选择这条资料"><input type="checkbox" data-action="select" ${selectedIds.has(item.id) ? 'checked' : ''} /></label>`
    : '';

  return `
    <article class="news-card ${selectionMode ? 'is-selectable' : ''} ${selectedIds.has(item.id) ? 'is-selected' : ''}" data-id="${escapeHtml(item.id)}">
      ${checkbox}
      <div class="news-top">
        <div class="news-title-row">
          <a class="news-title" href="${escapeHtml(item.link)}" data-action="open" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</a>
          ${item.excluded
    ? '<span class="cat-badge cat-非人事">非人事</span>'
    : `<span class="cat-badge cat-${escapeHtml(item.category || '其他')}">${escapeHtml(item.category || '其他')}</span>`}
        </div>
      </div>
      ${summary}
      <div class="news-meta">
        <span class="meta-company">${escapeHtml(item.company || '未标注')}</span>
        <span class="dot-sep">·</span>
        <span class="meta-source">${escapeHtml(item.source || '未知来源')}</span>
        <span class="meta-authority">权威 ${escapeHtml(formatAuthority(item.authority))}</span>
        <span class="dot-sep">·</span>
        <span class="meta-time" title="发布时间 ${escapeHtml(formatDateTime(item.pubDate))}">${escapeHtml(formatRelative(item.pubDate))}</span>
        ${keywords}
        ${tags}
        <div class="news-actions">
          <button class="icon-btn" data-action="tag" title="编辑自定义标签">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h5.2a2 2 0 0 1 1.4.6l7.3 7.3a2 2 0 0 1 0 2.8l-4.7 4.7a2 2 0 0 1-2.8 0l-7.3-7.3A2 2 0 0 1 4 10.7z"></path>
              <circle cx="8.5" cy="8.5" r="1.2"></circle>
            </svg>
          </button>
          <button class="icon-btn ${item.favorite ? 'is-fav' : ''}" data-action="fav" title="${item.favorite ? '取消收藏' : '收藏'}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 4.4l2.35 4.76 5.25.77-3.8 3.7.9 5.23L12 16.4l-4.7 2.46.9-5.23-3.8-3.7 5.25-.77z"></path>
            </svg>
          </button>
          <button class="icon-btn ${item.excluded ? 'is-restore' : 'is-exclude'}" data-action="${item.excluded ? 'restore' : 'exclude'}" title="${item.excluded ? '恢复为人事资料' : '标记为非人事变动'}">
            ${item.excluded
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.2 4.2L19 7"></path></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"></circle><path d="M6 6l12 12"></path></svg>'}
          </button>
          <button class="icon-btn del" data-action="del" title="删除这条资料">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 7h14"></path>
              <path d="M9.5 7V5.4A1.4 1.4 0 0 1 10.9 4h2.2a1.4 1.4 0 0 1 1.4 1.4V7"></path>
              <path d="M7 7l.8 11.2A1.8 1.8 0 0 0 9.6 20h4.8a1.8 1.8 0 0 0 1.8-1.8L17 7"></path>
              <path d="M10.4 11v5.2M13.6 11v5.2"></path>
            </svg>
          </button>
        </div>
      </div>
    </article>
  `;
}

function renderSettings() {
  const settings = state.settings;
  $('autoSyncToggle').checked = Boolean(settings.autoSyncEnabled);
  if (!draggingRange) {
    $('intervalRange').value = settings.intervalHours;
    $('retentionRange').value = settings.retentionDays;
  }
  $('intervalText').textContent = formatInterval(Number($('intervalRange').value));
  $('retentionText').textContent = `${$('retentionRange').value} 天`;
  $('nextSyncText').textContent = settings.autoSyncEnabled
    ? `下次自动同步：${formatNextSync(state.nextSyncAt)}`
    : '自动同步已关闭，仍可随时手动同步';
  $('keywordPath').textContent = state.paths.keywordFile || '—';
  const manualRange = String(settings.manualRangeHours || 168);
  const rangeSelect = $('manualRange');
  if (rangeSelect.value !== manualRange) rangeSelect.value = manualRange;
  rangeSelect.disabled = Boolean(state.syncing);
  $('debugMode').checked = settings.debugMode === true;
  $('runLogPath').textContent = state.paths.runLogFile
    ? `日志文件：${state.paths.runLogFile}`
    : '';
  $('aboutVersion').textContent = `版本：v${state.version || '1.2.0'}`;

  const editingConfig = [$('keywordEditor'), $('companyEditor')].includes(document.activeElement);
  if (!keywordDirty && !editingConfig) {
    $('keywordEditor').value = (state.keywords || []).join('\n');
    $('companyEditor').value = (state.companies || []).join('\n');
  }
  renderPlatforms();
  renderLogins();
}

function renderLogins() {
  const list = $('loginList');
  const logins = state.logins || {};
  const labels = { weibo: '微博', sogou: '微信公众号' };
  const tips = {
    weibo: '用于检索微博关键词内容，需登录后使用',
    sogou: '用于检索微信公众号文章，需通过搜狗验证后使用'
  };
  const keys = Object.keys(labels);

  list.innerHTML = keys.map((key) => {
    const info = logins[key] || {};
    const loggedIn = Boolean(info.loggedIn);
    return `
      <div class="login-row" data-key="${key}">
        <div class="login-info">
          <div class="login-name">
            ${escapeHtml(labels[key])}
            <span class="login-state ${loggedIn ? 'is-ok' : 'is-need'}">${loggedIn ? '已登录' : '未登录'}</span>
          </div>
          <p class="login-tip">${escapeHtml(tips[key])}</p>
        </div>
        <div class="login-actions">
          <button class="btn btn-primary btn-sm" data-login-action="login" data-key="${key}">${loggedIn ? '重新登录' : '登录'}</button>
          ${loggedIn ? `<button class="btn btn-ghost btn-sm" data-login-action="logout" data-key="${key}">退出登录</button>` : ''}
        </div>
      </div>`;
  }).join('');
}

function renderTagsPage() {
  const tags = state.tags || [];
  const items = state.items || [];
  $('tagTotalLabel').textContent = `${tags.length} 个标签`;
  $('tagManagerList').innerHTML = tags.length
    ? tags.map((tag) => {
      const count = items.filter((item) => (item.tags || []).includes(tag)).length;
      return `
        <div class="tag-manager-row">
          <span class="tag-manager-name">${escapeHtml(tag)}</span>
          <span class="tag-usage">${count} 条资料</span>
          <button class="btn btn-ghost btn-sm" data-tag-action="rename" data-name="${escapeHtml(tag)}">改名</button>
          <button class="btn btn-danger btn-sm" data-tag-action="delete" data-name="${escapeHtml(tag)}">删除</button>
        </div>`;
    }).join('')
    : '<div class="tag-empty">还没有标签，请先在上方创建。资料页只能从这里已有的标签中选择。</div>';

  const companies = [...new Set(items.map((item) => item.company).filter((company) => company && company !== '未标注'))]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .map((company) => ({ value: company, label: company }));
  const companySelect = $('tagCompanySelect');
  fillSelect(companySelect, companies, companySelect.value, '选择公司');
  const company = companySelect.value;
  const count = company ? items.filter((item) => item.company === company).length : 0;
  $('tagCompanyCount').textContent = company ? `该公司共 ${count} 条资料` : '请选择公司';
  $('btnCompanyTag').disabled = !company || !count || !tags.length;
}

async function handleCreateTag() {
  const input = $('newTagInput');
  const name = input.value.trim();
  if (!name) {
    toast('请输入标签名称', 'error');
    return;
  }
  const result = await api.createTag(name);
  if (!result || !result.ok) {
    toast((result && result.error) || '标签创建失败', 'error');
    return;
  }
  input.value = '';
  state.tags = [...new Set([...(state.tags || []), result.tag])];
  renderAll();
  toast(`已创建标签「${result.tag}」`, 'success');
}

async function handleRenameTag(oldName) {
  const value = await openDialog({
    title: '修改标签名称',
    body: '改名会同步更新所有已使用此标签的资料。',
    icon: '#',
    freeInput: true,
    inputValue: oldName,
    inputPlaceholder: '输入新的标签名称',
    confirmText: '保存修改'
  });
  if (value === false) return;
  const newName = value.trim();
  if (!newName) {
    toast('标签名称不能为空', 'error');
    return;
  }
  const result = await api.renameTag(oldName, newName);
  if (!result || !result.ok) {
    toast((result && result.error) || '标签修改失败', 'error');
    return;
  }
  state = await api.getState();
  renderAll();
  toast(`标签已改为「${result.tag}」`, 'success');
}

async function handleDeleteTag(name) {
  const count = (state.items || []).filter((item) => (item.tags || []).includes(name)).length;
  const confirmed = await confirmDialog({
    title: `删除标签「${name}」？`,
    body: `标签将从标签列表及 ${count} 条资料中移除，不会删除资料本身。`,
    confirmText: '删除标签',
    confirmClass: 'btn-danger-solid',
    danger: true
  });
  if (!confirmed) return;
  await api.removeTag(name);
  state = await api.getState();
  renderAll();
  toast('标签已删除', 'success');
}

async function handleCompanyTag() {
  const company = $('tagCompanySelect').value;
  if (!company) return;
  const ids = (state.items || []).filter((item) => item.company === company).map((item) => item.id);
  const tags = await pickTags(`为「${company}」全部 ${ids.length} 条资料添加标签`);
  if (!tags || !tags.length) return;
  await addTagsToItems(ids, tags);
}

async function handleCheckUpdate() {
  const button = $('btnCheckUpdate');
  button.disabled = true;
  button.textContent = '正在检查…';
  $('updateStatus').textContent = '正在连接 GitHub Release 检查更新…';

  try {
    const result = await api.checkUpdate();
    if (!result || !result.ok) {
      const message = (result && result.error) || '检查更新失败';
      $('updateStatus').textContent = `检查失败：${message}`;
      toast(message, 'error');
      return;
    }

    if (result.noReleases) {
      $('updateStatus').textContent = 'GitHub 仓库暂未发布 Release';
      toast('更新源暂未发布版本', 'info');
      return;
    }

    if (!result.updateAvailable) {
      $('updateStatus').textContent = `当前已是最新版本（v${result.currentVersion}）`;
      toast('当前已是最新版本', 'success');
      return;
    }

    $('updateStatus').textContent = `发现新版本 v${result.latestVersion}，当前 v${result.currentVersion}`;
    const confirmed = await openDialog({
      title: `发现新版本 v${result.latestVersion}`,
      body: `<p>当前版本：v${escapeHtml(result.currentVersion)}</p><p class="setting-foot">更新说明</p><div class="release-notes">${escapeHtml(result.notes || '暂无更新说明')}</div>`,
      icon: '↑',
      confirmText: '打开下载页面'
    });
    if (confirmed) await api.openLink(result.releaseUrl);
  } finally {
    button.disabled = false;
    button.textContent = '检查更新';
  }
}

function platformTypeLabel(type) {
  return { search: '关键词搜索', feed: 'RSS / Atom', html: '网页列表' }[type] || '网页列表';
}

function renderPlatforms() {
  const list = $('platformList');
  const logins = state.logins || {};
  const signature = JSON.stringify([state.platforms || [], logins]);
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;

  list.innerHTML = (state.platforms || []).map((platform) => {
    const loginOk = Boolean(platform.session && logins[platform.session] && logins[platform.session].loggedIn);
    return `
    <div class="platform-row ${platform.enabled ? '' : 'is-disabled'}" data-id="${escapeHtml(platform.id)}">
      <label class="switch" title="${platform.enabled ? '停用平台' : '启用平台'}">
        <input type="checkbox" data-action="platform-toggle" ${platform.enabled ? 'checked' : ''} />
        <span class="switch-track"><span class="switch-thumb"></span></span>
      </label>
      <div class="platform-info">
        <div class="platform-name">
          ${escapeHtml(platform.name)}
          <span class="platform-type">${platformTypeLabel(platform.type)}</span>
          ${platform.builtin ? '<span class="platform-type">内置</span>' : ''}
          ${platform.session ? `<span class="platform-type ${loginOk ? 'is-ok' : 'is-need'}">${loginOk ? '已登录' : '需登录'}</span>` : ''}
        </div>
        <div class="platform-url" title="${escapeHtml(platform.url)}">${escapeHtml(platform.url)}</div>
      </div>
      <div class="platform-authority">
        <input type="number" data-action="platform-authority" value="${escapeHtml(formatAuthority(platform.authority))}" min="0.01" max="10" step="0.01" title="来源权威值：0.01～10" />
      </div>
      <div class="platform-actions">
        <button class="icon-btn" data-action="platform-edit" title="修改平台">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 20h4l11-11a2.1 2.1 0 0 0-3-3L5 17z"></path>
            <path d="M13.5 6.5l3 3"></path>
          </svg>
        </button>
        ${platform.builtin ? '' : `
        <button class="icon-btn del" data-action="platform-delete" title="删除平台">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path d="M5 7h14M9.5 7V5h5v2M7 7l1 13h8l1-13"></path>
          </svg>
        </button>`}
      </div>
    </div>
  `}).join('');
}

/* ---------------- 资料操作 ---------------- */

async function handleSync() {
  if (state.syncing) return;
  state.syncing = true;
  renderHome();
  renderSidebar();

  const result = await api.sync(Number(state.settings && state.settings.manualRangeHours) || 168);
  try {
    state = await api.getState();
  } catch (err) {
    // 下一次状态推送会覆盖
  }
  renderAll();

  if (result && result.ok) {
    const message = result.added > 0 ? `同步完成，新增 ${result.added} 条资料` : '同步完成，暂无新的相关内容';
    toast(message, result.added > 0 ? 'success' : 'warn');
  } else {
    toast((result && result.error) || '同步失败，请查看日志', 'error');
  }
}

async function handleDeleteItem(id) {
  const item = (state.items || []).find((entry) => entry.id === id);
  const confirmed = await confirmDialog({
    title: '删除这条资料？',
    body: `将删除：<div style="margin-top:8px;color:#26364f;font-weight:600;">${escapeHtml(item ? item.title : '这条资料')}</div><div style="margin-top:8px;">仅删除本机的索引记录，原网站内容不受影响。</div>`,
    confirmText: '删除',
    confirmClass: 'btn-danger-solid',
    icon: '×',
    danger: true
  });
  if (!confirmed) return;
  await api.deleteItem(id);
  state.items = (state.items || []).filter((entry) => entry.id !== id);
  selectedIds.delete(id);
  renderAll();
  toast('已删除 1 条资料', 'success');
}

async function handleFavorite(id) {
  const item = (state.items || []).find((entry) => entry.id === id);
  if (!item) return;
  const nextValue = !item.favorite;
  item.favorite = nextValue;
  renderAll();
  await api.setFavorite(id, nextValue);
  toast(nextValue ? '已加入收藏，不会自动删除' : '已取消收藏', nextValue ? 'success' : undefined);
}

async function pickTags(title, currentTags = []) {
  const tags = state.tags || [];
  if (!tags.length) {
    toast('请先创建标签，再回到资料页添加', 'info');
    setView('tags');
    return null;
  }

  const current = new Set(currentTags);
  const body = `
    <p class="setting-foot">标签只能在“标签”页创建和修改；已有标签保持选中，可继续添加其他标签。</p>
    <div class="tag-picker">
      ${tags.map((tag) => `
        <label class="tag-option" title="${current.has(tag) ? '已添加，可继续选择其他标签' : '添加此标签'}">
          <input type="checkbox" data-tag-option value="${escapeHtml(tag)}" ${current.has(tag) ? 'checked disabled' : ''} />
          <span>${escapeHtml(tag)}</span>
        </label>`).join('')}
    </div>`;
  const confirmed = await openDialog({ title, body, icon: '#', confirmText: '应用标签' });
  if (!confirmed) return null;
  return [...$('modalBody').querySelectorAll('input[data-tag-option]:checked')].map((input) => input.value);
}

async function addTagsToItems(ids, tags) {
  if (!ids.length || !tags.length) return 0;
  const result = await api.addTags(ids, tags);
  if (!result || !result.ok) return 0;
  const idSet = new Set(ids);
  for (const item of state.items || []) {
    if (idSet.has(item.id)) item.tags = [...new Set([...(item.tags || []), ...tags])];
  }
  renderAll();
  toast(`已为 ${result.count} 条资料添加标签`, 'success');
  return result.count;
}

async function handleTags(id) {
  const item = (state.items || []).find((entry) => entry.id === id);
  if (!item) return;
  const selected = await pickTags('为资料添加标签', item.tags || []);
  if (!selected) return;
  const newTags = selected.filter((tag) => !(item.tags || []).includes(tag));
  if (!newTags.length) {
    toast('没有新增标签');
    return;
  }
  await addTagsToItems([id], newTags);
}

function toggleSelection(id) {
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  renderLibrary();
}

function toggleSelectionMode() {
  selectionMode = !selectionMode;
  selectedIds.clear();
  renderLibrary();
}

function quickSelectAll() {
  const visible = getVisibleItems();
  selectionMode = true;
  selectedIds.clear();
  for (const item of visible) selectedIds.add(item.id);
  renderLibrary();
  toast(visible.length ? `已全选 ${visible.length} 条当前结果` : '当前没有可选择的资料', 'info');
}

async function handleBatchFavorite(favorite) {
  if (!selectedIds.size) return;
  const ids = [...selectedIds];
  const result = await api.batchFavorite(ids, favorite);
  if (result && result.ok) {
    for (const item of state.items || []) {
      if (selectedIds.has(item.id)) item.favorite = favorite;
    }
    selectedIds.clear();
    renderAll();
    toast(`已${favorite ? '收藏' : '取消收藏'} ${result.count} 条资料`, 'success');
  }
}

async function handleBatchTags() {
  if (!selectedIds.size) return;
  const ids = [...selectedIds];
  const tags = await pickTags(`为选中的 ${ids.length} 条资料添加标签`);
  if (!tags || !tags.length) return;
  await addTagsToItems(ids, tags);
}

async function handleExcludeMany(ids, excluded) {
  if (!ids.length) return;
  const result = await api.setExcluded(ids, excluded);
  if (!result || !result.ok) return;
  const idSet = new Set(ids);
  for (const item of state.items || []) {
    if (idSet.has(item.id)) item.excluded = excluded;
  }
  for (const id of ids) selectedIds.delete(id);
  renderAll();
  toast(
    excluded
      ? `已排除 ${result.count} 条资料，后续将减少相同或相似内容`
      : `已恢复 ${result.count} 条人事资料`,
    'success'
  );
}

async function handleBatchDelete() {
  if (!selectedIds.size) return;
  const ids = [...selectedIds];
  const confirmed = await confirmDialog({
    title: `批量删除 ${ids.length} 条资料？`,
    body: `<strong>选中的 ${ids.length} 条资料（包括收藏）都会被删除</strong>，只影响本机索引，原网站内容不受影响。`,
    confirmText: '批量删除',
    confirmClass: 'btn-danger-solid',
    danger: true,
    icon: '×'
  });
  if (!confirmed) return;

  const result = await api.batchDelete(ids);
  if (result && result.ok) {
    const idSet = new Set(ids);
    state.items = (state.items || []).filter((item) => !idSet.has(item.id));
    selectedIds.clear();
    renderAll();
    toast(`已删除 ${result.count} 条资料`, 'success');
  }
}

/* ---------------- 设置与平台 ---------------- */

async function saveSettings(patch) {
  const result = await api.updateSettings(patch);
  if (result && result.ok) {
    state.settings = result.settings;
    renderHome();
    renderSidebar();
    renderSettings();
  }
}

function updatePlatformHint() {
  const type = $('platformType').value;
  const hints = {
    feed: 'RSS / Atom：填写订阅 XML 地址。',
    html: '网页列表：填写新闻列表页，应用会提取其中的文章链接。',
    search: '关键词搜索：网址必须包含 {keyword}，检索时会被替换为关键词。'
  };
  $('platformTypeHint').textContent = hints[type];
  $('platformUrl').placeholder = type === 'search'
    ? 'https://example.com/search?q={keyword}'
    : type === 'feed' ? 'https://example.com/news.xml' : 'https://example.com/news/';
}

function openPlatformModal(platform) {
  editingPlatformId = platform ? platform.id : null;
  $('platformModalTitle').textContent = platform ? '修改检索平台' : '添加检索平台';
  $('platformName').value = platform ? platform.name : '';
  $('platformType').value = platform ? platform.type : 'feed';
  $('platformType').disabled = Boolean(platform && platform.builtin);
  $('platformUrl').value = platform ? platform.url : '';
  $('platformAuthority').value = platform ? platform.authority : 1;
  updatePlatformHint();
  $('platformMask').hidden = false;
  setTimeout(() => $('platformName').focus(), 60);
}

function closePlatformModal() {
  $('platformMask').hidden = true;
  editingPlatformId = null;
}

async function savePlatformFromModal() {
  const payload = {
    id: editingPlatformId || undefined,
    name: $('platformName').value.trim(),
    type: $('platformType').value,
    url: $('platformUrl').value.trim(),
    authority: Number($('platformAuthority').value)
  };
  const result = await api.savePlatform(payload);
  if (!result || !result.ok) {
    toast((result && result.error) || '平台保存失败', 'error');
    return;
  }

  const index = (state.platforms || []).findIndex((platform) => platform.id === result.platform.id);
  if (index >= 0) state.platforms[index] = result.platform;
  else state.platforms.push(result.platform);
  closePlatformModal();
  renderAll();
  toast(`已保存平台：${result.platform.name}`, 'success');
}

async function deletePlatform(platform) {
  const confirmed = await confirmDialog({
    title: '删除这个检索平台？',
    body: `将删除平台“${escapeHtml(platform.name)}”。已经收集的资料不会被删除。`,
    confirmText: '删除平台',
    confirmClass: 'btn-danger-solid',
    danger: true
  });
  if (!confirmed) return;
  const result = await api.removePlatform(platform.id);
  if (result && result.ok) {
    state.platforms = state.platforms.filter((entry) => entry.id !== platform.id);
    renderAll();
    toast('平台已删除', 'success');
  } else {
    toast((result && result.error) || '删除失败', 'error');
  }
}

async function handleClearAll() {
  const step1 = await confirmDialog({
    title: '确认要清除所有数据吗？',
    body: '将删除本机保存的全部资料、收藏、标签、日志与设置，并重置关键词、公司和检索平台。<strong>该操作不可恢复。</strong>',
    confirmText: '继续',
    icon: '?'
  });
  if (!step1) return;

  const step2 = await confirmDialog({
    danger: true,
    title: '！！！危险：不可逆操作！！！',
    body: '请再次确认：<strong>所有资料、收藏与自定义配置都会被永久删除</strong>，不会进入回收站，也无法通过任何方式找回。',
    confirmText: '我明白，继续',
    icon: '!'
  });
  if (!step2) return;

  const step3 = await openDialog({
    danger: true,
    title: '免责声明',
    body: '本操作将永久删除本机数据库中的人事资料、收藏记录、标签与同步日志，并把 <strong>keyword.txt</strong> 重置为默认关键词，公司列表清空，检索平台及权威值恢复默认。<br><br>操作由您本人主动发起，删除后应用无法恢复任何数据。请输入 <strong>我确认阅读并删除</strong> 以完成最终确认。',
    confirmText: '删除全部数据',
    requireInput: '我确认阅读并删除',
    inputHint: '需逐字输入「我确认阅读并删除」才能继续',
    icon: '!'
  });
  if (!step3) return;

  const result = await api.clearAll();
  if (!result || !result.ok) {
    toast('清除失败，请稍后重试', 'error');
    return;
  }
  try {
    state = await api.getState();
  } catch (err) {
    state.items = [];
    state.logs = [];
  }
  visibleCount = 30;
  activeTab = 'recent';
  filters = { search: '', company: '', source: '', category: '', tag: '' };
  selectionMode = false;
  selectedIds.clear();
  $('searchInput').value = '';
  $('btnClearSearch').hidden = true;
  keywordDirty = false;
  document.querySelectorAll('.filter-chip').forEach((chip) => {
    chip.classList.toggle('is-active', chip.dataset.cat === '');
  });
  renderAll();
  setView('home');
  toast('所有数据已清除', 'success');
}

/* ---------------- 事件绑定 ---------------- */

function onFilterChanged() {
  visibleCount = 30;
  selectedIds.clear();
  renderLibrary();
}

function bindEvents() {
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.addEventListener('click', () => setView(item.dataset.view));
  });

  $('btnSync').addEventListener('click', handleSync);
  $('manualRange').addEventListener('change', async (event) => {
    const hours = Number(event.target.value) || 168;
    await saveSettings({ manualRangeHours: hours });
    toast(`手动同步范围已设为${describeRange(hours)}`, 'success');
  });
  $('debugMode').addEventListener('change', async (event) => {
    const on = event.target.checked;
    await saveSettings({ debugMode: on });
    toast(on ? '调试模式已开启，详细日志写入 Runlog.log' : '调试模式已关闭', 'success');
  });
  $('btnOpenRunLog').addEventListener('click', async () => {
    const result = await api.openRunLog();
    if (result && !result.ok) toast(result.error || '无法打开日志文件', 'error');
  });
  $('btnGoAutoSync').addEventListener('click', () => {
    setView('settings');
    const panel = $('settingsAuto');
    panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    panel.classList.add('is-flash');
    setTimeout(() => panel.classList.remove('is-flash'), 1400);
  });

  $('btnClearLogs').addEventListener('click', async () => {
    await api.clearLogs();
    state.logs = [];
    renderLogs();
    toast('日志已清空');
  });

  document.querySelectorAll('#libraryTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      activeTab = tab.dataset.tab;
      selectedIds.clear();
      visibleCount = 30;
      renderLibrary();
    });
  });

  $('searchInput').addEventListener('input', (event) => {
    filters.search = event.target.value;
    $('btnClearSearch').hidden = !filters.search;
    onFilterChanged();
  });
  $('btnClearSearch').addEventListener('click', () => {
    filters.search = '';
    $('searchInput').value = '';
    $('btnClearSearch').hidden = true;
    onFilterChanged();
  });
  $('companySelect').addEventListener('change', (event) => {
    filters.company = event.target.value;
    onFilterChanged();
  });
  $('sourceSelect').addEventListener('change', (event) => {
    filters.source = event.target.value;
    onFilterChanged();
  });
  $('tagSelect').addEventListener('change', (event) => {
    filters.tag = event.target.value;
    onFilterChanged();
  });
  $('categoryChips').addEventListener('click', (event) => {
    const chip = event.target.closest('.filter-chip');
    if (!chip) return;
    filters.category = chip.dataset.cat;
    document.querySelectorAll('.filter-chip').forEach((item) => {
      item.classList.toggle('is-active', item === chip);
    });
    onFilterChanged();
  });

  $('btnLoadMore').addEventListener('click', () => {
    visibleCount += 30;
    renderLibrary();
  });
  $('btnMultiSelect').addEventListener('click', toggleSelectionMode);
  $('btnQuickSelectAll').addEventListener('click', quickSelectAll);
  $('btnExitMulti').addEventListener('click', toggleSelectionMode);
  $('btnSelectAll').addEventListener('click', () => {
    const visible = getVisibleItems();
    const allSelected = visible.length > 0 && visible.every((item) => selectedIds.has(item.id));
    for (const item of visible) {
      if (allSelected) selectedIds.delete(item.id);
      else selectedIds.add(item.id);
    }
    renderLibrary();
  });
  $('btnBulkFavorite').addEventListener('click', () => handleBatchFavorite(true));
  $('btnBulkUnfavorite').addEventListener('click', () => handleBatchFavorite(false));
  $('btnBulkTag').addEventListener('click', handleBatchTags);
  $('btnBulkExclude').addEventListener('click', () => handleExcludeMany([...selectedIds], true));
  $('btnBulkRestore').addEventListener('click', () => handleExcludeMany([...selectedIds], false));
  $('btnBulkDelete').addEventListener('click', handleBatchDelete);

  $('itemList').addEventListener('click', (event) => {
    const card = event.target.closest('.news-card');
    if (!card) return;
    const actionEl = event.target.closest('[data-action]');
    const id = card.dataset.id;
    if (!actionEl) {
      if (selectionMode) toggleSelection(id);
      return;
    }

    const action = actionEl.dataset.action;
    if (action === 'open') {
      event.preventDefault();
      if (!selectionMode) api.openLink(actionEl.getAttribute('href'));
    } else if (action === 'fav') {
      handleFavorite(id);
    } else if (action === 'del') {
      handleDeleteItem(id);
    } else if (action === 'tag') {
      handleTags(id);
    } else if (action === 'exclude') {
      handleExcludeMany([id], true);
    } else if (action === 'restore') {
      handleExcludeMany([id], false);
    } else if (action === 'select') {
      toggleSelection(id);
    }
  });

  $('autoSyncToggle').addEventListener('change', (event) => {
    saveSettings({ autoSyncEnabled: event.target.checked });
  });

  const intervalRange = $('intervalRange');
  intervalRange.addEventListener('pointerdown', () => { draggingRange = true; });
  intervalRange.addEventListener('input', () => {
    $('intervalText').textContent = formatInterval(Number(intervalRange.value));
  });
  intervalRange.addEventListener('change', () => {
    draggingRange = false;
    saveSettings({ intervalHours: Number(intervalRange.value) });
  });
  intervalRange.addEventListener('pointerup', () => { draggingRange = false; });

  const retentionRange = $('retentionRange');
  retentionRange.addEventListener('pointerdown', () => { draggingRange = true; });
  retentionRange.addEventListener('input', () => {
    $('retentionText').textContent = `${retentionRange.value} 天`;
  });
  retentionRange.addEventListener('change', () => {
    draggingRange = false;
    saveSettings({ retentionDays: Number(retentionRange.value) });
  });
  retentionRange.addEventListener('pointerup', () => { draggingRange = false; });

  $('keywordEditor').addEventListener('input', () => { keywordDirty = true; });
  $('companyEditor').addEventListener('input', () => { keywordDirty = true; });

  $('btnSaveKeyword').addEventListener('click', async () => {
    const result = await api.saveKeywords({
      keywordsText: $('keywordEditor').value,
      companiesText: $('companyEditor').value
    });
    if (result && result.ok) {
      keywordDirty = false;
      state.keywords = result.keywords;
      state.companies = result.companies;
      $('keywordEditor').value = result.keywords.join('\n');
      $('companyEditor').value = result.companies.join('\n');
      renderAll();
      toast(`已保存 ${result.keywords.length} 个关键词、${result.companies.length} 个公司`, 'success');
    } else {
      toast((result && result.error) || '保存失败', 'error');
    }
  });

  $('btnReloadKeyword').addEventListener('click', async () => {
    const result = await api.reloadKeywords();
    if (result && result.ok) {
      keywordDirty = false;
      state.keywords = result.keywords;
      state.companies = result.companies;
      $('keywordEditor').value = result.keywords.join('\n');
      $('companyEditor').value = result.companies.join('\n');
      renderAll();
      toast(`已载入 ${result.keywords.length} 个关键词、${result.companies.length} 个公司`, 'success');
    } else {
      toast('重新载入失败', 'error');
    }
  });

  $('btnOpenKeyword').addEventListener('click', async () => {
    const result = await api.openKeywordFile();
    if (!result || !result.ok) toast('未能打开关键词文件，请检查路径', 'error');
  });

  $('btnAddPlatform').addEventListener('click', () => openPlatformModal(null));

  $('loginList').addEventListener('click', async (event) => {
    const action = event.target.dataset.loginAction;
    if (!action) return;
    const key = event.target.dataset.key;
    if (action === 'login') {
      const result = await api.loginSession(key);
      if (!result || !result.ok) {
        toast((result && result.error) || '无法打开登录窗口', 'error');
        return;
      }
      toast('请在弹出窗口完成登录，关闭窗口后自动检测状态', 'info');
      return;
    }
    if (action === 'logout') {
      const confirmed = await confirmDialog({
        title: '退出该平台登录？',
        body: '将清除本机保存的登录状态，之后需要重新登录才能检索该平台。',
        confirmText: '退出登录',
        confirmClass: 'btn-danger-solid'
      });
      if (!confirmed) return;
      const result = await api.logoutSession(key);
      if (result && result.ok) {
        state = await api.getState();
        renderAll();
        toast('已退出登录', 'success');
      } else {
        toast((result && result.error) || '退出登录失败', 'error');
      }
    }
  });

  $('btnCreateTag').addEventListener('click', handleCreateTag);
  $('newTagInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') handleCreateTag();
  });
  $('tagCompanySelect').addEventListener('change', renderTagsPage);
  $('btnCompanyTag').addEventListener('click', handleCompanyTag);
  $('tagManagerList').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-tag-action]');
    if (!button) return;
    const name = button.dataset.name;
    if (button.dataset.tagAction === 'rename') await handleRenameTag(name);
    if (button.dataset.tagAction === 'delete') await handleDeleteTag(name);
  });

  $('platformType').addEventListener('change', updatePlatformHint);
  $('btnPlatformCancel').addEventListener('click', closePlatformModal);
  $('btnPlatformSave').addEventListener('click', savePlatformFromModal);
  $('platformMask').addEventListener('click', (event) => {
    if (event.target === $('platformMask')) closePlatformModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('platformMask').hidden) closePlatformModal();
  });

  $('platformList').addEventListener('change', async (event) => {
    const row = event.target.closest('.platform-row');
    if (!row) return;
    const id = row.dataset.id;
    if (event.target.dataset.action === 'platform-toggle') {
      const result = await api.savePlatform({ id, enabled: event.target.checked });
      if (!result || !result.ok) toast('平台状态保存失败', 'error');
    } else if (event.target.dataset.action === 'platform-authority') {
      const value = Number(event.target.value);
      if (!Number.isFinite(value) || value < 0.01 || value > 10) {
        toast('权威值必须在 0.01～10 之间', 'error');
        renderPlatforms();
        return;
      }
      const result = await api.savePlatform({ id, authority: value });
      if (result && result.ok) {
        state = await api.getState();
        renderAll();
        toast(`权威值已调整为 ${result.platform.authority}`, 'success');
      } else {
        toast((result && result.error) || '权威值保存失败', 'error');
      }
    }
  });

  $('platformList').addEventListener('click', (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const row = actionEl.closest('.platform-row');
    if (!row) return;
    const platform = (state.platforms || []).find((entry) => entry.id === row.dataset.id);
    if (!platform) return;
    if (actionEl.dataset.action === 'platform-edit') openPlatformModal(platform);
    if (actionEl.dataset.action === 'platform-delete') deletePlatform(platform);
  });

  $('btnClearAll').addEventListener('click', handleClearAll);
  $('btnCheckUpdate').addEventListener('click', handleCheckUpdate);
  $('btnOpenRepo').addEventListener('click', () => {
    api.openLink('https://github.com/ted-li-git/HR-OUTLOOK/releases');
  });
  $('modalMask').addEventListener('click', (event) => {
    if (event.target === $('modalMask')) closeModal(false);
  });
}

async function init() {
  bindEvents();
  try {
    state = await api.getState();
  } catch (err) {
    toast('无法读取应用数据', 'error');
  }
  renderAll();
  setView('home');

  if (api && typeof api.onState === 'function') {
    api.onState((nextState) => {
      state = nextState;
      renderAll();
    });
  }

  setInterval(() => {
    if (activeView === 'home') {
      renderHome();
      renderSidebar();
    } else if (activeView === 'settings') {
      $('nextSyncText').textContent = state.settings.autoSyncEnabled
        ? `下次自动同步：${formatNextSync(state.nextSyncAt)}`
        : '自动同步已关闭，仍可随时手动同步';
    }
  }, 30000);
}

init();
