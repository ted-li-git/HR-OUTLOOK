'use strict';

const { detectCategory, detectCompany } = require('./classify');
const { createExclusionMatcher } = require('./exclusions');
const { SESSION_PARTITIONS } = require('./platforms');

let electronNet = null;
let electronSession = null;
try {
  // 仅在 Electron 主进程中可用，纯 Node 测试环境自动退化为全局 fetch
  ({ net: electronNet, session: electronSession } = require('electron'));
} catch (err) {
  electronNet = null;
  electronSession = null;
}

function getSession(sessionKey) {
  if (!electronSession || !sessionKey) return null;
  const partition = SESSION_PARTITIONS[sessionKey];
  if (!partition) return null;
  return electronSession.fromPartition(partition);
}

const net = {
  fetch: (url, options) => (electronNet ? electronNet.fetch(url, options) : fetch(url, options))
};

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT = 15000;
const CONCURRENCY = 3;

function stripCdata(text) {
  return String(text || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(text || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, code) => {
    if (code[0] === '#') {
      const num = code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(num) ? String.fromCodePoint(num) : match;
    }
    return named[code] !== undefined ? named[code] : match;
  });
}

function stripTags(text) {
  return String(text || '').replace(/<[^>]*>/g, ' ');
}

function normalizeWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function cleanText(text) {
  return normalizeWhitespace(decodeEntities(stripTags(stripCdata(text))));
}

function truncate(text, max) {
  const value = normalizeWhitespace(text);
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 解析 “7小时前 / 昨天 13:20 / 2026-12-19 10:00” 等相对时间 */
function parseChineseTime(raw, baseTime) {
  const text = normalizeWhitespace(raw);
  if (!text) return null;
  const now = baseTime || Date.now();

  if (text.includes('刚刚')) return now;
  const relative = text.match(/(\d+)\s*(秒|分钟|小时|天)\s*前/);
  if (relative) {
    const amount = Number.parseInt(relative[1], 10);
    const unit = relative[2];
    const factor = unit === '秒' ? 1000 : unit === '分钟' ? 60000 : unit === '小时' ? 3600000 : 86400000;
    return now - amount * factor;
  }
  if (text.includes('昨天')) return now - 86400000;
  const full = text.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:\s*(\d{1,2}):(\d{2}))?/);
  if (full) {
    const [, year, month, day, hour = '0', minute = '0'] = full;
    return new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)).getTime();
  }
  const shortDate = text.match(/^(\d{1,2})[-/月](\d{1,2})日?$/);
  if (shortDate) {
    const year = new Date(now).getFullYear();
    return new Date(year, Number(shortDate[1]) - 1, Number(shortDate[2])).getTime();
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : parsed;
}

async function fetchRaw(url, sessionKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const options = {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6'
      }
    };
    const session = sessionKey ? getSession(sessionKey) : null;
    if (session) options.session = session;
    const response = session ? await net.fetch(url, options) : await fetch(url, options);
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      url: response.url || url,
      text: decodeBuffer(buffer, response.headers.get('content-type'))
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, sessionKey) {
  const result = await fetchRaw(url, sessionKey);
  if (result.status < 200 || result.status >= 300) throw new Error(`HTTP ${result.status}`);
  return result.text;
}

function decodeBuffer(buffer, contentType) {
  const charsetMatch = String(contentType || '').match(/charset=([\w-]+)/i);
  const charset = (charsetMatch ? charsetMatch[1] : 'utf-8').toLowerCase();
  if (['gbk', 'gb2312', 'gb18030'].includes(charset)) {
    return new TextDecoder('gb18030').decode(buffer);
  }
  return new TextDecoder('utf-8').decode(buffer);
}

function matchKeyword(text, keywords) {
  const source = String(text || '');
  return keywords.filter((keyword) => keyword && source.includes(keyword));
}

/** 关键词误命中场景（例如“高调入局”并非人事调入） */
const KEYWORD_FALSE_POSITIVE = {
  调入: /(高调入|调入局|调入场)/
};

/** 人事语境词：用于过滤体育、军事等无关命中 */
const HR_CONTEXT = /(人事|任职|任免|任命|出任|担任|接任|升任|调任|履新|辞职|离职|辞任|辞去|请辞|退休|离任|免职|撤职|罢免|解聘|开除|辞退|降职|晋升|提拔|裁员|招聘|入职|岗位|职位|职务|董事长|董事|总裁|总经理|经理|主管|高管|管理层|领导层|员工|干部|创始人|接班|换帅|组织架构)/;

