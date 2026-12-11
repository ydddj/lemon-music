/**
 * 零依赖拼音首字母工具（前后端共享：Node / 浏览器）。
 *
 * 判定顺序：
 * 1. 去除首尾空白，取首个 Unicode 码点；空串归 '#'
 * 2. 拉丁字母（含全角与 NFKD 去除变音符）→ 大写 A–Z
 * 3. 内置华语常见歌手多音姓覆盖表（兼容简繁体）
 * 4. 简繁体 CJK 统一表意文字经 Intl.Collator('zh-CN-u-co-pinyin') + 23 声母边界字归入 A–Z
 * 5. 其余（数字、符号、日韩假名/谚文等）统一归 '#'
 */

import { toSimplified } from './zhT2s.js'

/** 规范首字母分组顺序：A–Z 在前，# 在后 */
export const INITIAL_LETTERS = Object.freeze([
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
  'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
  '#',
])

const VALID_INITIAL_SET = new Set(INITIAL_LETTERS)

/**
 * 华语常见歌手多音姓覆盖表（简体为主，查表前会同时尝试繁→简映射）。
 * 覆盖 Intl.Collator 默认读音与常见姓氏/艺名习惯不一致的字。
 */
const POLYPHONE_SURNAME_INITIALS = Object.freeze({
  单: 'S', // 单依纯 / 单田芳 (shàn)
  曾: 'Z', // 曾轶可 / 曾沛慈 (zēng)
  朴: 'P', // 朴树 (pǔ)
  仇: 'Q', // 仇志 (qiú)
  解: 'X', // 解晓东 (xiè)
  区: 'O', // 区瑞强 (ōu)
  查: 'Z', // 查姓 (zhā)
  乐: 'Y', // 乐团 / 乐华 (yuè)
  覃: 'Q', // 覃姓 (qín)
  盖: 'G', // 盖姓 (gě/gài)
  任: 'R', // 任贤齐 / 任然 (rén)
  繁: 'P', // 繁姓 (pó)
  华: 'H', // 华晨宇 (huà/huá)
  秘: 'B', // 秘姓 (bì)
  冼: 'X', // 冼星海 (xiǎn)
  种: 'C', // 种姓 (chóng)
  缪: 'M', // 缪杰 (miào)
  晟: 'S', // 晟 (shèng)
  重: 'C', // 重塑雕像的权利 (chóng)
  长: 'C', // 长宇 (cháng)
})

/** NFKD 无法直接拆出 ASCII 基字母的常见拉丁扩展字母兜底 */
const SPECIAL_LATIN_INITIALS = Object.freeze({
  Æ: 'A', æ: 'A',
  Ø: 'O', ø: 'O',
  Œ: 'O', œ: 'O',
  Ł: 'L', ł: 'L',
  Đ: 'D', đ: 'D',
  Ð: 'D', ð: 'D',
  ß: 'S',
})

/**
 * CLDR zh-CN-u-co-pinyin 23 个拼音声母边界字（汉语拼音无 I / U / V 声母）。
 * 每个字均为该声母段在 ICU/CLDR 拼音序中的首个 CJK 汉字，严格单调递增。
 */
const PINYIN_BOUNDARIES = Object.freeze([
  ['A', '吖'],
  ['B', '八'],
  ['C', '嚓'],
  ['D', '咑'],
  ['E', '妸'],
  ['F', '发'],
  ['G', '旮'],
  ['H', '哈'],
  ['J', '丌'],
  ['K', '咔'],
  ['L', '垃'],
  ['M', '呣'],
  ['N', '拏'],
  ['O', '喔'],
  ['P', '妑'],
  ['Q', '七'],
  ['R', '呥'],
  ['S', '仨'],
  ['T', '他'],
  ['W', '屲'],
  ['X', '夕'],
  ['Y', '丫'],
  ['Z', '帀'],
])

const LATIN_LETTER_RE = /^(?=\p{Script=Latin})\p{Letter}$/u
const CJK_IDEOGRAPH_RE = /^[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]$/u

/** @type {Intl.Collator | null} */
let pinyinCollator = null

function getPinyinCollator() {
  if (!pinyinCollator) {
    pinyinCollator = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base' })
  }
  return pinyinCollator
}

/**
 * 判断是否为合法首字母分组键（'A'..'Z' 或 '#'）。
 * @param {unknown} v
 * @returns {boolean}
 */
export function isValidInitial(v) {
  return typeof v === 'string' && VALID_INITIAL_SET.has(v)
}

function resolveLatinInitial(ch) {
  const code = ch.codePointAt(0) || 0
  // ASCII A-Z / a-z
  if (code >= 0x41 && code <= 0x5A) return ch
  if (code >= 0x61 && code <= 0x7A) return ch.toUpperCase()
  // 全角拉丁 Ａ-Ｚ / ａ-ｚ
  if (code >= 0xFF21 && code <= 0xFF3A) return String.fromCharCode(code - 0xFEE0)
  if (code >= 0xFF41 && code <= 0xFF5A) return String.fromCharCode(code - 0xFEE0).toUpperCase()

  if (!LATIN_LETTER_RE.test(ch)) return ''
  const decomposed = ch.normalize('NFKD').replace(/\p{Mn}+/gu, '')
  if (decomposed && /^[A-Za-z]/.test(decomposed)) {
    return decomposed[0].toUpperCase()
  }
  return SPECIAL_LATIN_INITIALS[ch] || ''
}

function resolveCjkInitial(ch) {
  // 1. 先查多音姓覆盖表（原字 + 繁→简）
  if (POLYPHONE_SURNAME_INITIALS[ch]) return POLYPHONE_SURNAME_INITIALS[ch]
  const simplified = toSimplified(ch)
  if (simplified && POLYPHONE_SURNAME_INITIALS[simplified]) {
    return POLYPHONE_SURNAME_INITIALS[simplified]
  }

  // 2. 经 Intl.Collator('zh-CN-u-co-pinyin') 二分查找 23 声母边界字
  const collator = getPinyinCollator()
  const target = simplified || ch
  if (collator.compare(target, PINYIN_BOUNDARIES[0][1]) < 0) return '#'

  let lo = 0
  let hi = PINYIN_BOUNDARIES.length - 1
  let result = '#'
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (collator.compare(target, PINYIN_BOUNDARIES[mid][1]) >= 0) {
      result = PINYIN_BOUNDARIES[mid][0]
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return result
}

/**
 * 计算名称对应的拼音/拉丁首字母（'A'..'Z' 或 '#'）。
 * @param {string} name
 * @returns {string}
 */
export function getPinyinInitial(name) {
  const trimmed = String(name ?? '').trim()
  if (!trimmed) return '#'
  const firstCode = trimmed.codePointAt(0)
  if (firstCode == null) return '#'
  const firstChar = String.fromCodePoint(firstCode)

  const latin = resolveLatinInitial(firstChar)
  if (latin) return latin

  if (CJK_IDEOGRAPH_RE.test(firstChar)) {
    return resolveCjkInitial(firstChar)
  }

  return '#'
}
