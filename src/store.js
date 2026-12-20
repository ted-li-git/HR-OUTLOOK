'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { detectCompany } = require('./classify');
const {
  DEFAULT_PLATFORMS,
  clampAuthority,
  normalizePlatform,
  normalizePlatforms
} = require('./platforms');

const DEFAULT_KEYWORDS = ['人事调整', '辞职', '离职', '调入'];
const DEFAULT_COMPANIES = [];

const DEFAULT_SETTINGS = {
  autoSyncEnabled: true,
  intervalHours: 6,
  retentionDays: 30,
  manualRangeHours: 168,
  debugMode: false,
  lastSyncAt: null
};

const MAX_LOGS = 400;
const MAX_ITEMS = 3000;

function clampInt(value, min, max, fallback) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function createId() {
  return crypto.randomUUID();
}

/** 去重键：忽略空白与标点后的标题 */
function titleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\-—–·|｜:：,，.。!！?？"'“”‘’（）()【】\[\]《》<>〜~]/g, '')
    .slice(0, 80);
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function parseLines(text) {
  return [...new Set(stripBom(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')))]
    .slice(0, 200);
}

/** 旧版纯关键词文件保持兼容；新版通过两个方括号分区保存。 */
function parseKeywordFile(text) {
  const result = { keywords: [], companies: [] };
  let section = 'keywords';
  let hasSections = false;

  for (const rawLine of stripBom(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (/^\[(检索关键词|搜索关键词|关键词|keywords?)\]$/i.test(line)) {
      section = 'keywords';
      hasSections = true;
      continue;
    }
    if (/^\[(公司关键词|自定义公司|公司|companies)\]$/i.test(line)) {
      section = 'companies';
      hasSections = true;
      continue;
    }
    if (/^\[.*\]$/.test(line)) {
      section = '';
      hasSections = true;
      continue;
    }
    if (section && result[section]) result[section].push(line);
  }

  if (!hasSections) result.companies = [];
  result.keywords = [...new Set(result.keywords)];
  result.companies = [...new Set(result.companies)];
  if (!result.keywords.length) result.keywords = [...DEFAULT_KEYWORDS];
  return result;
}

function buildKeywordFile(keywords, companies) {
  return `# 人事瞭望 · 检索配置
# 每行一个关键词；以 # 开头的行会被忽略，空行会被跳过。
# 请保留 [检索关键词] 与 [公司关键词] 两个分区标题。
# 修改后请在“设置 → 检索关键词与公司”中点击「重新载入」。

[检索关键词]
${keywords.join('\n')}

[公司关键词]
${companies.join('\n')}
`;
}

function sanitizeTags(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[,，;；\n]+/);
  return [...new Set(list.map((tag) => String(tag).trim()).filter(Boolean))]
    .map((tag) => tag.slice(0, 24))
    .slice(0, 12);
}

class Store {
  constructor({ dataDir, appDir }) {
    this.dataDir = dataDir;
    this.appDir = appDir;
    this.dataFile = path.join(dataDir, 'data.json');
    this.keywordFile = path.join(appDir, 'keyword.txt');
    this.data = null;
  }

  init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.data = this.loadData();
    this.ensureKeywordFile();
    this.purgeExpired();
    this.save();
    return this;
  }

  loadData() {
    let raw = null;
    try {
      raw = fs.readFileSync(this.dataFile, 'utf8');
    } catch (err) {
      raw = null;
    }

    let parsed = null;
    if (raw) {
      try {
        parsed = JSON.parse(stripBom(raw));
      } catch (err) {
        parsed = null;
      }
    }

    const settings = { ...DEFAULT_SETTINGS, ...((parsed && parsed.settings) || {}) };
    const platforms = normalizePlatforms(parsed && parsed.platforms);
    const authorityByPlatform = new Map(platforms.map((platform) => [platform.id, platform.authority]));

    const items = Array.isArray(parsed && parsed.items)
      ? parsed.items
        .filter((item) => item && item.title && item.link)
        .map((item) => ({
          ...item,
          tags: sanitizeTags(item.tags),
          authority: clampAuthority(item.authority, authorityByPlatform.get(item.sourceKey) || 1),
          favorite: Boolean(item.favorite),
          excluded: Boolean(item.excluded)
        }))
      : [];
    const tags = [...new Set([
      ...sanitizeTags(parsed && parsed.tags),
      ...items.flatMap((item) => item.tags)
    ])];
    const exclusions = Array.isArray(parsed && parsed.exclusions)
      ? parsed.exclusions.filter((rule) => rule && rule.key && rule.title).slice(-500)
      : [];

    return {
      version: 3,
      settings: {
        autoSyncEnabled: settings.autoSyncEnabled !== false,
        intervalHours: clampInt(settings.intervalHours, 1, 168, DEFAULT_SETTINGS.intervalHours),
        retentionDays: clampInt(settings.retentionDays, 1, 30, DEFAULT_SETTINGS.retentionDays),
        manualRangeHours: clampInt(settings.manualRangeHours, 1, 720, DEFAULT_SETTINGS.manualRangeHours),
        debugMode: settings.debugMode === true,
        lastSyncAt: Number.isFinite(settings.lastSyncAt) ? settings.lastSyncAt : null
      },
      platforms,
      tags,
      exclusions,
      items,
      logs: Array.isArray(parsed && parsed.logs) ? parsed.logs.slice(-MAX_LOGS) : []
    };
  }

  save() {
    const payload = JSON.stringify(this.data, null, 2);
    const tmpFile = `${this.dataFile}.tmp`;
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, this.dataFile);
  }

  // ---------- 关键词与公司 ----------

  ensureKeywordFile() {
    const template = buildKeywordFile(DEFAULT_KEYWORDS, DEFAULT_COMPANIES);
    try {
      if (!fs.existsSync(this.keywordFile)) {
        fs.mkdirSync(path.dirname(this.keywordFile), { recursive: true });
        fs.writeFileSync(this.keywordFile, template, 'utf8');
      }
    } catch (err) {
      // 应用目录不可写时，回退到数据目录
      this.keywordFile = path.join(this.dataDir, 'keyword.txt');
      if (!fs.existsSync(this.keywordFile)) {
        fs.writeFileSync(this.keywordFile, template, 'utf8');
      }
    }
  }

  getKeywordConfig() {
    let text = '';
    try {
      text = fs.readFileSync(this.keywordFile, 'utf8');
    } catch (err) {
      text = '';
    }
    return parseKeywordFile(text);
  }

  getKeywords() {
    return this.getKeywordConfig().keywords;
  }

  getCompanies() {
    return this.getKeywordConfig().companies;
  }

  reclassifyCompanies(companies) {
    for (const item of this.data.items) {
      item.company = detectCompany(item.title, item.summary || '', companies);
    }
    this.save();
  }

  saveKeywordConfig({ keywordsText, companiesText }) {
    const keywords = parseLines(keywordsText);
    const companies = parseLines(companiesText);
    if (!keywords.length) throw new Error('至少需要保留一个检索关键词');

    fs.writeFileSync(this.keywordFile, buildKeywordFile(keywords, companies), 'utf8');
    return { keywords, companies };
  }

  // ---------- 设置 ----------

  getSettings() {
    return { ...this.data.settings };
  }

  updateSettings(patch) {
    const settings = this.data.settings;
    if (typeof patch.autoSyncEnabled === 'boolean') {
      settings.autoSyncEnabled = patch.autoSyncEnabled;
    }
    if (patch.intervalHours !== undefined) {
      settings.intervalHours = clampInt(patch.intervalHours, 1, 168, settings.intervalHours);
    }
    if (patch.retentionDays !== undefined) {
      settings.retentionDays = clampInt(patch.retentionDays, 1, 30, settings.retentionDays);
    }
    if (patch.manualRangeHours !== undefined) {
      settings.manualRangeHours = clampInt(patch.manualRangeHours, 1, 720, settings.manualRangeHours);
    }
    if (typeof patch.debugMode === 'boolean') {
      settings.debugMode = patch.debugMode;
    }
    this.save();
    return { ...settings };
  }

  markSynced(at) {
    this.data.settings.lastSyncAt = at;
    this.save();
  }

  // ---------- 检索平台 ----------

  getPlatforms() {
    return this.data.platforms.map((platform) => ({ ...platform }));
  }

  savePlatform(input) {
    const index = this.data.platforms.findIndex((platform) => platform.id === input.id);
    const existing = index >= 0 ? this.data.platforms[index] : null;
    const platform = normalizePlatform({ ...(existing || {}), ...(input || {}) }, existing);

    if (existing) {
      const oldName = existing.name;
      this.data.platforms[index] = platform;
      for (const item of this.data.items) {
        if (item.sourceKey !== platform.id) continue;
        item.authority = platform.authority;
        if (item.source === oldName) {
          item.source = platform.name;
        } else if (item.source && item.source.endsWith(` · ${oldName}`)) {
          item.source = `${item.source.slice(0, -oldName.length)}${platform.name}`;
        }
      }
    } else {
      this.data.platforms.push(platform);
    }

    this.save();
    return platform;
  }

  removePlatform(id) {
    const existing = this.data.platforms.find((platform) => platform.id === id);
    if (!existing) return false;
    if (existing.builtin) throw new Error('内置平台只能修改或停用，不能删除');
    this.data.platforms = this.data.platforms.filter((platform) => platform.id !== id);
    this.save();
    return true;
  }

  // ---------- 资料 ----------

  getItems() {
    return this.data.items;
  }

  addItems(incoming, retentionDays) {
    const existing = new Map();
    for (const item of this.data.items) {
      existing.set(item.titleKey || titleKey(item.title), item);
    }

    let added = 0;
    let merged = 0;

    for (const raw of incoming) {
      const key = titleKey(raw.title);
      if (!key || !raw.link) continue;

      const current = existing.get(key);
      if (current) {
        let changed = false;
        const keywordSet = new Set([...(current.keywords || []), ...(raw.keywords || [])]);
        if (keywordSet.size !== (current.keywords || []).length) {
          current.keywords = [...keywordSet];
          changed = true;
        }
        if ((!current.company || current.company === '未标注') && raw.company && raw.company !== '未标注') {
          current.company = raw.company;
          changed = true;
        }
        if ((!current.summary || !current.summary.length) && raw.summary) {
          current.summary = raw.summary;
          changed = true;
        }
        if ((raw.authority || 1) > (current.authority || 1)) {
          current.authority = raw.authority;
          current.source = raw.source;
          current.sourceKey = raw.sourceKey;
          changed = true;
        } else if (current.sourceKey === raw.sourceKey && current.authority !== raw.authority) {
          current.authority = raw.authority;
          changed = true;
        }
        if (changed) merged += 1;
        continue;
      }

      const item = {
        id: createId(),
        title: String(raw.title).trim(),
        titleKey: key,
        link: raw.link,
        source: raw.source || '未知来源',
        sourceKey: raw.sourceKey || 'unknown',
        authority: clampAuthority(raw.authority),
        pubDate: Number.isFinite(raw.pubDate) ? raw.pubDate : Date.now(),
        fetchedAt: Date.now(),
        company: raw.company || '未标注',
        category: raw.category || '其他',
        keywords: raw.keywords || [],
        tags: [],
        summary: raw.summary || '',
        favorite: false,
        excluded: false
      };

      this.data.items.push(item);
      existing.set(key, item);
      added += 1;
    }

    const purged = this.purgeExpired(retentionDays);
    this.trimItems();
    this.save();
    return { added, merged, purged };
  }

  removeItem(id) {
    return this.removeMany([id]) === 1;
  }

  removeMany(ids) {
    const idSet = new Set(ids.map(String));
    const before = this.data.items.length;
    this.data.items = this.data.items.filter((item) => !idSet.has(item.id));
    const removed = before - this.data.items.length;
    if (removed) this.save();
    return removed;
  }

  setFavorite(id, favorite) {
    return this.setFavoriteMany([id], favorite) === 1;
  }

  setFavoriteMany(ids, favorite) {
    const idSet = new Set(ids.map(String));
    let changed = 0;
    for (const item of this.data.items) {
      if (!idSet.has(item.id)) continue;
      item.favorite = Boolean(favorite);
      changed += 1;
    }
    if (changed) this.save();
    return changed;
  }

  // ---------- 标签 ----------

  getTags() {
    return [...this.data.tags];
  }

  createTag(name) {
    const tag = sanitizeTags([name])[0];
    if (!tag) throw new Error('标签名称不能为空');
    if (this.data.tags.includes(tag)) throw new Error('标签已存在');
    if (this.data.tags.length >= 50) throw new Error('最多创建 50 个标签');
    this.data.tags.push(tag);
    this.save();
    return tag;
  }

  renameTag(oldName, newName) {
    const nextName = sanitizeTags([newName])[0];
    if (!nextName) throw new Error('标签名称不能为空');
    if (!this.data.tags.includes(oldName)) throw new Error('标签不存在');
    if (oldName === nextName) return nextName;
    if (this.data.tags.includes(nextName)) throw new Error('新标签名称已存在');

    this.data.tags = this.data.tags.map((tag) => tag === oldName ? nextName : tag);
    for (const item of this.data.items) {
      item.tags = [...new Set(item.tags.map((tag) => tag === oldName ? nextName : tag))];
    }
    this.save();
    return nextName;
  }

  removeTag(name) {
    const before = this.data.tags.length;
    this.data.tags = this.data.tags.filter((tag) => tag !== name);
    if (before === this.data.tags.length) return false;
    for (const item of this.data.items) {
      item.tags = item.tags.filter((tag) => tag !== name);
    }
    this.save();
    return true;
  }

  setTags(id, value) {
    const item = this.data.items.find((entry) => entry.id === id);
    if (!item) return null;
    item.tags = sanitizeTags(value).filter((tag) => this.data.tags.includes(tag));
    this.save();
    return item.tags;
  }

  addTagsToMany(ids, value) {
    const idSet = new Set(ids.map(String));
    const tags = sanitizeTags(value).filter((tag) => this.data.tags.includes(tag));
    if (!tags.length) return 0;
    let count = 0;
    for (const item of this.data.items) {
      if (!idSet.has(item.id)) continue;
      item.tags = [...new Set([...item.tags, ...tags])].slice(0, 12);
      count += 1;
    }
    if (count) this.save();
    return count;
  }

  // ---------- 非人事标记 ----------

  getExclusions() {
    return this.data.exclusions.map((rule) => ({ ...rule }));
  }

  setExcludedMany(ids, excluded) {
    const idSet = new Set(ids.map(String));
    const restoredKeys = new Set();
    let count = 0;

    for (const item of this.data.items) {
      if (!idSet.has(item.id)) continue;
      item.excluded = Boolean(excluded);
      count += 1;
      const key = titleKey(item.title);
      if (excluded) {
        if (!this.data.exclusions.some((rule) => rule.key === key)) {
          this.data.exclusions.push({ key, title: item.title, at: Date.now() });
        }
      } else {
        restoredKeys.add(key);
      }
    }

    if (!excluded) {
      this.data.exclusions = this.data.exclusions.filter((rule) => !restoredKeys.has(rule.key));
    }
    if (this.data.exclusions.length > 500) this.data.exclusions = this.data.exclusions.slice(-500);
    if (count) this.save();
    return count;
  }

  purgeExpired(retentionDays) {
    const days = clampInt(retentionDays, 1, 30, this.data.settings.retentionDays);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const before = this.data.items.length;
    this.data.items = this.data.items.filter((item) => item.favorite || (item.pubDate || item.fetchedAt || 0) >= cutoff);
    const purged = before - this.data.items.length;
    if (purged > 0) {
      this.addLog('info', `已自动清理 ${purged} 条超过 ${days} 天的资料（收藏不受影响）`, true);
      this.save();
    }
    return purged;
  }

  trimItems() {
    if (this.data.items.length <= MAX_ITEMS) return;
    const keepFavorites = this.data.items.filter((item) => item.favorite);
    const others = this.data.items
      .filter((item) => !item.favorite)
      .sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0))
      .slice(0, Math.max(0, MAX_ITEMS - keepFavorites.length));
    this.data.items = [...keepFavorites, ...others].sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0));
  }

  // ---------- 日志 ----------

  getLogs() {
    return this.data.logs;
  }

  addLog(level, message, silent) {
    const entry = {
      id: createId(),
      at: Date.now(),
      level: level || 'info',
      message: String(message || '')
    };
    this.data.logs.push(entry);
    if (this.data.logs.length > MAX_LOGS) {
      this.data.logs = this.data.logs.slice(-MAX_LOGS);
    }
    if (!silent) this.save();
    return entry;
  }

  clearLogs() {
    this.data.logs = [];
    this.save();
  }

  // ---------- 清除数据 ----------

  clearAll() {
    this.data = {
      version: 3,
      settings: { ...DEFAULT_SETTINGS, lastSyncAt: null },
      platforms: DEFAULT_PLATFORMS.map((platform) => ({ ...platform })),
      tags: [],
      exclusions: [],
      items: [],
      logs: []
    };
    this.save();
    try {
      fs.writeFileSync(this.keywordFile, buildKeywordFile(DEFAULT_KEYWORDS, DEFAULT_COMPANIES), 'utf8');
    } catch (err) {
      // 关键词文件被占用或目录只读时，保留原文件
    }
    return true;
  }
}

module.exports = { Store, DEFAULT_KEYWORDS, DEFAULT_SETTINGS, sanitizeTags, titleKey };
