/**
 * 情绪文本先验：用歌名 / 艺人 / 专辑 / 风格纠偏纯音频模型。
 * 华语曲库里「悲伤歌词 + 明亮编曲」或反过来很常见，单靠频谱/西方 emoMusic 容易偏。
 */

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n))
}

/** @param {string} text */
function normText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s_\-./\\|+]+/g, ' ')
    .trim()
}

/**
 * 规则：命中加分；weight 越大越敢纠偏。
 * valence：悲伤←负 / 开心→正；arousal：平静←负 / 激昂→正
 */
const RULES = [
  // —— 伤感 / 低落（强信号：歌名里的「痛/苦/边缘」等）——
  {
    // 「爱与痛的边缘」类：爱+痛、心痛、苦痛；排除痛快/痛饮
    re: /爱与痛|痛的边缘|心痛|苦痛|疼痛|沉痛|酸痛|悲痛|痛彻|刺痛|(?<![快畅])痛(?![快饮骂打打骂])/,
    valence: -0.72,
    arousal: -0.18,
    w: 1.45,
  },
  {
    re: /伤感|难过|哭泣|眼泪|分手|离开|寂寞|孤独|想你|思念|遗憾|心碎|挽歌|葬礼|抑郁|忧伤|离别|绝恋|错爱|泪|哭|孤|寂|殇|恨|悲|凉|冷漠|落空|错过|再也|没了你|失去|心酸|委屈|无奈|苦恋|苦涩|徘徊|抉择|流浪远方(?!的梦想)/,
    valence: -0.55,
    arousal: -0.12,
    w: 1.15,
  },
  {
    re: /\b(sad|cry|crying|tears|lonely|loneliness|sorrow|grief|broken|heartbreak|miss you|goodbye|farewell|blue\b|depress|pain|edge of)\b/,
    valence: -0.5,
    arousal: -0.1,
    w: 1.05,
  },
  // —— 怀旧 / 古风 / 戏曲民谣（「再唱梅花谣」类：不是欢快，是怅惘）——
  {
    re: /梅花谣|再唱梅花|梅花三弄|梅花$/,
    valence: -0.48,
    arousal: -0.28,
    w: 1.35,
  },
  {
    re: /再唱|重唱|又见|再回|旧梦|往事|怀旧|故人|当年|曾经|梦回|回忆录|人面不知|物是人非|红尘|江湖远|相思|惆怅|苍凉|凄美|婉转|戏韵|戏腔|黄梅|越剧|昆曲|京剧|评弹|二胡|箫声|古风|国风/,
    valence: -0.38,
    arousal: -0.22,
    w: 1.05,
  },
  {
    re: /梅花|梨花|菊花|杨花|落花|残花|花落|花谢/,
    valence: -0.32,
    arousal: -0.2,
    w: 0.95,
  },
  // —— 开心 / 甜蜜 ——
  {
    re: /快乐|开心|幸福|欢快|跳舞|派对|阳光|微笑|甜蜜|告白|庆祝|狂欢|喜悦|甜蜜蜜|好心情|蹦迪/,
    valence: 0.52,
    arousal: 0.22,
    w: 1.1,
  },
  {
    re: /\b(happy|happiness|joy|cheerful|dance|party|smile|sunshine|celebrate|upbeat|feel good)/,
    valence: 0.48,
    arousal: 0.2,
    w: 1,
  },
  // —— 治愈 / 安静 ——
  {
    re: /安眠|轻音乐|冥想|瑜伽|雨声|钢琴曲|纯音乐|疗愈|治愈|宁静|安静|助眠|放空|温柔|舒缓/,
    valence: 0.18,
    arousal: -0.48,
    w: 1.05,
  },
  {
    re: /\b(ambient|chill|lofi|lo-fi|sleep|relax|meditation|piano solo|instrumental|calm|soft)/,
    valence: 0.12,
    arousal: -0.45,
    w: 1,
  },
  // —— 热血 / 激昂 ——
  {
    re: /热血|燃起来|战歌|狂暴|激昂|硬核|重金属|电音狂欢|冲锋|燃向/,
    valence: 0.22,
    arousal: 0.62,
    w: 1.15,
  },
  {
    re: /\b(rock|metal|hardcore|punk|edm|trap|battle|rage|anthem|hype|intense)\b/,
    valence: 0.1,
    arousal: 0.55,
    w: 1,
  },
  // —— 深夜 ——
  {
    re: /深夜|失眠|月亮|晚安|夜色|午夜|夜曲|nocturne|midnight|insomnia|night drive|夜/,
    valence: -0.08,
    arousal: -0.38,
    w: 0.85,
  },
  // —— 旅行 / 公路 ——
  {
    re: /旅行|公路|自驾|远方|流浪|旅程|road trip|travel|journey|wander/,
    valence: 0.2,
    arousal: 0.18,
    w: 0.7,
  },
]