function parseFeed(xml) {
  const rssBlocks = String(xml || '').match(/<item\b[\s\S]*?<\/item>/gi) || [];
  const atomBlocks = String(xml || '').match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  const blocks = rssBlocks.concat(atomBlocks);

  return blocks.map((block) => {
    const pick = (tag) => {
      const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return match ? cleanText(match[1]) : '';
    };
    const atomLink = block.match(/<link\b[^>]*href=["']([^"']+)["']/i);
    return {
      title: pick('title'),
      link: pick('link') || (atomLink ? decodeEntities(atomLink[1]) : ''),
      pubDate: parseChineseTime(pick('pubDate') || pick('dc:date') || pick('published') || pick('updated')),
      summary: pick('description') || pick('content:encoded') || pick('summary') || pick('content')
    };
  });
}

function parseSoHtml(html) {
  const results = [];
  const blockRe = /<li\b([^>]*)>([\s\S]*?)<\/li>/gi;
  let blockMatch;
  while ((blockMatch = blockRe.exec(html)) !== null) {
    const attrs = blockMatch[1];
    const inner = blockMatch[2];
    if (!/res-list/.test(attrs) || !/data-from="news"/.test(attrs)) continue;

    const urlMatch = attrs.match(/data-url="([^"]+)"/);
    if (!urlMatch) continue;
    const link = decodeEntities(urlMatch[1]);

    const titleAttr = inner.match(/<a\b[^>]*title="([^"]+)"/);
    const titleRaw = titleAttr ? decodeEntities(titleAttr[1]) : (inner.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) || ['', ''])[1];
    const title = cleanText(titleRaw);

    const summaryMatch = inner.match(/<p[^>]*class="[^"]*summary[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const summary = summaryMatch ? cleanText(summaryMatch[1]) : '';

    const siteMatch = inner.match(/<cite[^>]*class="[^"]*sitename[^"]*"[^>]*>([\s\S]*?)<\/cite>/i)
      || inner.match(/<cite[^>]*>([\s\S]*?)<\/cite>/i);
    const site = siteMatch ? cleanText(siteMatch[1]) : '';

    const timeMatch = inner.match(/<span[^>]*class="[^"]*time[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const timeText = timeMatch ? cleanText(timeMatch[1]) : '';

    if (!title || !/^https?:\/\//i.test(link)) continue;
    results.push({ title, link, pubDate: parseChineseTime(timeText), summary, publisher: site });
  }
  return results;
}

/** 自定义网站：从普通网页中提取新闻链接，再按关键词筛选。 */
function parseGenericHtml(html, pageUrl) {
  const results = [];
  const seen = new Set();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(html)) !== null && results.length < 200) {
    const attrs = match[1];
    const hrefMatch = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;

    let link;
    try {
      link = new URL(decodeEntities(hrefMatch[1]), pageUrl).toString();
    } catch (err) {
      continue;
    }
    if (!/^https?:\/\//i.test(link)) continue;

    const titleAttr = attrs.match(/title\s*=\s*["']([^"']+)["']/i);
    const title = cleanText(titleAttr ? titleAttr[1] : match[2]);
    if (title.length < 6 || title.length > 180) continue;

    const key = `${title}|${link}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ title, link, pubDate: null, summary: '', publisher: '' });
  }
  return results;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseWeiboTime(raw) {
  const text = normalizeWhitespace(raw);
  if (!text) return Date.now();
  const todayMatch = text.match(/^今天\s*(\d{1,2}):(\d{2})$/);
  if (todayMatch) {
    const date = new Date();
    date.setHours(Number(todayMatch[1]), Number(todayMatch[2]), 0, 0);
    return date.getTime();
  }
  return parseChineseTime(text) || Date.now();
}

/** 微博：登录态下调用 m.weibo.cn 搜索接口，解析结构化 JSON */
function parseWeiboJson(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    return [];
  }
  if (!payload || payload.ok !== 1) return [];

  const results = [];
  const seen = new Set();
  const add = (mblog) => {
    if (!mblog || !mblog.id) return;
    const plain = cleanText(mblog.text || '');
    if (plain.length < 6) return;
    const key = String(mblog.id);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      title: truncate(plain, 120),
      link: `https://m.weibo.cn/detail/${mblog.id}`,
      summary: truncate(plain, 180),
      publisher: mblog.user && mblog.user.screen_name ? `微博 · ${mblog.user.screen_name}` : '微博',
      pubDate: parseWeiboTime(mblog.created_at)
    });
  };

  const walk = (cards) => {
    for (const card of cards || []) {
      if (!card) continue;
      if (card.mblog) add(card.mblog);
      if (Array.isArray(card.card_group)) walk(card.card_group);
    }
  };
  walk(payload.data && payload.data.cards);
  return results.slice(0, 30);
}

