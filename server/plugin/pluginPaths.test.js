import test from 'node:test'
import assert from 'node:assert/strict'
import { assertPluginId, getPluginInstallDir } from './pluginPaths.js'

test('assertPluginId accepts reverse-dns style ids', () => {
  assert.equal(assertPluginId('lemon.podcast'), 'lemon.podcast')
  assert.equal(assertPluginId('community.online-sources'), 'community.online-sources')
  assert.equal(assertPluginId('com.example.hello'), 'com.example.hello')
})

test('assertPluginId rejects path traversal and separators', () => {
  assert.throws(() => assertPluginId('../evil'), { code: 'INVALID_PLUGIN_ID' })
  assert.throws(() => assertPluginId('a/b'), { code: 'INVALID_PLUGIN_ID' })
  assert.throws(() => assertPluginId('a\\b'), { code: 'INVALID_PLUGIN_ID' })
  assert.throws(() => assertPluginId(''), { code: 'INVALID_PLUGIN_ID' })
  assert.throws(() => assertPluginId('..'), { code: 'INVALID_PLUGIN_ID' })
})

test('getPluginInstallDir stays under installed root', () => {
  const dir = getPluginInstallDir('lemon.radio')
  assert.match(dir.replace(/\\/g, '/'), /plugins\/installed\/lemon\.radio$/)
})
