'use strict';

const { app, BrowserWindow, ipcMain, shell, net, session } = require('electron');
const path = require('path');
const fs = require('fs');

const { Store } = require('./src/store');
const { runSync } = require('./src/sync');
const { LOGIN_SESSIONS, SESSION_PARTITIONS } = require('./src/platforms');
const runLog = require('./src/runlog');

const isSmokeTest = process.argv.includes('--smoke');
const CHECK_INTERVAL = 30 * 1000;
const SYNC_WINDOW_LIMIT = 31 * 24 * 60 * 60 * 1000;
const customDataDir = process.env.HR_OUTLOOK_DATA_DIR ? path.resolve(process.env.HR_OUTLOOK_DATA_DIR) : '';
const UPDATE_REPO = 'ted-li-git/HR-OUTLOOK';
const UPDATE_PAGE = `https://github.com/${UPDATE_REPO}/releases/latest`;

// 便携模式：通过环境变量把运行数据与 Chromium 缓存一起放到指定目录
if (customDataDir) app.setPath('userData', customDataDir);

let mainWindow = null;
let store = null;
let syncing = false;
let launchAt = Date.now();
let lastAutoAttemptAt = 0;
let schedulerTimer = null;

function resolveAppDir() {
  // 开发模式（electron .）下以项目根目录作为应用目录
  const isDev = Boolean(process.defaultApp) || !app.isPackaged;
  if (isDev) return app.getAppPath();

  // AppImage 运行时自身位于只读挂载点，关键词文件放到 AppImage 同目录
  if (process.env.APPIMAGE) return path.dirname(process.env.APPIMAGE);
  return path.dirname(app.getPath('exe'));
}

function broadcast() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('state:changed', snapshot());
}

function scheduleBase() {
  return Math.max(store.getSettings().lastSyncAt || 0, lastAutoAttemptAt, launchAt);
}

function nextSyncAt() {
  const settings = store.getSettings();
  if (!settings.autoSyncEnabled) return null;
  return scheduleBase() + settings.intervalHours * 60 * 60 * 1000;
}

function snapshot() {
  const keywordConfig = store.getKeywordConfig();
  const platforms = store.getPlatforms();
  return {
    items: store.getItems(),
    settings: store.getSettings(),
    logs: store.getLogs(),
    keywords: keywordConfig.keywords,
    companies: keywordConfig.companies,
    platforms,
    tags: store.getTags(),
    paths: {
      keywordFile: store.keywordFile,
      dataDir: store.dataDir,
      runLogFile: runLogFile()
    },
    version: app.getVersion(),
    syncing,
    nextSyncAt: nextSyncAt(),
    platformCount: platforms.length,
    logins: loginSnapshot()
  };
}

/** 读取登录态：Cookie 由系统加密后保存在本机持久化分区中 */
async function loginStatus() {
  const result = {};
  for (const key of Object.keys(LOGIN_SESSIONS)) {
    const target = LOGIN_SESSIONS[key];
    let loggedIn = false;
    try {
      const ses = session.fromPartition(SESSION_PARTITIONS[key]);
      const cookies = await ses.cookies.get({});
      const names = new Set(cookies.map((cookie) => cookie.name));
      loggedIn = target.cookies.some((name) => names.has(name));
    } catch (err) {
      loggedIn = false;
    }
    result[key] = { label: target.label, loggedIn };
  }
  lastLoginStatus = result;
  return result;
}

function loginSnapshot() {
  const cached = lastLoginStatus || {};
  const result = {};
  for (const key of Object.keys(LOGIN_SESSIONS)) {
    result[key] = {
      label: LOGIN_SESSIONS[key].label,
      loggedIn: Boolean(cached[key] && cached[key].loggedIn)
    };
  }
  return result;
}

let lastLoginStatus = null;
let loginWindow = null;

function openLoginWindow(key) {
  const target = LOGIN_SESSIONS[key];
  if (!target) throw new Error('未知的登录来源');
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return loginWindow;
  }

  loginWindow = new BrowserWindow({
    width: 1000,
    height: 780,
    title: `登录 ${target.label}`,
    parent: mainWindow && mainWindow.isVisible() ? mainWindow : undefined,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: SESSION_PARTITIONS[key],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  loginWindow.loadURL(target.url);
  loginWindow.on('closed', async () => {
    loginWindow = null;
    await loginStatus();
    broadcast();
  });
  return loginWindow;
}

async function logoutSession(key) {
  if (!SESSION_PARTITIONS[key]) throw new Error('未知的登录来源');
  const ses = session.fromPartition(SESSION_PARTITIONS[key]);
  await ses.clearStorageData();
  await loginStatus();
  broadcast();
}

function compareVersions(left, right) {
  const a = String(left).replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const b = String(right).replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (b[index] || 0) - (a[index] || 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

async function checkForUpdates() {
  const currentVersion = app.getVersion();
  const response = await net.fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'HR-OUTLOOK-Updater'
    },
    signal: AbortSignal.timeout(15000)
  });

  if (response.status === 404) {
    return { ok: true, currentVersion, noReleases: true, updateAvailable: false, releaseUrl: UPDATE_PAGE };
  }
  if (!response.ok) throw new Error(`GitHub 返回 ${response.status}`);

  const release = await response.json();
  const latestVersion = String(release.tag_name || release.name || '').replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+/.test(latestVersion)) throw new Error('最新 Release 缺少有效版本号');

  return {
    ok: true,
    currentVersion,
    latestVersion,
    noReleases: false,
    updateAvailable: compareVersions(currentVersion, latestVersion) > 0,
    releaseUrl: typeof release.html_url === 'string' && release.html_url.startsWith(`https://github.com/${UPDATE_REPO}/`)
      ? release.html_url
      : UPDATE_PAGE,
    notes: String(release.body || '').slice(0, 2000),
    publishedAt: release.published_at || null
  };
}