/** 微信公众号：解析搜狗微信搜索结果页 */
function parseSogouWechat(html) {
  const source = String(html || '');
  const blocks = source.split('<li id="sogou_vr_').slice(1);
  const results = [];
  const seen = new Set();

  for (const block of blocks) {
    const hrefMatch = block.match(/<h3>[\s\S]*?<a[^>]*href="([^"]+)"/i);
    const titleMatch = block.match(/<h3>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);
    if (!hrefMatch || !titleMatch) continue;

    const title = cleanText(titleMatch[1]);
    if (title.length < 4) continue;

    const href = decodeEntities(hrefMatch[1]);
    if (!href) continue;
    const link = /^https?:\/\//i.test(href) ? href : `https://weixin.sogou.com${href.startsWith('/') ? '' : '/'}${href}`;
    const key = `${title}|${link}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const summaryMatch = block.match(/<p class="txt-info"[^>]*>([\s\S]*?)<\/p>/i);
    const accountMatch = block.match(/<a[^>]*class="account"[^>]*>([\s\S]*?)<\/a>/i);
    const timeMatch = block.match(/\bt="(\d{10})"/i);

    results.push({
      title,
      link,
      summary: summaryMatch ? truncate(cleanText(summaryMatch[1]), 180) : '',
      publisher: accountMatch ? `公众号 · ${cleanText(accountMatch[1])}` : '微信公众号',
      pubDate: timeMatch ? Number(timeMatch[1]) * 1000 : Date.now()
    });
  }
  return results.slice(0, 30);
}

/** 搜狗跳转链接需要还原为公众号文章真实地址 */
async function resolveSogouLink(link, sessionKey) {
  try {
    const raw = await fetchRaw(link, sessionKey);
    if (raw.status !== 200) return link;
    const parts = [...raw.text.matchAll(/url \+= '([^']*)'/g)].map((entry) => entry[1]).join('');
    if (!parts) return link;
    const resolved = parts.replace(/@/g, '');
    return /^https?:\/\//i.test(resolved) ? resolved : link;
  } catch (err) {
    return link;
  }
}

function detectLoginRequired(text) {
  const source = String(text || '');
  return /antispider|请输入验证码|验证码|请登录|登录后查看|passport\.weibo|SSO/i.test(source);
}

async function runLimited(tasks, limit) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const current = tasks[cursor];
      cursor += 1;
      await current();
    }
  });
  await Promise.all(workers);
}

function buildItem(raw, keywords, provider, companies, companyOnly = false) {
  const textForMatch = `${raw.title} ${raw.summary || ''}`;
  const matched = matchKeyword(textForMatch, keywords)
    .filter((keyword) => !(KEYWORD_FALSE_POSITIVE[keyword] && KEYWORD_FALSE_POSITIVE[keyword].test(textForMatch)));
  if (!matched.length && !companyOnly) return null;
  if (!HR_CONTEXT.test(textForMatch)) return null;

  const company = detectCompany(raw.title, raw.summary || '', companies);
  // 公司白名单模式：未命中任何自定义公司的内容一律不收集
  if (companyOnly && company === '未标注') return null;

  return {
    title: truncate(raw.title, 160),
    link: raw.link,
    source: raw.publisher ? `${raw.publisher} · ${provider.name}` : provider.name,
    sourceKey: provider.id,
    authority: provider.authority,
    pubDate: raw.pubDate || Date.now(),
    summary: truncate(raw.summary || '', 180),
    company,
    category: detectCategory(textForMatch),
    keywords: matched
  };
}

/**
 * 执行一次同步检索。高权威平台先进入任务队列，资料也按权威值优先排序。
 */
async function runSync({ keywords, companies = [], platforms = [], exclusions = [], since, onLog, onDebug }) {
  const log = typeof onLog === 'function' ? onLog : () => {};
  const debug = typeof onDebug === 'function' ? onDebug : () => {};
  const collected = [];
  const stats = new Map();
  const isExcluded = createExclusionMatcher(exclusions);
  let excluded = 0;
  const windowStart = since - 60 * 60 * 1000;
  const providers = platforms
    .filter((platform) => platform.enabled)
    .sort((a, b) => b.authority - a.authority);

  // 公司关键词作为白名单：只检索这些公司与关键词的组合，其它内容一概不收集
  const companyOnly = companies.length > 0;
  const MAX_QUERIES = 32;
  let queries = keywords;
  if (companyOnly) {
    queries = [];
    for (const company of companies) {
      for (const keyword of keywords) {
        queries.push(`${company} ${keyword}`);
      }
    }
    if (queries.length > MAX_QUERIES) {
      log('warn', `公司与关键词组合过多（${queries.length} 个），本次仅检索前 ${MAX_QUERIES} 个组合`);
      queries = queries.slice(0, MAX_QUERIES);
    }
    log('info', `公司白名单模式：仅检索 ${companies.length} 家公司，非名单内容不会被收集`);
  }

  const push = (item, providerName) => {
    if (!item) return;
    if (isExcluded(item.title)) {
      excluded += 1;
      return;
    }
    if (item.pubDate && item.pubDate < windowStart) return;
    collected.push(item);
    stats.set(providerName, (stats.get(providerName) || 0) + 1);
  };

  const tasks = [];
  for (const provider of providers) {
    if (provider.type === 'search') {
      const sessionKey = provider.session || '';
      for (const keyword of queries) {
        tasks.push(async () => {
          try {
            const url = provider.url.replaceAll('{keyword}', encodeURIComponent(keyword));
            debug(`请求 ${provider.name}：${url}`);
            const response = await fetchRaw(url, sessionKey);
            debug(`${provider.name} 响应 HTTP ${response.status}`);
            if (response.status === 432 || response.status === 401) {
              throw new Error('登录态已失效，请在「设置 → 社交平台登录」重新登录');
            }
            if (response.status < 200 || response.status >= 300) {
              throw new Error(`HTTP ${response.status}`);
            }
            if (sessionKey && detectLoginRequired(response.text) && provider.parser !== 'weibo') {
              throw new Error('需要完成登录或验证码，请在「设置 → 社交平台登录」重新完成');
            }

            let rows;
            if (provider.parser === 'weibo') {
              rows = parseWeiboJson(response.text);
            } else if (provider.parser === 'wechat') {
              rows = parseSogouWechat(response.text);
            } else {
              rows = provider.parser === 'so' ? parseSoHtml(response.text) : parseGenericHtml(response.text, url);
            }

            if (!rows.length && detectLoginRequired(response.text)) {
              log('warn', `${provider.name} · “${keyword}” 疑似登录或验证页，未获取到真实结果；请检查平台地址或登录状态`);
              return;
            }

            let hit = 0;
            let resolved = 0;
            for (const row of rows) {
              const item = buildItem(row, keywords, provider, companies, companyOnly);
              if (!item) continue;
              // 搜狗结果需要还原公众号文章真实地址，限制条数避免请求过多
              if (provider.parser === 'wechat' && resolved < 6) {
                item.link = await resolveSogouLink(item.link, sessionKey);
                resolved += 1;
              }
              push(item, provider.name);
              hit += 1;
            }
            log('info', `${provider.name}（权威 ${provider.authority}）·“${keyword}”返回 ${rows.length} 条，命中 ${hit} 条`);
          } catch (err) {
            log('warn', `${provider.name} · “${keyword}” 检索失败：${err.message}`);
            debug(`${provider.name} “${keyword}” 异常：${err.stack || err.message}`);
          } finally {
            if (provider.delay) await sleep(provider.delay);
          }
        });
      }
      continue;
    }

    tasks.push(async () => {
      try {
        debug(`请求 ${provider.name}：${provider.url}`);
        const content = await fetchText(provider.url);
        const rows = provider.type === 'feed' ? parseFeed(content) : parseGenericHtml(content, provider.url);
        let hit = 0;
        for (const row of rows) {
          const item = buildItem(row, keywords, provider, companies, companyOnly);
          if (item) {
            push(item, provider.name);
            hit += 1;
          }
        }
        log('info', `${provider.name}（权威 ${provider.authority}）最新 ${rows.length} 条中命中 ${hit} 条`);
        debug(`${provider.name} 解析 ${rows.length} 条，命中 ${hit} 条`);
      } catch (err) {
        log('warn', `${provider.name} 内容获取失败：${err.message}`);
        debug(`${provider.name} 获取异常：${err.stack || err.message}`);
      }
    });
  }

  await runLimited(tasks, CONCURRENCY);

  // 同一事件可能出现在多个平台，高权威来源先保留，低权威来源用于补全信息
  const merged = new Map();
  for (const item of collected) {
    const key = item.title.replace(/[\s\-—–·|｜:：,，.。!！?？"'“”（）()【】\[\]《》]/g, '').toLowerCase().slice(0, 80);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, item);
      continue;
    }
    existing.keywords = [...new Set([...existing.keywords, ...item.keywords])];
    if ((!existing.company || existing.company === '未标注') && item.company && item.company !== '未标注') {
      existing.company = item.company;
    }
    if ((existing.summary || '').length < (item.summary || '').length) {
      existing.summary = item.summary;
    }
    if ((item.pubDate || 0) > (existing.pubDate || 0)) existing.pubDate = item.pubDate;
  }

  const items = [...merged.values()].sort((a, b) => {
    if (b.authority !== a.authority) return b.authority - a.authority;
    return (b.pubDate || 0) - (a.pubDate || 0);
  });
  debug(`同步汇总：采集 ${collected.length} 条，去重后 ${items.length} 条，历史排除 ${excluded} 条`);
  return { items, stats: [...stats.entries()], excluded };
}

module.exports = { runSync, parseFeed, parseGenericHtml };
