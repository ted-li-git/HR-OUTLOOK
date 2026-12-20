'use strict';

const crypto = require('crypto');

const PLATFORM_TYPES = new Set(['search', 'feed', 'html']);

/** 需要登录态的采集源：独立的持久化分区，Cookie 由系统加密保存在本机 */
const SESSION_PARTITIONS = {
  weibo: 'persist:hr-outlook-weibo',
  sogou: 'persist:hr-outlook-sogou'
};

const LOGIN_SESSIONS = {
  weibo: { label: '微博', url: 'https://m.weibo.cn/', cookies: ['SUB'], tip: '扫码或账号登录微博后关闭窗口即可' },
  sogou: { label: '微信公众号', url: 'https://weixin.sogou.com/', cookies: ['SUID', 'SNUID'], tip: '完成搜狗验证（如出现验证码请手动通过）后关闭窗口' }
};

/** 解析器与登录态的对应关系 */
const SESSION_BY_PARSER = { weibo: 'weibo', wechat: 'sogou' };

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
    id: 'weibo',
    name: '微博',
    type: 'search',
    parser: 'weibo',
    url: 'https://m.weibo.cn/api/container/getIndex?containerid=100103type%3D1%26q%3D{keyword}&page_type=searchall',
    authority: 2,
    enabled: true,
    builtin: true,
    session: 'weibo',
    delay: 800
  },
  {
    id: 'wechat-sogou',
    name: '微信公众号',
    type: 'search',
    parser: 'wechat',
    url: 'https://weixin.sogou.com/weixin?type=2&query={keyword}&ie=utf8',
    authority: 2,
    enabled: true,
    builtin: true,
    session: 'sogou',
    delay: 1500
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
  const url = String(input.url || '')
    .trim()
    .replace(/^[\s`"'“”‘’]+/, '')
    .replace(/[\s`"'“”‘’]+$/, '');
  const name = String(input.name || '').trim().slice(0, 40);

  if (!name) throw new Error('平台名称不能为空');
  if (!/^https?:\/\//i.test(url)) throw new Error('请输入有效的 http/https 网站地址');
  if (type === 'search' && !url.includes('{keyword}')) {
    throw new Error('搜索平台的网址必须包含 {keyword} 占位符');
  }

  const parser = previous ? previous.parser : type === 'feed' ? 'rss' : 'html';
  const session = previous && previous.session !== undefined
    ? previous.session
    : SESSION_BY_PARSER[parser] || '';

  return {
    id: previous ? previous.id : `site-${crypto.randomUUID().slice(0, 8)}`,
    name,
    type,
    parser,
    url,
    authority: clampAuthority(input.authority, previous ? previous.authority : 1),
    enabled: input.enabled === undefined ? (previous ? previous.enabled : true) : Boolean(input.enabled),
    builtin: Boolean(previous && previous.builtin),
    session,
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

module.exports = {
  DEFAULT_PLATFORMS,
  LOGIN_SESSIONS,
  SESSION_PARTITIONS,
  clampAuthority,
  normalizePlatform,
  normalizePlatforms
};