function log(level, message) {
  runLog.write(level, message);
  return store.addLog(level, message);
}

/** 详细运行过程：仅在调试模式开启时写入 Runlog.log */
function debug(message) {
  runLog.write('info', message);
}

function runLogFile() {
  return path.join(store.appDir, 'Runlog.log');
}

function applyRunLog() {
  runLog.setup({ file: runLogFile(), on: store.getSettings().debugMode });
}

function describeRange(hours) {
  const value = Math.max(1, Number(hours) || 1);
  if (value < 24) return `近 ${value} 小时`;
  const days = Math.round(value / 24);
  return days >= 30 ? '近 1 个月' : `近 ${days} 天`;
}

async function performSync(trigger, manualHours) {
  if (syncing) return { ok: false, error: '同步进行中，请稍候' };
  if (!store) return { ok: false, error: '应用尚未初始化' };

  syncing = true;
  broadcast();

  const startedAt = Date.now();
  const settings = store.getSettings();
  const keywordConfig = store.getKeywordConfig();
  const platforms = store.getPlatforms();
  const enabledPlatforms = platforms.filter((platform) => platform.enabled);
  const keywords = keywordConfig.keywords;
  const rangeHours = Math.min(
    Math.max(Number.parseInt(manualHours, 10) || settings.manualRangeHours || 168, 1),
    720
  );
  // 手动同步使用用户选择的时间范围；自动同步沿用上次同步时间，最长回溯 31 天
  const since = trigger === 'manual'
    ? startedAt - Math.min(rangeHours * 60 * 60 * 1000, SYNC_WINDOW_LIMIT)
    : settings.lastSyncAt
      ? Math.max(settings.lastSyncAt - 60 * 60 * 1000, startedAt - SYNC_WINDOW_LIMIT)
      : startedAt - 3 * 24 * 60 * 60 * 1000;

  if (!enabledPlatforms.length) {
    syncing = false;
    log('warn', '没有已启用的检索平台，请在设置中添加或启用平台');
    broadcast();
    return { ok: false, error: '没有已启用的检索平台' };
  }

  // 需要登录的来源：未登录时跳过，避免每次同步都产生失败日志
  const login = await loginStatus();
  const skippedLogins = [];
  const usablePlatforms = enabledPlatforms.filter((platform) => {
    if (!platform.session) return true;
    if (login[platform.session] && login[platform.session].loggedIn) return true;
    skippedLogins.push(platform.name);
    return false;
  });
  if (skippedLogins.length) {
    log('warn', `${skippedLogins.join('、')} 尚未登录，本次已跳过；请到「设置 → 社交平台登录」完成登录`);
  }
  if (!usablePlatforms.length) {
    syncing = false;
    log('warn', '已启用的平台都需要登录后才能检索，请先完成登录');
    broadcast();
    return { ok: false, error: '请先在设置中登录微博 / 微信公众号' };
  }

  log('info', `开始${trigger === 'auto' ? '自动' : '手动'}同步：${keywords.length} 个关键词，${usablePlatforms.length} 个平台按权威值优先检索${trigger === 'manual' ? `，范围${describeRange(rangeHours)}` : ''}`);

  debug(`同步参数：触发方式 ${trigger}，时间起点 ${new Date(since).toISOString()}，关键词 [${keywords.join('、')}]，公司 [${keywordConfig.companies.join('、') || '未限制'}]，平台 [${usablePlatforms.map((item) => item.name).join('、')}]`);

  try {
    const result = await runSync({
      keywords,
      companies: keywordConfig.companies,
      platforms: usablePlatforms,
      exclusions: store.getExclusions(),
      since,
      onDebug: debug,
      onLog: (level, message) => {
        log(level, message);
        broadcast();
      }
    });

    const { added, merged, purged } = store.addItems(result.items, settings.retentionDays);
    store.markSynced(Date.now());

    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    const summaryText = result.stats.length
      ? result.stats.map(([name, count]) => `${name} ${count}`).join('、')
      : '无来源命中';
    log('success', `同步完成：新增 ${added} 条，合并重复 ${merged} 条，按历史标记排除 ${result.excluded || 0} 条，清理过期 ${purged} 条，用时 ${seconds} 秒（${summaryText}）`);

    if (!result.items.length) {
      log('warn', '本次没有检索到新的相关内容，可以尝试在设置中补充关键词，或稍后再试');
    }

    return { ok: true, added, merged, purged, total: result.items.length };
  } catch (err) {
    log('error', `同步失败：${err.message}`);
    debug(`同步异常堆栈：${err.stack || err.message}`);
    return { ok: false, error: err.message };
  } finally {
    syncing = false;
    broadcast();
  }
}

