import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyMoodPoint,
  matchMoodTag,
  pointMatchesMoodFilter,
  isMoodCategoryId,
} from './moodTaxonomy.js'

test('classifyMoodPoint covers main categories', () => {
  assert.equal(classifyMoodPoint(0.9, 0.4), 'happy')
  assert.equal(classifyMoodPoint(0.8, -0.8), 'heal')
  assert.equal(classifyMoodPoint(-0.9, -0.2), 'sad')
  assert.equal(classifyMoodPoint(0.3, 0.95), 'fire')
  assert.equal(classifyMoodPoint(-0.3, -0.9), 'night')
  // 中心弱信号不应总贴「旅行」
  assert.notEqual(classifyMoodPoint(0, 0), 'travel')
})

test('mood tags commute / memory regions', () => {
  assert.equal(matchMoodTag('commute', 0.1, 0.1), true)
  assert.equal(matchMoodTag('commute', 0.9, 0.9), false)
  assert.equal(matchMoodTag('memory', -0.2, -0.1), true)
  assert.equal(matchMoodTag('happy', 0.9, 0.4), true)
})

test('pointMatchesMoodFilter category vs tag', () => {
  assert.equal(pointMatchesMoodFilter({ category: 'happy' }, 0.9, 0.4), true)
  assert.equal(pointMatchesMoodFilter({ tag: 'commute' }, 0.1, 0.1), true)
  assert.equal(pointMatchesMoodFilter({}, 0, 0), false)
  assert.equal(isMoodCategoryId('fire'), true)
  assert.equal(isMoodCategoryId('nope'), false)
})
