import test from 'node:test'
import assert from 'node:assert/strict'
import { blendMoodWithTextPrior, computeMoodTextPrior } from './moodTextPrior.js'

test('computeMoodTextPrior: 伤感歌名拉低 valence', () => {
  const p = computeMoodTextPrior({ title: '眼泪成诗', artist: '某歌手' })
  assert.ok(p.confidence > 0.2)
  assert.ok(p.valence < -0.2)
})

test('computeMoodTextPrior: 欢快/舞曲拉高 arousal', () => {
  const p = computeMoodTextPrior({ title: '派对之夜', genre: 'Dance' })
  assert.ok(p.confidence > 0.2)
  assert.ok(p.arousal > 0.1)
  assert.ok(p.valence > 0)
})

test('computeMoodTextPrior: 无关键词时置信度为 0', () => {
  const p = computeMoodTextPrior({ title: 'Track 01', artist: 'Unknown' })
  assert.equal(p.confidence, 0)
  assert.equal(p.valence, 0)
})

test('blendMoodWithTextPrior: 伤感先验能纠正偏开心的音频分', () => {
  const prior = computeMoodTextPrior({ title: '分手快乐也还是难过' })
  const out = blendMoodWithTextPrior(0.55, 0.1, prior, { maxMix: 0.45 })
  assert.ok(out.valence < 0.55)
})

test('爱与痛的边缘: 歌名必须判为偏悲伤，不能停在开心区', () => {
  const prior = computeMoodTextPrior({ title: '爱与痛的边缘', artist: '谭咏麟' })
  assert.ok(prior.confidence > 0.3, `confidence=${prior.confidence}`)
  assert.ok(prior.valence < -0.35, `prior.valence=${prior.valence}`)
  const out = blendMoodWithTextPrior(0.55, 0.05, prior, { maxMix: 0.45 })
  assert.ok(out.valence < -0.15, `blended valence=${out.valence} should be on sad side`)
})

test('再唱梅花谣: 怀旧古风不得判为开心', () => {
  const prior = computeMoodTextPrior({ title: '再唱梅花谣', artist: '江三丰' })
  assert.ok(prior.confidence > 0.25, `confidence=${prior.confidence}`)
  assert.ok(prior.valence < -0.2, `prior.valence=${prior.valence}`)
  const out = blendMoodWithTextPrior(0.55, -0.2, prior, { maxMix: 0.45 })
  assert.ok(out.valence < -0.1, `blended valence=${out.valence}`)
})
