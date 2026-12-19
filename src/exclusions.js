'use strict';

function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\-—–·|｜:：,，.。!！?？"'“”‘’（）()【】\[\]《》<>〜~]/g, '')
    .slice(0, 80);
}

function bigrams(text) {
  const grams = new Set();
  if (text.length < 2) {
    if (text) grams.add(text);
    return grams;
  }
  for (let index = 0; index < text.length - 1; index += 1) {
    grams.add(text.slice(index, index + 2));
  }
  return grams;
}

function similarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const gram of setA) {
    if (setB.has(gram)) intersection += 1;
  }
  return (2 * intersection) / (setA.size + setB.size);
}

/**
 * 用户标记过的“非人事”标题会被记录；相同或高度相似的标题后续尽量少收录。
 */
function createExclusionMatcher(rules) {
  const profiles = (rules || []).map((rule) => {
    const normalized = normalizeTitle(rule.title || rule.key);
    return { key: normalized, grams: bigrams(normalized) };
  }).filter((rule) => rule.key);

  return function isExcluded(title) {
    const normalized = normalizeTitle(title);
    if (!normalized) return false;
    const grams = bigrams(normalized);
    for (const rule of profiles) {
      if (rule.key === normalized) return true;
      // 短标题只做精确匹配，避免误伤其他人事新闻
      if (normalized.length >= 10 && rule.key.length >= 10 && similarity(grams, rule.grams) >= 0.62) {
        return true;
      }
    }
    return false;
  };
}

module.exports = { normalizeTitle, createExclusionMatcher };
