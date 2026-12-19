'use strict';

/**
 * 将人事新闻归类：升职 / 降职 / 平迁 / 离职 / 其他
 * 优先级：降职 > 离职 > 升职 > 平迁 > 其他
 */
const CATEGORY_RULES = [
  {
    category: '降职',
    words: ['降职', '免职', '撤职', '罢免', '解聘', '开除', '辞退', '降级', '免去', '停职', '问责', '下课', '贬职']
  },
  {
    category: '离职',
    words: ['辞职', '离职', '辞任', '请辞', '辞去', '退休', '离任', '离开', '退出', '卸任']
  },
  {
    category: '升职',
    words: ['升职', '晋升', '提拔', '升任', '履新', '出任', '任命', '接任', '新任', '担任', '掌舵', '上调', '委任', '接棒', '当选']
  },
  {
    category: '平迁',
    words: ['平调', '调任', '调岗', '轮岗', '转任', '调离', '换岗', '平移', '交流任职', '挂职']
  },
  {
    category: '其他',
    words: ['人事调整', '人事变动', '人事任免', '组织架构', '架构调整', '裁员', '优化', '招聘', '入职', '岗位调整', '人事']
  }
];

const CATEGORY_ORDER = CATEGORY_RULES.map((rule) => rule.category);

function detectCategory(text) {
  const source = String(text || '');
  for (const rule of CATEGORY_RULES) {
    for (const word of rule.words) {
      if (source.includes(word)) return rule.category;
    }
  }
  return '其他';
}

const COMPANY_SUFFIX = '(?:集团|公司|科技|银行|控股|股份|有限|实业|资本|证券|基金|保险|人寿|财险|产险|信托|投资|地产|置业|汽车|药业|医药|电气|通信|网络|传媒|文化|能源|航空|物流|食品|酒业|乳业|家电|零售|电商|在线|数科|金服|大学|学院|医院|研究院|交易所|事务所|工作室|部门|事业部|研究院)';

const ROLE_WORDS = '(?:联席|副|执行|代理|前|原|现任|新任)?(?:CEO|CTO|CFO|COO|CMO|董事长|总经理|总裁|副总裁|首席[\\u4e00-\\u9fa5]{0,8}官|董事会秘书|董秘|独立董事|监事长|监事|证券事务代表|党委书记)';

const LEADING_NOISE = /^(?:正式|突发|重磅|最新|独家|刚刚|官宣|宣布|发布|披露|回应|进行|完成|启动|迎来|再现|发生|关于|涉嫌|原|前|现|该公司|公司|集团|曾|在|被|将|已|未|还|又|再|就|都|也)+/;
const TRAILING_NOISE = /(?:重要人事|人事调整|人事变动|人事任免|人事|高管|官宣|最新|独家|重磅|公告|突发|调整)+$/;

const COMPANY_BLACKLIST = new Set([
  '中国', '全国', '今年', '近日', '日前', '目前', '公司', '集团', '官方', '多地', '记者',
  '消息', '内部', '高层', '核心', '管理', '人事', '董事会', '监事会', '股东', '员工', '员工们',
  '国有', '上市', '民营', '外资', '大型', '知名', '多家', '这家', '该', '本', '全资', '控股',
  '多家跨国公司', '同行', '业内', '业界', '市场', '行业', '集团总部', '总部'
]);

const CANDIDATE_NOISE = [
  '多家', '跨国', '一家', '这家', '该', '曾在', '目前', '已经', '表示', '宣布', '回应',
  '进行', '完成', '启动', '发生', '涉嫌', '内部', '员工', '高管', '部门', '业务', '产品',
  '市场', '行业', '全球', '国内', '海外', '旗下', '正在', '即将', '通知', '公告', '会议',
  '活动', '项目', '计划', '报告', '数据', '业绩', '营收', '利润', '如果', '因为', '所以',
  '所长', '总经理', '总裁', '董事长', '副总裁', '董事', '监事', '首席', '经理', '总监',
  '主管', '研究员', '分析师', '局长', '主任', '院长', '团队', '小组'
];