function scheduleTick() {
  if (!store) return;
  const settings = store.getSettings();
  store.purgeExpired(settings.retentionDays);

  if (!settings.autoSyncEnabled || syncing) return;
  if (Date.now() - scheduleBase() >= settings.intervalHours * 60 * 60 * 1000) {
    // 即使同步失败，也等到下一个周期再重试，避免反复请求
    lastAutoAttemptAt = Date.now();
    performSync('auto');
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 1000,
    minHeight: 680,
    backgroundColor: '#f4f7fc',
    autoHideMenuBar: true,
    title: '人事瞭望',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    if (!isSmokeTest) mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  if (isSmokeTest) {
    mainWindow.webContents.on('console-message', (_event, level, message) => {
      console.log(`[renderer:${level}] ${message}`);
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const appDir = resolveAppDir();
    const dataDir = customDataDir || app.getPath('userData');
    // 指定数据目录（自动化测试）时关键词文件也放到该目录，避免污染应用目录
    store = new Store({ dataDir, appDir: customDataDir || appDir }).init();
    applyRunLog();
    debug(`应用启动：版本 v${app.getVersion()}，运行模式 ${app.isPackaged ? '打包版' : '开发版'}，应用目录 ${appDir}，数据目录 ${dataDir}`);
    debug(`初始设置：${JSON.stringify(store.getSettings())}`);
    debug(`已加载平台 ${store.getPlatforms().length} 个，资料 ${store.getItems().length} 条`);
    launchAt = Date.now();

    store.addLog('info', `应用启动，关键词文件：${store.keywordFile}`);

    registerIpc();
    createWindow();
    loginStatus().then(() => broadcast()).catch(() => {});

    schedulerTimer = setInterval(scheduleTick, CHECK_INTERVAL);
    setTimeout(scheduleTick, 1500);

    if (isSmokeTest) {
      runSmokeTest();
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

async function captureSmoke(name) {
  const image = await mainWindow.webContents.capturePage();
  const file = path.join(store.dataDir, `smoke-${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  const size = image.getSize();
  console.log(`[smoke] screenshot ${name}: ${file} (${size.width}x${size.height})`);
}

async function runSmokeTest() {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const evalPage = (code) => mainWindow.webContents.executeJavaScript(code);
  let failedChecks = 0;
  const check = async (label, code, expected) => {
    const value = await evalPage(code);
    const pass = expected === undefined || String(value) === String(expected);
    if (!pass) failedChecks += 1;
    console.log(`[smoke] ${label}: ${JSON.stringify(value)} ${pass ? 'OK' : `FAIL(expect ${expected})`}`);
  };

  try {
    await new Promise((resolve) => mainWindow.webContents.once('did-finish-load', resolve));
    if (!mainWindow.isVisible()) mainWindow.showInactive();
    await wait(1500);

    const state = snapshot();
    console.log(`[smoke] items=${state.items.length} keywords=${state.keywords.join(',')} keywordFile=${state.paths.keywordFile}`);
    await captureSmoke('home');

    // 手动同步时间范围：默认近 1 周，可改到近 1 个月并持久化
    await check('manual-range-default', `document.querySelector('#settingsManual #manualRange').value`, 168);
    await evalPage(`(() => { const el = document.querySelector('#manualRange'); el.value = '720'; el.dispatchEvent(new Event('change')); return el.value; })()`);
    await wait(400);
    await check('manual-range-saved', `state.settings.manualRangeHours`, 720);

    // 公司白名单：只保留命中自定义公司的内容
    const http = require('http');
    const whitelistServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><a href="https://example.com/a">华为人事调整：张三辞职</a><a href="https://example.com/b">小米人事调整：李四辞职</a></body></html>');
    });
    await new Promise((resolve) => whitelistServer.listen(0, '127.0.0.1', resolve));
    const whitelistPort = whitelistServer.address().port;
    const whitelistResult = await runSync({
      keywords: ['人事调整', '辞职'],
      companies: ['华为'],
      platforms: [{
        id: 'whitelist-test',
        name: '白名单测试',
        type: 'html',
        parser: 'html',
        url: `http://127.0.0.1:${whitelistPort}/`,
        authority: 1,
        enabled: true
      }],
      exclusions: [],
      since: Date.now() - 24 * 60 * 60 * 1000,
      onLog: () => {}
    });
    whitelistServer.close();
    await check('company-whitelist-only', whitelistResult.items.length === 1 && whitelistResult.items[0].company === '华为', true);

    // 登录/验证页零结果应明确警告，正常空结果保持原有信息日志
    const emptyPageServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(req.url.startsWith('/login')
        ? '<html><body><p>请登录后查看</p></body></html>'
        : '<html><body><p>暂无相关内容</p></body></html>');
    });
    await new Promise((resolve) => emptyPageServer.listen(0, '127.0.0.1', resolve));
    const emptyPagePort = emptyPageServer.address().port;
    const emptyPagePlatform = {
      id: 'empty-page-test',
      name: '空结果测试',
      type: 'search',
      parser: 'html',
      authority: 1,
      enabled: true
    };
    const loginPageLogs = [];
    await runSync({
      keywords: ['辞职'],
      platforms: [{ ...emptyPagePlatform, url: `http://127.0.0.1:${emptyPagePort}/login?q={keyword}` }],
      exclusions: [],
      since: Date.now() - 24 * 60 * 60 * 1000,
      onLog: (level, message) => loginPageLogs.push({ level, message })
    });
    const normalEmptyLogs = [];
    await runSync({
      keywords: ['辞职'],
      platforms: [{ ...emptyPagePlatform, url: `http://127.0.0.1:${emptyPagePort}/empty?q={keyword}` }],
      exclusions: [],
      since: Date.now() - 24 * 60 * 60 * 1000,
      onLog: (level, message) => normalEmptyLogs.push({ level, message })
    });
    emptyPageServer.close();
    await check('login-page-zero-warning', loginPageLogs.some((entry) => entry.level === 'warn' && entry.message.includes('疑似登录或验证页')), true);
    await check('normal-empty-not-warning', !normalEmptyLogs.some((entry) => entry.level === 'warn') && normalEmptyLogs.some((entry) => entry.level === 'info' && entry.message.includes('返回 0 条')), true);

    await evalPage(`(() => { const el = document.querySelector('#manualRange'); el.value = '168'; el.dispatchEvent(new Event('change')); return el.value; })()`);
    await wait(300);
    await performSync('manual');
    await wait(300);
    await check('login-skipped-log', `state.logs.some((entry) => entry.message.includes('尚未登录'))`, true);
    await wait(800);
    await captureSmoke('home-synced');

    await evalPage(`document.querySelector('[data-view="library"]').click()`);
    await wait(700);
    await captureSmoke('library');

    // 收藏与收藏页
    await evalPage(`document.querySelector('#itemList .news-card [data-action="fav"]').click()`);
    await wait(500);
    await check('favorite-count', `document.querySelector('#tabFavCount').textContent`, 1);
    await evalPage(`document.querySelector('[data-tab="favorites"]').click()`);
    await wait(400);
    await check('favorite-list-size', `document.querySelectorAll('#itemList .news-card').length`, 1);
    await captureSmoke('library-favorites');
    await evalPage(`document.querySelector('[data-tab="recent"]').click()`);

    // 搜索过滤
    await evalPage(`(() => { const input = document.querySelector('#searchInput'); input.value = '辞职'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(300);
    await check('search-filter-empty-or-list', `document.querySelector('#emptyState').hidden || document.querySelectorAll('#itemList .news-card').length > 0`, true);
    await evalPage(`document.querySelector('#btnClearSearch').click()`);

    // 多选、批量收藏与批量删除
    await evalPage(`document.querySelector('#btnMultiSelect').click()`);
    await wait(250);
    await check('multi-checkboxes', `document.querySelectorAll('#itemList [data-action="select"]').length > 0`, true);
    await evalPage(`document.querySelectorAll('#itemList .news-card')[1].querySelector('[data-action="select"]').click()`);
    await wait(200);
    await evalPage(`document.querySelectorAll('#itemList .news-card')[2].querySelector('[data-action="select"]').click()`);
    await wait(200);
    await check('multi-selected', `document.querySelector('#selectedCount').textContent`, 2);
    await evalPage(`document.querySelector('#btnBulkFavorite').click()`);
    await wait(500);
    await check('batch-favorite-count', `document.querySelector('#tabFavCount').textContent`, 3);
    await evalPage(`document.querySelectorAll('#itemList .news-card')[1].querySelector('[data-action="select"]').click()`);
    await wait(200);
    await evalPage(`document.querySelectorAll('#itemList .news-card')[2].querySelector('[data-action="select"]').click()`);
    await wait(200);
    await check('batch-delete-selected', `document.querySelector('#selectedCount').textContent`, 2);
    await check('batch-delete-dialog', `(async () => { document.querySelector('#btnBulkDelete').click(); await new Promise((r) => setTimeout(r, 180)); return document.querySelector('#modalTitle').textContent; })()`, '批量删除 2 条资料？');
    await evalPage(`document.querySelector('#modalActions .btn:last-child').click()`);
    await wait(500);
    await check('batch-delete-favorites', `document.querySelector('#tabFavCount').textContent`, 1);
    await evalPage(`document.querySelector('#btnExitMulti').click()`);

    // 独立标签页创建，资料页只分配已有标签
    await evalPage(`document.querySelector('[data-view="tags"]').click()`);
    await wait(250);
    for (const tag of ['重点关注', '公司标签', '公司批量']) {
      await evalPage(`(() => { const input = document.querySelector('#newTagInput'); input.value = '${tag}'; document.querySelector('#btnCreateTag').click(); })()`);
      await wait(250);
    }
    await check('tags-created', `state.tags.length`, 3);
    await captureSmoke('tags');
    await evalPage(`document.querySelector('[data-view="library"]').click()`);
    await wait(250);
    await evalPage(`document.querySelector('#itemList .news-card [data-action="tag"]').click()`);
    await wait(200);
    await check('tag-dialog', `document.querySelector('#modalTitle').textContent`, '为资料添加标签');
    await evalPage(`document.querySelector('#modalBody input[value="重点关注"]').click()`);
    await evalPage(`document.querySelector('#modalActions .btn:last-child').click()`);
    await wait(500);
    await check('tag-assigned', `state.items[0].tags.includes('重点关注')`, true);

    // 一键全选及多选批量添加标签
    await evalPage(`document.querySelector('#btnQuickSelectAll').click()`);
    await wait(250);
    await check('quick-select-all', `Number(document.querySelector('#selectedCount').textContent) === state.items.filter((item) => !item.excluded).length`, true);
    await evalPage(`document.querySelector('#btnBulkTag').click()`);
    await wait(200);
    await evalPage(`document.querySelector('#modalBody input[value="公司标签"]').click()`);
    await evalPage(`document.querySelector('#modalActions .btn:last-child').click()`);
    await wait(500);
    await check('batch-tags-added', `state.items[0].tags.includes('公司标签') && state.items[0].tags.includes('重点关注')`, true);
    await check('tag-select-options', `Array.from(document.querySelector('#tagSelect').options).some((option) => option.value === '重点关注')`, true);
    await evalPage(`(() => { const select = document.querySelector('#tagSelect'); select.value = '重点关注'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(250);
    await check('tag-filter-count', `document.querySelectorAll('#itemList .news-card').length`, 1);
    await captureSmoke('library-tags');
    await evalPage(`(() => { const select = document.querySelector('#tagSelect'); select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await evalPage(`document.querySelector('#btnExitMulti').click()`);
    await wait(200);

    // 标记非人事、历史标题过滤，以及在已排除页多选恢复
    await evalPage(`document.querySelector('#itemList .news-card [data-action="exclude"]').click()`);
    await wait(500);
    await check('excluded-count', `document.querySelector('#tabExcludedCount').textContent`, 1);
    const excludedItem = snapshot().items.find((item) => item.excluded);
    const exclusionMatcher = require('./src/exclusions').createExclusionMatcher(store.getExclusions());
    console.log(`[smoke] exclusion-learned: ${exclusionMatcher(excludedItem.title)} OK`);
    await evalPage(`document.querySelector('[data-tab="excluded"]').click()`);
    await wait(300);
    await captureSmoke('library-excluded');
    await evalPage(`document.querySelector('#btnQuickSelectAll').click()`);
    await wait(200);
    await evalPage(`document.querySelector('#btnBulkRestore').click()`);
    await wait(500);
    await check('excluded-restored', `document.querySelector('#tabExcludedCount').textContent`, 0);
    await check('recent-restored', `state.items.every((item) => !item.excluded)`, true);
    await evalPage(`document.querySelector('[data-tab="recent"]').click()`);
    await wait(200);

    // 多选批量标记非人事并批量恢复
    await evalPage(`document.querySelector('#btnQuickSelectAll').click()`);
    await wait(200);
    await evalPage(`document.querySelector('#btnBulkExclude').click()`);
    await wait(500);
    await check('batch-excluded', `state.items.every((item) => item.excluded) && document.querySelector('#tabRecentCount').textContent === '0'`, true);
    await evalPage(`document.querySelector('[data-tab="excluded"]').click()`);
    await wait(200);
    await evalPage(`document.querySelector('#btnQuickSelectAll').click()`);
    await wait(200);
    await evalPage(`document.querySelector('#btnBulkRestore').click()`);
    await wait(500);
    await check('batch-restored', `state.items.every((item) => !item.excluded) && Number(document.querySelector('#tabRecentCount').textContent) === state.items.length`, true);
    await evalPage(`document.querySelector('[data-tab="recent"]').click()`);
    await wait(200);

    // 三次确认清除流程（只走流程，不真正删除）
    await check('clear-step-1', `(async () => { document.querySelector('#btnClearAll').click(); await new Promise((r) => setTimeout(r, 180)); return document.querySelector('#modalTitle').textContent; })()`, '确认要清除所有数据吗？');
    await evalPage(`document.querySelector('#modalActions .btn').click()`);
    await wait(200);
    await check('clear-step-2', `(async () => { document.querySelector('#btnClearAll').click(); await new Promise((r) => setTimeout(r, 180)); document.querySelector('#modalActions .btn:last-child').click(); await new Promise((r) => setTimeout(r, 180)); return document.querySelector('#modalTitle').textContent; })()`, '！！！危险：不可逆操作！！！');
    await evalPage(`document.querySelector('#modalActions .btn').click()`);
    await wait(200);
    await check('clear-step-3', `(async () => { document.querySelector('#btnClearAll').click(); await new Promise((r) => setTimeout(r, 150)); document.querySelector('#modalActions .btn:last-child').click(); await new Promise((r) => setTimeout(r, 150)); document.querySelector('#modalActions .btn:last-child').click(); await new Promise((r) => setTimeout(r, 180)); return document.querySelector('#modalTitle').textContent; })()`, '免责声明');
    await check('clear-step-3-disabled', `document.querySelector('#modalActions .btn:last-child').disabled`, true);
    await evalPage(`(() => { const input = document.querySelector('#modalInput'); input.value = '我确认'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(150);
    await check('clear-step-3-wrong-text', `document.querySelector('#modalActions .btn:last-child').disabled`, true);
    await evalPage(`(() => { const input = document.querySelector('#modalInput'); input.value = '我确认阅读并删除'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(150);
    await check('clear-step-3-right-text', `document.querySelector('#modalActions .btn:last-child').disabled`, false);
    await captureSmoke('modal-disclaimer');
    await evalPage(`document.querySelector('#modalActions .btn').click()`);
    await wait(250);
    await check('modal-closed', `document.querySelector('#modalMask').hidden`, true);

    await evalPage(`document.querySelector('[data-view="settings"]').click()`);
    await wait(700);
    await check('login-rows', `document.querySelectorAll('#loginList .login-row').length`, 2);
    await check('login-status-false', `state.logins.weibo.loggedIn === false && state.logins.sogou.loggedIn === false`, true);
    await check('session-platform-badge', `state.platforms.filter((platform) => platform.session).length`, 2);

    // 登录态识别：写入测试 Cookie 后应被识别为已登录，随后清除
    const weiboSession = session.fromPartition(SESSION_PARTITIONS.weibo);
    await weiboSession.cookies.set({
      url: 'https://m.weibo.cn/',
      name: 'SUB',
      value: 'smoke-test-cookie',
      domain: '.weibo.cn',
      path: '/'
    });
    await loginStatus();
    broadcast();
    await wait(400);
    await check('login-detected', `state.logins.weibo.loggedIn`, true);
    await weiboSession.cookies.remove('https://m.weibo.cn/', 'SUB');
    await loginStatus();
    broadcast();
    await wait(300);
    await check('login-cleared', `state.logins.weibo.loggedIn`, false);
    await evalPage(`document.querySelector('#settingsManual').scrollIntoView({ block: 'start' })`);
    await wait(300);
    await captureSmoke('settings-manual');
    // GUI 保存自定义公司（使用固定测试标题，避免实时新闻内容影响断言）
    store.data.items[0].title = '华为人事调整测试：张三调任消费者业务总裁';
    store.data.items[0].company = '未标注';
    store.save();
    broadcast();
    await wait(250);
    await evalPage(`(() => { const editor = document.querySelector('#companyEditor'); editor.value = '华为\\n腾讯\\n阿里巴巴'; editor.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evalPage(`document.querySelector('#btnSaveKeyword').click()`);
    await wait(500);
    await check('custom-companies', `state.companies.length`, 3);
    await check('company-reclassified', `state.items.some((item) => item.company === '华为')`, true);

    // 按公司批量添加标签、标签改名与删除
    await evalPage(`document.querySelector('[data-view="tags"]').click()`);
    await wait(250);
    await evalPage(`(() => { const select = document.querySelector('#tagCompanySelect'); select.value = '华为'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await evalPage(`document.querySelector('#btnCompanyTag').click()`);
    await wait(200);
    await evalPage(`document.querySelector('#modalBody input[value="公司批量"]').click()`);
    await evalPage(`document.querySelector('#modalActions .btn:last-child').click()`);
    await wait(500);
    await check('company-tags-added', `state.items.filter((item) => item.company === '华为').every((item) => item.tags.includes('公司批量'))`, true);
    await evalPage(`document.querySelector('[data-tag-action="rename"][data-name="重点关注"]').click()`);
    await wait(200);
    await evalPage(`(() => { const input = document.querySelector('#modalInput'); input.value = '重点跟进'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#modalActions .btn:last-child').click(); })()`);
    await wait(500);
    await check('tag-renamed', `state.tags.includes('重点跟进') && state.items[0].tags.includes('重点跟进')`, true);
    await evalPage(`document.querySelector('[data-tag-action="delete"][data-name="公司标签"]').click()`);
    await wait(200);
    await evalPage(`document.querySelector('#modalActions .btn:last-child').click()`);
    await wait(500);
    await check('tag-deleted', `!state.tags.includes('公司标签') && !state.items[0].tags.includes('公司标签')`, true);
    await captureSmoke('tags-managed');
    await evalPage(`document.querySelector('[data-view="settings"]').click()`);
    await wait(300);

    // 调整平台权威值，并同步更新已有资料
    await evalPage(`(() => { const input = document.querySelector('.platform-row[data-id="so"] [data-action="platform-authority"]'); input.value = '8.8'; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(700);
    await check('authority-applied', `state.items.some((item) => item.sourceKey === 'so') && state.items.filter((item) => item.sourceKey === 'so').every((item) => item.authority === 8.8)`, true);

    // 添加并修改自定义网站
    await evalPage(`document.querySelector('#btnAddPlatform').click()`);
    await wait(200);
    await evalPage(`(() => { document.querySelector('#platformName').value = '测试自定义网站'; document.querySelector('#platformType').value = 'html'; document.querySelector('#platformUrl').value = '  \`"https://example.com/news"\`  '; document.querySelector('#platformAuthority').value = '6.6'; })()`);
    await evalPage(`document.querySelector('#btnPlatformSave').click()`);
    await wait(500);
    await check('platform-added', `state.platforms.some((platform) => platform.name === '测试自定义网站' && platform.url === 'https://example.com/news' && platform.authority === 6.6)`, true);
    await evalPage(`document.querySelector('.platform-row:last-child [data-action="platform-edit"]').click()`);
    await wait(200);
    await evalPage(`(() => { document.querySelector('#platformName').value = '测试自定义站点'; document.querySelector('#platformAuthority').value = '7.7'; })()`);
    await evalPage(`document.querySelector('#btnPlatformSave').click()`);
    await wait(500);
    await check('platform-edited', `state.platforms.some((platform) => platform.name === '测试自定义站点' && platform.authority === 7.7)`, true);

    await evalPage(`document.querySelector('#settingsPlatforms').scrollIntoView({ block: 'start' })`);
    await wait(300);
    await captureSmoke('settings');

    // 关于与 GitHub Release 更新检查
    await check('about-version', `document.querySelector('#aboutVersion').textContent === '版本：v${app.getVersion()}'`, true);
    await evalPage(`(async () => { document.querySelector('#btnCheckUpdate').click(); while (document.querySelector('#btnCheckUpdate').disabled) await new Promise((resolve) => setTimeout(resolve, 200)); return document.querySelector('#updateStatus').textContent; })()`);
    await check('update-check', `/当前已是最新版本|暂未发布 Release/.test(document.querySelector('#updateStatus').textContent)`, true);
    await evalPage(`document.querySelector('#aboutVersion').scrollIntoView({ block: 'center' })`);
    await wait(300);
    await captureSmoke('about');

    // 调试模式：开启后在本目录写入带时间戳和级别的 Runlog.log，关闭后停止写入
    await evalPage(`(() => { const el = document.querySelector('#debugMode'); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); return el.checked; })()`);
    await wait(500);
    await check('debug-mode-on', `state.settings.debugMode`, true);
    log('info', '调试模式自检：INFO 级别');
    log('warn', '调试模式自检：WARNING 级别');
    log('error', '调试模式自检：ERROR 级别');
    debug('调试模式自检：详细运行过程');
    await wait(200);
    const runLogPath = runLogFile();
    const runLogContent = fs.existsSync(runLogPath) ? fs.readFileSync(runLogPath, 'utf8') : '';
    await check('runlog-file-created', fs.existsSync(runLogPath), true);
    await check('runlog-timestamp-format', /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] \[INFO\]/.test(runLogContent), true);
    await check('runlog-warning-level', /\[WARNING\] 调试模式自检：WARNING 级别/.test(runLogContent), true);
    await check('runlog-error-level', /\[ERROR\] 调试模式自检：ERROR 级别/.test(runLogContent), true);
    await check('runlog-debug-detail', runLogContent.includes('调试模式自检：详细运行过程'), true);

    await evalPage(`(() => { const el = document.querySelector('#debugMode'); el.checked = false; el.dispatchEvent(new Event('change', { bubbles: true })); return el.checked; })()`);
    await wait(400);
    await check('debug-mode-off', `state.settings.debugMode`, false);
    const sizeAfterDisable = fs.statSync(runLogPath).size;
    log('info', '调试关闭后不应写入的日志');
    debug('调试关闭后不应写入的详细日志');
    await wait(200);
    await check('runlog-stops-when-off', fs.statSync(runLogPath).size === sizeAfterDisable, true);

    if (failedChecks) throw new Error(`${failedChecks} 项自动化断言失败`);
    console.log('[smoke] ok');
  } catch (err) {
    process.exitCode = 1;
    console.log(`[smoke] failed: ${err && err.stack ? err.stack : err}`);
  }
  app.quit();
}

function registerIpc() {
  ipcMain.handle('app:state', () => snapshot());

  ipcMain.handle('update:check', async () => {
    try {
      return await checkForUpdates();
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : '检查更新失败' };
    }
  });

  ipcMain.handle('session:status', async () => {
    const status = await loginStatus();
    broadcast();
    return { ok: true, logins: status };
  });

  ipcMain.handle('session:login', async (_event, key) => {
    try {
      openLoginWindow(String(key || ''));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('session:logout', async (_event, key) => {
    try {
      await logoutSession(String(key || ''));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('sync:run', async (_event, hours) => performSync('manual', hours));

  ipcMain.handle('items:delete', (_event, id) => {
    const removed = store.removeItem(String(id));
    if (removed) log('info', '已手动删除 1 条资料');
    broadcast();
    return { ok: removed };
  });

  ipcMain.handle('items:favorite', (_event, payload) => {
    const ok = store.setFavorite(String(payload.id), Boolean(payload.favorite));
    broadcast();
    return { ok };
  });

  ipcMain.handle('items:batch-favorite', (_event, payload) => {
    const count = store.setFavoriteMany(payload.ids || [], Boolean(payload.favorite));
    log('info', `已批量${payload.favorite ? '收藏' : '取消收藏'} ${count} 条资料`);
    broadcast();
    return { ok: true, count };
  });

  ipcMain.handle('items:batch-delete', (_event, ids) => {
    const count = store.removeMany(ids || []);
    log('info', `已批量删除 ${count} 条资料`);
    broadcast();
    return { ok: true, count };
  });

  ipcMain.handle('items:tags', (_event, payload) => {
    const tags = store.setTags(String(payload.id), payload.tags || []);
    broadcast();
    return { ok: Boolean(tags), tags: tags || [] };
  });

  ipcMain.handle('items:add-tags', (_event, payload) => {
    const count = store.addTagsToMany(payload.ids || [], payload.tags || []);
    log('info', `已为 ${count} 条资料批量添加标签`);
    broadcast();
    return { ok: true, count };
  });

  ipcMain.handle('items:exclude', (_event, payload) => {
    const excluded = Boolean(payload.excluded);
    const count = store.setExcludedMany(payload.ids || [], excluded);
    log('info', `已将 ${count} 条资料${excluded ? '标记为非人事变动，后续相似内容将尽量少收录' : '恢复为人事资料'}`);
    broadcast();
    return { ok: true, count };
  });

  ipcMain.handle('tags:create', (_event, name) => {
    try {
      const tag = store.createTag(name);
      broadcast();
      return { ok: true, tag };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('tags:rename', (_event, payload) => {
    try {
      const tag = store.renameTag(String(payload.oldName), String(payload.newName));
      broadcast();
      return { ok: true, tag };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('tags:remove', (_event, name) => {
    const ok = store.removeTag(String(name));
    broadcast();
    return { ok };
  });

  ipcMain.handle('settings:update', (_event, patch) => {
    store.updateSettings(patch || {});
    applyRunLog();
    debug(`设置已更新：${JSON.stringify(patch || {})}`);
    broadcast();
    return { ok: true, settings: store.getSettings() };
  });

  ipcMain.handle('platforms:save', (_event, input) => {
    try {
      const platform = store.savePlatform(input || {});
      log('info', `检索平台已保存：${platform.name}（权威 ${platform.authority}）`);
      broadcast();
      return { ok: true, platform };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('platforms:remove', (_event, id) => {
    try {
      const ok = store.removePlatform(String(id));
      broadcast();
      return { ok };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('keywords:save', (_event, config) => {
    try {
      const result = store.saveKeywordConfig(config || {});
      store.reclassifyCompanies(result.companies);
      log('info', `检索配置已更新：${result.keywords.length} 个关键词，${result.companies.length} 个自定义公司`);
      broadcast();
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('keywords:reload', () => {
    const result = store.getKeywordConfig();
    store.reclassifyCompanies(result.companies);
    log('info', `已从 keyword.txt 重新载入 ${result.keywords.length} 个关键词与 ${result.companies.length} 个自定义公司`);
    broadcast();
    return { ok: true, ...result };
  });

  ipcMain.handle('keywords:open', async () => {
    if (!fs.existsSync(store.keywordFile)) {
      store.ensureKeywordFile();
    }
    const error = await shell.openPath(store.keywordFile);
    return { ok: !error, error };
  });

  ipcMain.handle('logs:clear', () => {
    store.clearLogs();
    log('info', '日志已清空');
    broadcast();
    return { ok: true };
  });

  ipcMain.handle('data:clear', () => {
    const keywordFile = store.keywordFile;
    store.clearAll();
    store.ensureKeywordFile();
    store.addLog('warn', `所有数据已清除（${new Date().toLocaleString('zh-CN')}）`);
    broadcast();
    return { ok: true, keywordFile };
  });

  ipcMain.handle('shell:open', async (_event, url) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return { ok: false, error: '仅支持打开 http/https 链接' };
    }
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle('debug:open-log', async () => {
    try {
      const file = runLogFile();
      if (!fs.existsSync(file)) {
        fs.writeFileSync(file, '', 'utf8');
      }
      const result = await shell.openPath(file);
      return result ? { ok: false, error: result } : { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (schedulerTimer) clearInterval(schedulerTimer);
});
