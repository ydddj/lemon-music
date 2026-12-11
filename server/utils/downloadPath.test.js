import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  sanitizePathSegment,
  resolveDownloadGroupMode,
  resolveDownloadGroupDir,
  joinDownloadGroupSegments,
} from './downloadPath.js'

test('resolveDownloadGroupMode 支持首字母模式与旧设置回落', () => {
  assert.equal(resolveDownloadGroupMode({ 'download.savePathGroupBy': 'initial-artist' }), 'initial-artist')
  assert.equal(resolveDownloadGroupMode({ 'download.savePathGroupBy': 'initial-artist-album' }), 'initial-artist-album')
  assert.equal(resolveDownloadGroupMode({ 'download.savePathGroupBy': 'artist' }), 'artist')
  assert.equal(resolveDownloadGroupMode({ 'download.savePathGroupBy': 'album' }), 'album')
  assert.equal(resolveDownloadGroupMode({ 'download.savePathGroupBy': 'artist-album' }), 'artist-album')
  assert.equal(resolveDownloadGroupMode({ 'download.isSavePathGroupByListName': 'true' }), 'album')
  assert.equal(resolveDownloadGroupMode({ 'download.savePathGroupBy': 'unknown' }), 'none')
  assert.equal(resolveDownloadGroupMode({}), 'none')
})

test('resolveDownloadGroupDir：initial-artist 按拼音首字母/歌手分层，无歌手回落 base', () => {
  const settings = { 'download.savePathGroupBy': 'initial-artist' }
  const base = path.resolve('/downloads')

  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '周杰伦', album: '七里香' }),
    path.join(base, 'Z', '周杰伦'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '单依纯' }),
    path.join(base, 'S', '单依纯'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '5566' }),
    path.join(base, '#', '5566'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '周杰伦 / 费玉清' }),
    path.join(base, 'Q', '群星 (Various Artists)'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '未知歌手', album: '七里香' }),
    base,
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '' }),
    base,
  )
})

test('resolveDownloadGroupDir：initial-artist-album 覆盖有/无歌手与有/无专辑组合', () => {
  const settings = { 'download.savePathGroupBy': 'initial-artist-album' }
  const base = path.resolve('/downloads')

  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '周杰伦', album: '七里香' }),
    path.join(base, 'Z', '周杰伦', '七里香'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '周杰伦', album: '未知专辑' }),
    path.join(base, 'Z', '周杰伦'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '周杰伦', album: '' }),
    path.join(base, 'Z', '周杰伦'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '', album: '纯音乐合集' }),
    path.join(base, '纯音乐合集'),
  )
  assert.equal(
    resolveDownloadGroupDir(base, settings, { singer: '', album: '' }),
    base,
  )
})

test('joinDownloadGroupSegments 防套娃正确且不误剥普通父目录', () => {
  const settingsArtist = { 'download.savePathGroupBy': 'initial-artist' }
  const settingsAlbum = { 'download.savePathGroupBy': 'initial-artist-album' }

  // 1. 目录末尾已含 /Z/周杰伦 时不再重复嵌套
  const alreadyArtist = path.resolve('/downloads/Z/周杰伦')
  assert.equal(
    resolveDownloadGroupDir(alreadyArtist, settingsArtist, { singer: '周杰伦' }),
    alreadyArtist,
  )
  assert.equal(
    resolveDownloadGroupDir(alreadyArtist, settingsAlbum, { singer: '周杰伦', album: '七里香' }),
    path.join(alreadyArtist, '七里香'),
  )

  // 2. 目录末尾已含 /Z/周杰伦/七里香 时不再重复嵌套
  const alreadyAlbum = path.resolve('/downloads/Z/周杰伦/七里香')
  assert.equal(
    resolveDownloadGroupDir(alreadyAlbum, settingsAlbum, { singer: '周杰伦', album: '七里香' }),
    alreadyAlbum,
  )

  // 3. 连续套娃 /Z/周杰伦/Z/周杰伦 折叠为单层
  const doubleNested = path.resolve('/downloads/Z/周杰伦/Z/周杰伦')
  assert.equal(
    resolveDownloadGroupDir(doubleNested, settingsArtist, { singer: '周杰伦' }),
    path.resolve('/downloads/Z/周杰伦'),
  )

  // 4. 普通父目录名恰好为单字母（如 /vol1/M、/downloads/z、/downloads/Z）不得被误剥
  assert.equal(
    resolveDownloadGroupDir(path.resolve('/vol1/M'), settingsArtist, { singer: '毛不易' }),
    path.resolve('/vol1/M/M/毛不易'),
  )
  assert.equal(
    resolveDownloadGroupDir(path.resolve('/downloads/z'), settingsArtist, { singer: '周杰伦' }),
    path.resolve('/downloads/z/Z/周杰伦'),
  )
  assert.equal(
    resolveDownloadGroupDir(path.resolve('/downloads/Z'), settingsAlbum, { singer: '周杰伦', album: '叶惠美' }),
    path.resolve('/downloads/Z/Z/周杰伦/叶惠美'),
  )

  // 5. 原有单段/非首字母防套娃保持兼容
  assert.equal(
    joinDownloadGroupSegments(path.resolve('/downloads/七里香/七里香'), ['七里香']),
    path.resolve('/downloads/七里香'),
  )
  assert.equal(
    joinDownloadGroupSegments(path.resolve('/downloads/周杰伦'), ['周杰伦', '七里香']),
    path.resolve('/downloads/周杰伦/七里香'),
  )
})

test('sanitizePathSegment 与 joinDownloadGroupSegments 防御 . / .. 路径穿越', () => {
  assert.equal(sanitizePathSegment('.'), '')
  assert.equal(sanitizePathSegment('..'), '')
  assert.equal(sanitizePathSegment('  ..  '), '')
  assert.equal(sanitizePathSegment('周杰伦'), '周杰伦')

  const base = path.resolve('/downloads/music')
  assert.equal(joinDownloadGroupSegments(base, ['..']), base)
  assert.equal(joinDownloadGroupSegments(base, ['.']), base)
  assert.equal(joinDownloadGroupSegments(base, ['..', 'etc']), path.join(base, 'etc'))

  assert.equal(
    resolveDownloadGroupDir(base, { 'download.savePathGroupBy': 'initial-artist-album' }, {
      singer: '..',
      album: '.',
      listName: '..',
    }),
    base,
  )
  assert.equal(
    resolveDownloadGroupDir(base, { 'download.savePathGroupBy': 'initial-artist-album' }, {
      singer: '周杰伦',
      album: '..',
    }),
    path.join(base, 'Z', '周杰伦'),
  )
})
