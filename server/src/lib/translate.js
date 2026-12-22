// 外文地名 → 简体中文。优先走本机 LLM（OpenAI 兼容 new-api），
// 失败时回退 MyMemory；两者都失败则原样返回，绝不阻断主流程。
import { fetchJson, UpstreamError } from './http.js';

const LLM_BASE = String(process.env.LLM_API_BASE || '').replace(/\/+$/, '');
const LLM_KEY = String(process.env.LLM_API_KEY || '').trim();
const LLM_MODEL = String(process.env.LLM_MODEL || 'deepseek-v4.1-flash');
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CACHE = 3000;
const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';

/** text -> { text, at } */
const cache = new Map();
const KANA_RE = /[\u3040-\u30ff]/;
const HANGUL_RE = /[\uac00-\ud7af]/;
const CYRILLIC_RE = /[\u0400-\u04ff]/;
const ARABIC_RE = /[\u0600-\u06ff]/;
const THAI_RE = /[\u0e00-\u0e7f]/;
const DEVANAGARI_RE = /[\u0900-\u097f]/;
const HAN_RE = /\p{Script=Han}/u;
const LETTER_RE = /\p{L}/gu;
const HAN_G_RE = /\p{Script=Han}/gu;

const COUNTRY_LANG = {
  JP: 'ja', KR: 'ko', CN: 'zh', TW: 'zh', HK: 'zh', MO: 'zh',
  FR: 'fr', MC: 'fr', SN: 'fr', CI: 'fr', ML: 'fr', BF: 'fr', NE: 'fr', TG: 'fr',
  BJ: 'fr', GA: 'fr', CG: 'fr', CD: 'fr', CM: 'fr', MG: 'fr', HT: 'fr', LU: 'fr',
  DE: 'de', AT: 'de', LI: 'de', CH: 'de',
  ES: 'es', MX: 'es', AR: 'es', CO: 'es', PE: 'es', VE: 'es', CL: 'es', EC: 'es',
  GT: 'es', CU: 'es', BO: 'es', DO: 'es', HN: 'es', PY: 'es', SV: 'es', NI: 'es',
  CR: 'es', PA: 'es', UY: 'es', PR: 'es',
  IT: 'it', SM: 'it', VA: 'it', PT: 'pt', BR: 'pt', AO: 'pt', MZ: 'pt', CV: 'pt',
  NL: 'nl', BE: 'nl', PL: 'pl', CZ: 'cs', SK: 'sk', HU: 'hu', RO: 'ro', BG: 'bg',
  GR: 'el', SE: 'sv', NO: 'no', DK: 'da', FI: 'fi', IS: 'is', TR: 'tr',
  RU: 'ru', BY: 'ru', KZ: 'ru', KG: 'ru', TJ: 'ru', UA: 'uk', MN: 'mn',
  ID: 'id', MY: 'ms', VN: 'vi', TH: 'th', PH: 'tl', IN: 'hi', PK: 'ur', BD: 'bn',
  IR: 'fa', IL: 'he', SA: 'ar', AE: 'ar', EG: 'ar', MA: 'ar', DZ: 'ar', TN: 'ar',
  LY: 'ar', JO: 'ar', LB: 'ar', SY: 'ar', IQ: 'ar', KW: 'ar', QA: 'ar', BH: 'ar',
  OM: 'ar', YE: 'ar', SD: 'ar',
};

export function detectLanguage(text, countryCode) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (KANA_RE.test(s)) return 'ja';
  if (HANGUL_RE.test(s)) return 'ko';
  if (CYRILLIC_RE.test(s)) return 'ru';
  if (ARABIC_RE.test(s)) return 'ar';
  if (THAI_RE.test(s)) return 'th';
  if (DEVANAGARI_RE.test(s)) return 'hi';
  const cc = String(countryCode || '').toUpperCase();
  if (cc === 'JP') return 'ja';
  if (cc === 'KR') return 'ko';
  if (cc && COUNTRY_LANG[cc]) return COUNTRY_LANG[cc];
  if (HAN_RE.test(s)) return 'zh';
  return 'en';
}

/** 是否已经是中文（无需翻译）：有汉字、无假名/谚文，且不是日本地点 */
export function isAlreadyChinese(text, countryCode) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (KANA_RE.test(s) || HANGUL_RE.test(s)) return false;
  const cc = String(countryCode || '').toUpperCase();
  if (cc === 'JP') return false;
  const han = (s.match(HAN_G_RE) || []).length;
  const letters = (s.match(LETTER_RE) || []).length;
  return letters > 0 && han / letters >= 0.5;
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) {
    cache.delete(key);
    return null;
  }
  // LRU 顺序
  cache.delete(key);
  cache.set(key, hit);
  return hit.text;
}

function cacheSet(key, text) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { text, at: Date.now() });
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
}

function extractJsonArray(content) {
  const s = String(content || '').trim();
  const fenced = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    const v = JSON.parse(fenced);
    if (Array.isArray(v)) return v;
  } catch {
    /* 继续尝试从文本中截取 */
  }
  const m = fenced.match(/\[[\s\S]*\]/);
  if (m) {
    try {
      const v = JSON.parse(m[0]);
      if (Array.isArray(v)) return v;
    } catch {
      /* ignore */
    }
  }
  return null;
}

