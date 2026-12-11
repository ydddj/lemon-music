import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initDB } from '../db.js'
import { createUser } from './auth.js'
import {
  applyAvatarPreset,
  deleteUserAvatar,
  readPlatformLogo,
  resolveAvatarImageForUser,
  saveUserAvatar,
} from './userAvatar.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-avatar-'))
const configDir = path.join(tmpRoot, 'config')
let user = null

test.before(() => {
  process.env.CONFIG_PATH = configDir
  initDB(configDir)
  user = createUser({
    username: 'avatar_tester',
    password: 'testpass1',
    displayName: '头像测试',
    role: 'user',
  })
})

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

test('getAvatar fallback: no avatar returns default headphones preset', () => {
  deleteUserAvatar(user.id)
  const data = resolveAvatarImageForUser('avatar_tester', { fallbackLogo: true })
  assert.ok(data?.buffer?.length)
  assert.equal(data.mime, 'image/png')
  // 默认应为耳机预设，而不是整站 logo（logo 多为橙底方块）
  const logo = readPlatformLogo()
  if (logo?.buffer?.length) {
    assert.notEqual(Buffer.compare(data.buffer, logo.buffer), 0)
  }
})

test('getAvatar: uploaded avatar preferred over logo', () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  saveUserAvatar(user.id, png)
  const data = resolveAvatarImageForUser('avatar_tester', { fallbackLogo: true })
  assert.ok(data?.buffer?.length)
  assert.equal(data.mime, 'image/png')
  assert.equal(Buffer.compare(data.buffer, png), 0)
  deleteUserAvatar(user.id)
})

test('getAvatar: unknown user returns null', () => {
  assert.equal(resolveAvatarImageForUser('no_such_user_xyz'), null)
})

test('getAvatar: preset avatar resolves', () => {
  try {
    applyAvatarPreset(user.id, 'lemon')
  } catch (e) {
    // 测试环境可能没有 public/presets；跳过
    if (/预设/.test(e.message)) return
    throw e
  }
  const data = resolveAvatarImageForUser('avatar_tester', { fallbackLogo: true })
  assert.ok(data?.buffer?.length)
  deleteUserAvatar(user.id)
})
