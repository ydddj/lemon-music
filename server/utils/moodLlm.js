/**
 * 情绪地图 · 在线 AI 情绪分析（OpenAI 兼容协议）
 * 支持：DeepSeek / OpenAI / 通义千问（百炼 compatible-mode）
 * 失败时静默回退，不阻断本地音频分析。
 */

import { getMergedSettings } from './userSettings.js'

export const MOOD_LLM_PROVIDERS = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    hint: '无稳定免费档，按量很便宜；控制台 https://platform.deepseek.com',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    hint: '基本无注册赠金，需预充；控制台 https://platform.openai.com',
  },
  qwen: {
    id: 'qwen',
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    hint: '百炼新人常有免费 Token（北京区）；控制台 https://bailian.console.aliyun.com',
  },
}

const KEY_PREFIX = 'mood.llm.key.'
const TIMEOUT_MS = 25000

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n))
}

export function normalizeMoodLlmProvider(raw) {
  const v = String(raw || '').trim().toLowerCase()
  if (v === 'deepseek' || v === 'openai' || v === 'qwen') return v
  return 'deepseek'
}

export function getMoodLlmKeySettingName(provider) {
  return `${KEY_PREFIX}${normalizeMoodLlmProvider(provider)}`
}

/** @param {string|null} [userId] */
export function getMoodLlmConfig(userId = null) {
  let s = {}
  try {
    s = getMergedSettings(userId)
  } catch {
    s = {}
  }
  const provider = normalizeMoodLlmProvider(s['mood.llm.provider'])
  const enabled = s['mood.llm.enabled'] === 'true'
  const keyName = getMoodLlmKeySettingName(provider)
  const apiKey = String(s[keyName] || '').trim()
  const def = MOOD_LLM_PROVIDERS[provider]
  const baseUrl = String(s['mood.llm.baseUrl'] || '').trim().replace(/\/+$/, '') || def.baseUrl
  const model = String(s['mood.llm.model'] || '').trim() || def.model
  return {
    enabled,
    provider,
    apiKey,
    baseUrl,
    model,
    ready: Boolean(enabled && apiKey),
    label: def.label,
    hint: def.hint,
  }
}

/** 供前端展示：不回传完整 Key */
export function getMoodLlmPublicStatus(userId = null) {
  let s = {}
  try {
    s = getMergedSettings(userId)
  } catch {
    s = {}
  }
  const provider = normalizeMoodLlmProvider(s['mood.llm.provider'])
  const keys = {}
  for (const id of Object.keys(MOOD_LLM_PROVIDERS)) {
    const raw = String(s[getMoodLlmKeySettingName(id)] || '').trim()
    keys[id] = raw
      ? { configured: true, masked: raw.length <= 8 ? '********' : `${raw.slice(0, 3)}***${raw.slice(-4)}` }
      : { configured: false, masked: '' }
  }
  const cfg = getMoodLlmConfig(userId)
  return {
    enabled: cfg.enabled,
    provider,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    ready: cfg.ready,
    providers: Object.values(MOOD_LLM_PROVIDERS).map((p) => ({
      id: p.id,
      label: p.label,
      hint: p.hint,
      defaultModel: p.model,
      defaultBaseUrl: p.baseUrl,
      key: keys[p.id],
    })),
  }
}

