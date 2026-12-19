'use strict';

const crypto = require('crypto');

const PLATFORM_TYPES = new Set(['search', 'feed', 'html']);

const DEFAULT_PLATFORMS = [
  {
    id: 'so',
    name: '360 资讯',
    type: 'search',
    parser: 'so',
    url: 'https://news.so.com/ns?q={keyword}&rank=pdate&src=sort_time',
    authority: 1,
    enabled: true,
    builtin: true,
    delay: 350
  },
  {
    id: 'chinanews-scroll',
    name: '中国新闻网滚动',
    type: 'feed',
    parser: 'rss',
    url: 'https://www.chinanews.com.cn/rss/scroll-news.xml',
    authority: 1,
    enabled: true,
    builtin: true,
    delay: 0
  },
  {
    id: 'chinanews-finance',
    name: '中国新闻网财经',
    type: 'feed',
    parser: 'rss',
    url: 'https://www.chinanews.com.cn/rss/finance.xml',
    authority: 1,
    enabled: true,
    builtin: true,
    delay: 0
  },
  {
    id: 'jiemian',
    name: '界面新闻',
    type: 'feed',
    parser: 'rss',
    url: 'https://a.jiemian.com/index.php?m=article&a=rss',
    authority: 1,
    enabled: true,
    builtin: true,
    delay: 0
  },
  {
    id: 'tmtpost',
    name: '钛媒体',
    type: 'feed',
    parser: 'rss',
    url: 'https://www.tmtpost.com/rss.xml',
    authority: 1,
    enabled: true,
    builtin: true,
    delay: 0
  }
];

function clampAuthority(value, fallback = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(10, Math.max(0.01, Math.round(number * 100) / 100));
}

function normalizePlatform(input, existing) {
  const previous = existing || null;
  const type = previous && previous.builtin
    ? previous.type
    : PLATFORM_TYPES.has(input.type) ? input.type : 'html';
  const url = String(input.url || '').trim();
  const name = String(input.name || '').trim().slice(0, 40);

  if (!name) throw new Error('平台名称不能为空');
  if (!/^https?:\/\//i.test(url)) throw new Error('请输入有效的 http/https 网站地址');
  if (type === 'search' && !url.includes('{keyword}')) {
    throw new Error('搜索平台的网址必须包含 {keyword} 占位符');
  }

  return {
    id: previous ? previous.id : `site-${crypto.randomUUID().slice(0, 8)}`,
    name,
    type,
    parser: previous ? previous.parser : type === 'feed' ? 'rss' : 'html',
    url,
    authority: clampAuthority(input.authority, previous ? previous.authority : 1),
    enabled: input.enabled === undefined ? (previous ? previous.enabled : true) : Boolean(input.enabled),
    builtin: Boolean(previous && previous.builtin),
    delay: previous && Number.isFinite(previous.delay) ? previous.delay : 0
  };
}

function normalizePlatforms(value) {
  if (!Array.isArray(value)) {
    return DEFAULT_PLATFORMS.map((platform) => ({ ...platform }));
  }

  const result = [];
  const ids = new Set();
  for (const raw of value) {
    if (!raw || !raw.id || !raw.name || !raw.url) continue;
    try {
      const platform = normalizePlatform(raw, raw);
      if (ids.has(platform.id)) continue;
      ids.add(platform.id);
      result.push(platform);
    } catch (err) {
      // 忽略损坏的平台配置
    }
  }
  return result;
}

module.exports = { DEFAULT_PLATFORMS, clampAuthority, normalizePlatform, normalizePlatforms };
