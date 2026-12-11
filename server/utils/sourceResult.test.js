import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertMusicUrl,
  isPlaceholderMusicUrl,
  isEncryptedAudioUrl,
  extractMusicUrl,
} from './sourceResult.js'

test('extractMusicUrl accepts http(s) strings', () => {
  assert.equal(extractMusicUrl('https://a.example/x.mp3'), 'https://a.example/x.mp3')
})

test('isPlaceholderMusicUrl detects ikun gitcode decoy', () => {
  const decoy = 'https://cdn-img.gitcode.com/db/ee/d36b953eeef28a05c5086233ca7dbf7af1bfdf9bbbf1d9cc69789f79d619c9bd.mp3?response-content-type=audio/mpeg'
  assert.equal(isPlaceholderMusicUrl(decoy), true)
  assert.equal(isPlaceholderMusicUrl('https://music.example.com/real.mp3'), false)
})

test('assertMusicUrl rejects placeholder decoy', () => {
  const decoy = 'https://cdn-img.gitcode.com/db/ee/abc.mp3?response-content-type=audio/mpeg'
  assert.throws(() => assertMusicUrl(decoy), /占位链接|密钥/)
})

test('isEncryptedAudioUrl & assertMusicUrl reject encrypted container extensions including case/query/percent-encoding', () => {
  const blockedUrls = [
    'https://ws.stream.qqmusic.qq.com/O600001abc.mgg?guid=1&vkey=2#t=0',
    'https://ws.stream.qqmusic.qq.com/F000001abc.MFLAC?vkey=2',
    'https://cdn.example.com/audio/song.qmc0',
    'https://cdn.example.com/audio/song.qmc3?token=abc',
    'https://cdn.example.com/audio/song.qmcflac#frag',
    'https://cdn.example.com/audio/song.qmcogg',
    'https://cdn.example.com/audio/song.kgm',
    'https://cdn.example.com/audio/song.kgma',
    'https://cdn.example.com/audio/song.vpr',
    'https://cdn.example.com/audio/song.ncm',
    'https://cdn.example.com/audio/song.kwm',
    'https://cdn.example.com/audio/song.tm0',
    'https://cdn.example.com/audio/song.tm2',
    'https://cdn.example.com/audio/song.tm3',
    'https://cdn.example.com/audio/song.tm6',
    'https://cdn.example.com/audio/song%2Emgg?a=1',
    'https://cdn.example.com/audio/song%252Emflac#end',
    '/api/play/proxy?url=https%3A%2F%2Fcdn.example.com%2Ftrack.mgg%3Fv%3D1&source=tx',
  ]
  for (const u of blockedUrls) {
    assert.equal(isEncryptedAudioUrl(u), true, `expected encrypted url to be detected: ${u}`)
    assert.throws(
      () => assertMusicUrl(u),
      (err) => err instanceof Error && err.code === 'ENCRYPTED_AUDIO_URL',
      `expected ENCRYPTED_AUDIO_URL error for: ${u}`,
    )
  }

  const allowedUrls = [
    'https://cdn.example.com/audio/song.mp3?vkey=123',
    'https://cdn.example.com/audio/song.flac#t=10',
    'https://cdn.example.com/audio/song.m4a',
    'https://cdn.example.com/audio/song.mp3?orig=.mgg',
    'https://cdn.example.com/audio/song.mgg.mp3',
  ]
  for (const u of allowedUrls) {
    assert.equal(isEncryptedAudioUrl(u), false, `expected normal url to be allowed: ${u}`)
    assert.equal(assertMusicUrl(u), u)
  }
})