const SYSTEM_PROMPT =
  '你是地图地名翻译器。把用户给出的外文地名（街道、区县、城市、州省、国家等）翻译成自然、通行的简体中文。'
  + '使用约定俗成的译名（例如 Paris→巴黎、Tokyo→东京、Île-de-France→法兰西岛大区、Avenue Anatole France→阿纳托尔·法朗士大道）；'
  + '日文地名按日文汉字对应简化字（東京都→东京都、埼玉県→埼玉县），保留地名原意的专有名词可音译。'
  + '输入是 JSON 字符串数组，输出必须是字段完全一致的 JSON 字符串数组，顺序一致，不要解释，不要加引号以外的内容。'
  + '已经是中文的条目原样返回；无法翻译时也原样返回。';

async function llmTranslate(texts) {
  if (!LLM_BASE || !LLM_KEY) throw new UpstreamError('LLM 未配置', 0);
  const payload = {
    model: LLM_MODEL,
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(texts) },
    ],
  };
  const raw = await fetchJson(`${LLM_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${LLM_KEY}`,
    },
    body: JSON.stringify(payload),
    timeout: 12000,
  });
  const content = raw?.choices?.[0]?.message?.content;
  const arr = extractJsonArray(content);
  if (!Array.isArray(arr) || arr.length !== texts.length) {
    throw new UpstreamError('LLM 翻译返回格式异常', 502);
  }
  return arr.map((v) => (typeof v === 'string' ? v.trim() : ''));
}

async function myMemoryTranslate(text, sourceLang) {
  const params = new URLSearchParams({
    q: text,
    langpair: `${sourceLang || 'en'}|zh-CN`,
  });
  try {
    const raw = await fetchJson(`${MYMEMORY_URL}?${params}`, { timeout: 8000 });
    const status = Number(raw?.responseStatus);
    const t = String(raw?.responseData?.translatedText || '').trim();
    if (status !== 200 || !t || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t)) return null;
    return t;
  } catch {
    return null;
  }
}

/**
 * 批量翻译地名（带缓存）。返回与输入等长的数组；任何一条失败都回退原文。
 * 空串、纯中文条目直接原样返回，不消耗上游。
 */
export async function translatePlaceNames(texts, countryCodes = []) {
  const list = Array.isArray(texts) ? texts.map((t) => String(t ?? '').trim()) : [];
  const out = list.slice();
  const todo = [];
  const seen = new Map();

  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    if (!s || isAlreadyChinese(s, countryCodes[i])) continue;
    const ck = `tr:${s}`;
    const hit = cacheGet(ck);
    if (hit !== null) {
      out[i] = hit;
      continue;
    }
    if (seen.has(s)) {
      todo.push({ i, s, aliasOf: seen.get(s) });
    } else {
      seen.set(s, i);
      todo.push({ i, s, aliasOf: null });
    }
  }
  if (!todo.length) return out;

  const unique = [...new Set(todo.filter((x) => x.aliasOf === null).map((x) => x.s))];
  const translated = new Map();
  const missing = unique.filter((s) => {
    const hit = cacheGet(`tr:${s}`);
    if (hit !== null) {
      translated.set(s, hit);
      return false;
    }
    return true;
  });

  if (missing.length) {
    let llmDone = false;
    try {
      const arr = await llmTranslate(missing);
      for (let k = 0; k < missing.length; k += 1) {
        const src = missing[k];
        const val = arr[k];
        if (val && val.length <= 200) {
          translated.set(src, val);
          cacheSet(`tr:${src}`, val);
          llmDone = true;
        }
      }
    } catch (err) {
      if (!(err instanceof UpstreamError)) {
        console.log(JSON.stringify({ level: 'warn', msg: 'llm translate failed', err: String(err?.message || err) }));
      }
    }

    // LLM 未覆盖的条目回退 MyMemory
    const fallbackItems = [];
    for (const src of missing) {
      if (translated.has(src)) continue;
      const idx = list.indexOf(src);
      const cc = countryCodes[idx];
      fallbackItems.push({ src, lang: detectLanguage(src, cc) });
    }
    // 并发 4 条
    let cursor = 0;
    const worker = async () => {
      while (cursor < fallbackItems.length) {
        const item = fallbackItems[cursor];
        cursor += 1;
        if (!item) continue;
        let val = null;
        // MyMemory 对拉丁文字用英语源语言效果更稳（法/德等拉丁地名用英语中转），
        // 其他文字（日/韩/俄/阿/泰/印地）用对应源语言。
        const detected = item.lang;
        const lang = ['ja', 'ko', 'ru', 'ar', 'th', 'hi'].includes(detected) ? detected : 'en';
        val = await myMemoryTranslate(item.src, lang);
        if (val && val.length <= 200) {
          translated.set(item.src, val);
          cacheSet(`tr:${item.src}`, val);
        } else if (!llmDone) {
          // 确保后续不会无限重试；保留原文
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, fallbackItems.length) }, () => worker()));
  }

  for (const item of todo) {
    const val = translated.get(item.s);
    if (val !== undefined) out[item.i] = val;
  }
  return out;
}

export function translationStats() {
  return { configured: Boolean(LLM_BASE && LLM_KEY), model: LLM_MODEL, cacheSize: cache.size };
}