const TRAILING_ROLE_FILLER = /(?:拟任|升任|出任|接任|调任|担任|就任|任)$/;

function normalizePrefix(text) {
  return String(text || '')
    .replace(/^[\s【】\[\]（）()「」<>《》"'“”·—\-–|｜:：,，.。!！?？]+/, '')
    .trim();
}

function cleanCandidate(raw) {
  let name = String(raw || '').replace(/\s+/g, '');
  name = name.replace(LEADING_NOISE, '');
  name = name.replace(TRAILING_NOISE, '');
  name = name.replace(TRAILING_ROLE_FILLER, '');
  name = name.replace(/[（(][^）)]*[）)]$/, '');
  return name.trim();
}

function isGeneric(name) {
  if (!name) return true;
  if (name.length > 18) return true;
  if (COMPANY_BLACKLIST.has(name)) return true;
  if (/^\d+$/.test(name)) return true;
  if (CANDIDATE_NOISE.some((word) => name.includes(word))) return true;
  if (/^(这|那|其|该|本|此|某|各|多|全|同|上述)/.test(name)) return true;
  return false;
}

function isReasonable(name) {
  return !isGeneric(name) && name.length >= 3;
}

function isReasonableShort(name) {
  return !isGeneric(name) && name.length >= 2;
}

/**
 * 优先使用用户自定义公司，其次从标题中粗略提取公司名。
 */
function detectCompany(title, summary = '', companies = []) {
  const text = normalizePrefix(title);
  const titleLower = String(title || '').toLowerCase();
  const summaryLower = String(summary || '').toLowerCase();
  const customCompanies = [...new Set(companies)]
    .filter((name) => typeof name === 'string' && name.trim())
    .sort((a, b) => b.length - a.length);

  for (const company of customCompanies) {
    if (titleLower.includes(company.toLowerCase())) return company;
  }
  for (const company of customCompanies) {
    if (summaryLower.includes(company.toLowerCase())) return company;
  }

  if (!text) return '未标注';

  const suffixRe = new RegExp(`[\\u4e00-\\u9fa5A-Za-z0-9（）()·]{2,16}${COMPANY_SUFFIX}`, 'g');
  const matches = text.match(suffixRe) || [];
  for (const match of matches) {
    const candidate = cleanCandidate(match);
    if (isReasonable(candidate)) return candidate;
  }

  const prefixMatch = text.match(/^([\u4e00-\u9fa5A-Za-z0-9·]{2,12}?)(?:宣布|发布|披露|回应|进行|完成|启动|迎来|发生|官宣|再现|调整|换帅)/);
  if (prefixMatch) {
    const candidate = cleanCandidate(prefixMatch[1]);
    if (isReasonable(candidate)) return candidate;
  }

  const colonMatch = text.match(/^([\u4e00-\u9fa5A-Za-z0-9·]{2,10})[：:]/);
  if (colonMatch) {
    const candidate = cleanCandidate(colonMatch[1]);
    if (isReasonable(candidate)) return candidate;
  }

  const amountMatch = text.match(/^([\u4e00-\u9fa5A-Za-z0-9·]{2,8}?)(?=\d+(?:\.\d+)?(?:亿|万|千))/);
  if (amountMatch) {
    const candidate = cleanCandidate(amountMatch[1]);
    if (isReasonableShort(candidate)) return candidate;
  }

  const roleRe = new RegExp(`([\\u4e00-\\u9fa5A-Za-z0-9·]{2,12}?)${ROLE_WORDS}`, 'g');
  const roleMatches = text.match(roleRe) || [];
  for (const match of roleMatches) {
    const candidate = cleanCandidate(match.replace(new RegExp(ROLE_WORDS), ''));
    if (isReasonable(candidate)) return candidate;
  }

  return '未标注';
}

module.exports = { detectCategory, detectCompany, CATEGORY_ORDER };