const GENRE_RULES = [
  { re: /blues|ballad|慢歌|抒情|民谣.*伤|sad|soul.*blue/, valence: -0.35, arousal: -0.15, w: 0.9 },
  { re: /dance|disco|edm|电音|舞曲|house|techno|trance/, valence: 0.25, arousal: 0.45, w: 0.95 },
  { re: /metal|punk|hardcore|hard rock|重金属|摇滚/, valence: 0.05, arousal: 0.5, w: 0.95 },
  { re: /ambient|new age|classical|古典|轻音乐|healing|yoga/, valence: 0.15, arousal: -0.4, w: 0.9 },
  { re: /hip.?hop|rap|说唱|trap/, valence: 0.05, arousal: 0.28, w: 0.65 },
  { re: /jazz|爵士/, valence: 0.08, arousal: -0.08, w: 0.45 },
  { re: /r&?b|rhythm/, valence: 0.12, arousal: 0.05, w: 0.4 },
]

/**
 * @param {{ title?: string, artist?: string, album?: string, genre?: string, filePath?: string }} meta
 * @returns {{ valence: number, arousal: number, confidence: number, hits: string[] }}
 */
export function computeMoodTextPrior(meta = {}) {
  const title = normText(meta.title)
  const artist = normText(meta.artist)
  const album = normText(meta.album)
  const genre = normText(meta.genre)
  const fileBase = normText(String(meta.filePath || '').split(/[/\\]/).pop()?.replace(/\.[^.]+$/, '') || '')

  // 歌名权重最高，风格次之，专辑/文件名较弱
  const bags = [
    { text: title, mul: 1.25 },
    { text: genre, mul: 1.05 },
    { text: album, mul: 0.55 },
    { text: artist, mul: 0.35 },
    { text: fileBase, mul: 0.4 },
  ]

  let vSum = 0
  let aSum = 0
  let wSum = 0
  const hits = []

  for (const bag of bags) {
    if (!bag.text) continue
    for (const rule of RULES) {
      if (!rule.re.test(bag.text)) continue
      const w = rule.w * bag.mul
      vSum += rule.valence * w
      aSum += rule.arousal * w
      wSum += w
      if (hits.length < 8) hits.push(rule.re.source.slice(0, 24))
    }
  }

  if (genre) {
    for (const rule of GENRE_RULES) {
      if (!rule.re.test(genre)) continue
      const w = rule.w
      vSum += rule.valence * w
      aSum += rule.arousal * w
      wSum += w
      if (hits.length < 8) hits.push(`g:${rule.re.source.slice(0, 20)}`)
    }
  }

  if (wSum < 1e-6) {
    return { valence: 0, arousal: 0, confidence: 0, hits: [] }
  }

  // 多规则平均，置信度随命中权重饱和
  const valence = clamp(vSum / wSum, -1, 1)
  const arousal = clamp(aSum / wSum, -1, 1)
  const confidence = clamp(1 - Math.exp(-wSum / 1.35), 0, 1)
  return {
    valence: Math.round(valence * 1000) / 1000,
    arousal: Math.round(arousal * 1000) / 1000,
    confidence: Math.round(confidence * 1000) / 1000,
    hits,
  }
}

/**
 * 把文本先验并入音频坐标。
 * 强标题信号（如「爱与痛…」）提高混合上限，并钳制，避免明亮编曲把伤感歌推到开心区。
 * @param {number} valence
 * @param {number} arousal
 * @param {{ valence: number, arousal: number, confidence: number }} prior
 * @param {{ maxMix?: number }} [opts]
 */
export function blendMoodWithTextPrior(valence, arousal, prior, opts = {}) {
  const conf = Number(prior?.confidence) || 0
  if (conf < 0.08) {
    return {
      valence: clamp(Number(valence) || 0, -1, 1),
      arousal: clamp(Number(arousal) || 0, -1, 1),
    }
  }
  const maxMix = Number(opts.maxMix)
  const baseCap = Number.isFinite(maxMix) ? maxMix : 0.42
  const strongSad = conf >= 0.35 && prior.valence <= -0.35
  const strongHappy = conf >= 0.35 && prior.valence >= 0.4
  const mixCap = (strongSad || strongHappy) ? Math.max(baseCap, 0.78) : baseCap
  const mix = clamp(conf * (strongSad || strongHappy ? 1.05 : 1) * mixCap, 0, mixCap)
  let outV = (1 - mix) * (Number(valence) || 0) + mix * prior.valence
  let outA = (1 - mix) * (Number(arousal) || 0) + mix * prior.arousal
  // 硬钳：歌名明显伤感/怀旧时，不允许仍停在「开心半区」
  if (strongSad && outV > -0.15) outV = -0.26 + Math.min(0, prior.valence) * 0.12
  if (strongHappy && outV < 0.2) outV = 0.28 + Math.max(0, prior.valence) * 0.1
  // 怀旧类同时压低唤醒，避免「慢歌却显得欢快」
  if (strongSad && prior.arousal < -0.15 && outA > 0.05) outA = -0.12
  return {
    valence: clamp(outV, -1, 1),
    arousal: clamp(outA, -1, 1),
  }
}
