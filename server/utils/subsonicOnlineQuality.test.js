import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeSubsonicOnlineQuality,
  pickOnlineQualityForChild,
  resolveSubsonicOnlineQualityLadder,
} from './subsonicOnlineQuality.js'

test('normalizeSubsonicOnlineQuality accepts standard quality tokens', () => {
  assert.equal(normalizeSubsonicOnlineQuality('flac24bit'), 'flac24bit')
  assert.equal(normalizeSubsonicOnlineQuality('FLAC'), 'flac')
  assert.equal(normalizeSubsonicOnlineQuality('320'), '320k')
  assert.equal(normalizeSubsonicOnlineQuality('128'), '128k')
  assert.equal(normalizeSubsonicOnlineQuality('unknown'), '')
})

test('default stream stays backward compatible with user player.playQuality', () => {
  const types = [{ type: '128k' }, { type: '320k' }, { type: 'flac' }]
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ params: {}, userPlayQuality: '128k', availableTypes: types }),
    ['128k'],
  )
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ params: {}, userPlayQuality: 'flac', availableTypes: types }),
    ['flac', '320k', '128k'],
  )
})

test('download and format=raw request highest available quality with fallback ladder', () => {
  const types = [{ type: '128k' }, { type: '320k' }, { type: 'flac' }, { type: 'flac24bit' }]
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ isDownload: true, userPlayQuality: '128k', availableTypes: types }),
    ['flac24bit', 'flac', '320k', '128k'],
  )
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({
      params: { format: 'raw' },
      userPlayQuality: '128k',
      availableTypes: [{ type: '128k' }, { type: '320k' }, { type: 'flac' }],
    }),
    ['flac', '320k', '128k'],
  )
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ isDownload: true, userPlayQuality: '128k', availableTypes: [] }),
    ['flac24bit', 'flac', '320k', '128k'],
  )
})

test('maxBitRate and format=mp3 cap online quality appropriately', () => {
  const types = [{ type: '128k' }, { type: '320k' }, { type: 'flac' }]
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ params: { maxBitRate: '320', format: 'mp3' }, availableTypes: types }),
    ['320k', '128k'],
  )
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ params: { maxBitRate: '128', format: 'mp3' }, availableTypes: types }),
    ['128k'],
  )
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ params: { maxBitRate: '1000' }, availableTypes: types }),
    ['flac', '320k', '128k'],
  )
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ params: { format: 'mp3' }, availableTypes: types }),
    ['320k', '128k'],
  )
})

test('pickOnlineQualityForChild aligns with preferred quality and falls back cleanly', () => {
  const types = [
    { type: '128k', size: '3.2MB' },
    { type: '320k', size: '8.1MB' },
    { type: 'flac', size: '28MB' },
  ]
  assert.equal(pickOnlineQualityForChild(types, { preferredQuality: 'flac' }).quality, 'flac')
  assert.equal(pickOnlineQualityForChild(types, { preferredQuality: 'flac24bit' }).quality, 'flac')
  assert.equal(pickOnlineQualityForChild(types, { preferredQuality: '128k' }).quality, '128k')
  assert.equal(
    pickOnlineQualityForChild([{ type: '320k' }], { preferredQuality: '128k' }).quality,
    '320k',
  )
})

test('original play quality prefers highest available types', () => {
  const types = [{ type: '128k' }, { type: '320k' }, { type: 'flac' }, { type: 'flac24bit' }]
  assert.deepEqual(
    resolveSubsonicOnlineQualityLadder({ params: {}, userPlayQuality: 'original', availableTypes: types }),
    ['flac24bit', 'flac', '320k', '128k'],
  )
  assert.equal(pickOnlineQualityForChild(types, { preferredQuality: 'original' }).quality, 'flac24bit')
  assert.equal(pickOnlineQualityForChild(types, { preferredQuality: '原音质' }).quality, 'flac24bit')
})