function buildPrompt(meta, audioMood) {
  const title = String(meta?.title || '').trim() || '未知'
  const artist = String(meta?.artist || '').trim() || '未知'
  const album = String(meta?.album || '').trim() || ''
  const genre = String(meta?.genre || '').trim() || ''
  const lyric = String(meta?.lyric || meta?.lyrics || '').trim().slice(0, 800)
  const av = Number.isFinite(audioMood?.valence) ? audioMood.valence : 0
  const aa = Number.isFinite(audioMood?.arousal) ? audioMood.arousal : 0

  return [
    '你是华语流行/影视/戏曲音乐情绪标注助手。根据歌名、艺人、专辑、风格与可选歌词片段，判断情绪坐标。',
    '坐标系：valence ∈ [-1,1]（-1 悲伤/痛苦，1 开心/甜蜜）；arousal ∈ [-1,1]（-1 平静/舒缓，1 激昂/热血）。',
    '注意：明亮编曲也可能是伤感歌；「痛/分手/梅花谣/再唱/怀旧」等通常偏负向；不要因为编曲欢快就判开心。',
    '只输出一行 JSON，不要 markdown，不要解释：{"valence":number,"arousal":number,"label":"简短中文"}',
    '',
    `歌名：${title}`,
    `艺人：${artist}`,
    album ? `专辑：${album}` : '',
    genre ? `风格：${genre}` : '',
    lyric ? `歌词片段：${lyric}` : '',
    `音频初判：valence=${av.toFixed(3)}, arousal=${aa.toFixed(3)}（可参考，以文本语义为准）`,
  ].filter(Boolean).join('\n')
}

function extractJsonObject(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {}
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    return JSON.parse(m[0])
  } catch {
    return null
  }
}

/**
 * @param {object} meta
 * @param {{ valence?: number, arousal?: number }} audioMood
 * @param {ReturnType<typeof getMoodLlmConfig>} [cfg]
 */
export async function refineMoodWithLlm(meta, audioMood, cfg = null) {
  const config = cfg || getMoodLlmConfig(null)
  if (!config.enabled) return { ok: false, skipped: true, error: 'disabled' }
  if (!config.apiKey) return { ok: false, skipped: true, error: 'missing-api-key' }

  const url = `${config.baseUrl}/chat/completions`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        max_tokens: 120,
        messages: [
          { role: 'system', content: '你只输出合法 JSON 对象。' },
          { role: 'user', content: buildPrompt(meta, audioMood) },
        ],
      }),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      let detail = text.slice(0, 240)
      try {
        const errJson = JSON.parse(text)
        detail = errJson?.error?.message || errJson?.message || detail
      } catch {}
      return { ok: false, error: `HTTP ${res.status}: ${detail}`, provider: config.provider }
    }
    let data
    try {
      data = JSON.parse(text)
    } catch {
      return { ok: false, error: '响应非 JSON', provider: config.provider }
    }
    const content = data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text || ''
    const parsed = extractJsonObject(content)
    const valence = Number(parsed?.valence)
    const arousal = Number(parsed?.arousal)
    if (!Number.isFinite(valence) || !Number.isFinite(arousal)) {
      return { ok: false, error: '模型未返回有效坐标', provider: config.provider, raw: String(content).slice(0, 200) }
    }
    return {
      ok: true,
      provider: config.provider,
      model: config.model,
      valence: Math.round(clamp(valence, -1, 1) * 1000) / 1000,
      arousal: Math.round(clamp(arousal, -1, 1) * 1000) / 1000,
      label: String(parsed?.label || '').trim().slice(0, 32),
    }
  } catch (e) {
    const msg = e?.name === 'AbortError' ? '在线 AI 请求超时' : (e?.message || String(e))
    return { ok: false, error: msg, provider: config.provider }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 将 LLM 结果与已有坐标融合（文本语义权重大）
 */
export function blendMoodWithLlm(mood, llm, { mix = 0.72 } = {}) {
  if (!mood || !llm?.ok) return mood
  const m = clamp(Number(mix) || 0.72, 0.4, 0.9)
  return {
    ...mood,
    valence: Math.round(clamp((1 - m) * (Number(mood.valence) || 0) + m * llm.valence, -1, 1) * 1000) / 1000,
    arousal: Math.round(clamp((1 - m) * (Number(mood.arousal) || 0) + m * llm.arousal, -1, 1) * 1000) / 1000,
    llm: {
      provider: llm.provider,
      model: llm.model,
      valence: llm.valence,
      arousal: llm.arousal,
      label: llm.label || '',
    },
  }
}
