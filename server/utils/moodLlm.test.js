import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MOOD_LLM_PROVIDERS,
  normalizeMoodLlmProvider,
  getMoodLlmKeySettingName,
  blendMoodWithLlm,
} from './moodLlm.js'

test('normalizeMoodLlmProvider: 仅接受三家，默认 deepseek', () => {
  assert.equal(normalizeMoodLlmProvider('DeepSeek'), 'deepseek')
  assert.equal(normalizeMoodLlmProvider('OPENAI'), 'openai')
  assert.equal(normalizeMoodLlmProvider('qwen'), 'qwen')
  assert.equal(normalizeMoodLlmProvider('claude'), 'deepseek')
  assert.equal(normalizeMoodLlmProvider(''), 'deepseek')
})

test('三家默认 endpoint / model 齐全', () => {
  for (const id of ['deepseek', 'openai', 'qwen']) {
    const p = MOOD_LLM_PROVIDERS[id]
    assert.ok(p, id)
    assert.ok(p.baseUrl.startsWith('https://'), `${id} baseUrl`)
    assert.ok(p.model, `${id} model`)
    assert.equal(getMoodLlmKeySettingName(id), `mood.llm.key.${id}`)
  }
  assert.equal(MOOD_LLM_PROVIDERS.deepseek.model, 'deepseek-chat')
  assert.equal(MOOD_LLM_PROVIDERS.openai.model, 'gpt-4o-mini')
  assert.equal(MOOD_LLM_PROVIDERS.qwen.model, 'qwen-plus')
  assert.match(MOOD_LLM_PROVIDERS.qwen.baseUrl, /compatible-mode/)
})

test('blendMoodWithLlm: 语义权重大，能把开心初判拉向伤感', () => {
  const out = blendMoodWithLlm(
    { valence: 0.6, arousal: 0.1, bpm: 90 },
    { ok: true, provider: 'deepseek', model: 'deepseek-chat', valence: -0.7, arousal: -0.2, label: '伤感' },
    { mix: 0.72 },
  )
  assert.ok(out.valence < 0, `valence=${out.valence}`)
  assert.equal(out.llm.provider, 'deepseek')
  assert.equal(out.llm.label, '伤感')
  assert.equal(out.bpm, 90)
})

test('blendMoodWithLlm: llm 失败时原样返回', () => {
  const base = { valence: 0.4, arousal: 0.2 }
  const out = blendMoodWithLlm(base, { ok: false, error: 'x' })
  assert.equal(out, base)
})
