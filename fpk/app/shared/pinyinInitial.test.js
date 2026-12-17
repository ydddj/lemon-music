import test from 'node:test'
import assert from 'node:assert/strict'
import { INITIAL_LETTERS, isValidInitial, getPinyinInitial } from './pinyinInitial.js'

test('INITIAL_LETTERS 包含完整 A-Z 与 #，isValidInitial 校验准确', () => {
  assert.equal(INITIAL_LETTERS.length, 27)
  assert.equal(INITIAL_LETTERS[0], 'A')
  assert.equal(INITIAL_LETTERS[25], 'Z')
  assert.equal(INITIAL_LETTERS[26], '#')

  for (const ch of INITIAL_LETTERS) {
    assert.equal(isValidInitial(ch), true, `应判定 ${ch} 为合法首字母`)
  }
  for (const bad of ['', 'a', 'z', 'AB', '1', '中', null, undefined, 0, {}]) {
    assert.equal(isValidInitial(bad), false, `不应判定 ${String(bad)} 为合法首字母`)
  }
})

test('getPinyinInitial 正确识别简体与繁体中文歌手', () => {
  const cases = [
    ['周杰伦', 'Z'],
    ['林俊杰', 'L'],
    ['陈奕迅', 'C'],
    ['陳奕迅', 'C'],
    ['劉德華', 'L'],
    ['張學友', 'Z'],
    ['鄧紫棋', 'D'],
    ['謝霆鋒', 'X'],
    ['許嵩', 'X'],
    ['薛之謙', 'X'],
    ['黃家駒', 'H'],
    ['蘇打綠', 'S'],
    ['蕭敬騰', 'X'],
    ['盧廣仲', 'L'],
    ['羅大佑', 'L'],
    ['齊豫', 'Q'],
    ['歐陽菲菲', 'O'],
    ['阿杜', 'A'],
    ['白安', 'B'],
    ['二手玫瑰', 'E'],
    ['房东的猫', 'F'],
    ['告五人', 'G'],
    ['哈林', 'H'],
    ['金志文', 'J'],
    ['康姆士', 'K'],
    ['毛不易', 'M'],
    ['那英', 'N'],
    ['喔喔', 'O'],
    ['潘玮柏', 'P'],
    ['七叔', 'Q'],
    ['群星 (Various Artists)', 'Q'],
    ['孙燕姿', 'S'],
    ['陶喆', 'T'],
    ['王菲', 'W'],
    ['西单女孩', 'X'],
    ['杨丞琳', 'Y'],
    ['赵雷', 'Z'],
  ]
  for (const [name, expected] of cases) {
    assert.equal(getPinyinInitial(name), expected, `${name} 应归入 ${expected}`)
  }
})

test('getPinyinInitial 覆盖全部 20 个内置华语常见多音姓歌手（含繁体）', () => {
  const polyphoneCases = [
    ['单依纯', 'S'],
    ['單依純', 'S'],
    ['曾轶可', 'Z'],
    ['朴树', 'P'],
    ['仇志', 'Q'],
    ['解晓东', 'X'],
    ['区瑞强', 'O'],
    ['區瑞強', 'O'],
    ['查理', 'Z'],
    ['乐团', 'Y'],
    ['樂團', 'Y'],
    ['覃健军', 'Q'],
    ['盖丽丽', 'G'],
    ['蓋麗麗', 'G'],
    ['任贤齐', 'R'],
    ['繁花', 'P'],
    ['华晨宇', 'H'],
    ['華晨宇', 'H'],
    ['秘先生', 'B'],
    ['冼星海', 'X'],
    ['种姓', 'C'],
    ['種姓', 'C'],
    ['缪杰', 'M'],
    ['繆傑', 'M'],
    ['晟宇', 'S'],
    ['重塑雕像的权利', 'C'],
    ['长宇', 'C'],
    ['長宇', 'C'],
  ]
  for (const [name, expected] of polyphoneCases) {
    assert.equal(getPinyinInitial(name), expected, `多音姓 ${name} 应归入 ${expected}`)
  }
})

test('getPinyinInitial 正确识别拉丁字母（含大小写、全角与 NFKD 变音符）', () => {
  const latinCases = [
    ['Adele', 'A'],
    ['  coldplay ', 'C'],
    ['jay chou', 'J'],
    ['Zedd', 'Z'],
    ['ＡＢＣ', 'A'],
    ['ｚed', 'Z'],
    ['Édith Piaf', 'E'],
    ['élan', 'E'],
    ['Álex Ubago', 'A'],
    ['Özil', 'O'],
    ['Çeline', 'C'],
    ['Ñengo Flow', 'N'],
    ['Über', 'U'],
    ['ØZI', 'O'],
    ['Ænema', 'A'],
  ]
  for (const [name, expected] of latinCases) {
    assert.equal(getPinyinInitial(name), expected, `拉丁 ${name} 应归入 ${expected}`)
  }
})

test('getPinyinInitial 将数字、日韩假名/谚文、符号与空串统一归入 #', () => {
  const hashCases = [
    '',
    '   ',
    null,
    undefined,
    '5566',
    '2NE1',
    '1975',
    'あいみょん',
    'ヨルシカ',
    '방탄소년단',
    '아이유',
    '#hashtag',
    '@user',
    '™Brand',
    'Ⅰ代',
    '🎵Music',
    '...',
  ]
  for (const name of hashCases) {
    assert.equal(getPinyinInitial(name), '#', `${String(name)} 应归入 #`)
  }
})
