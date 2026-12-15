/**
 * 插件能力注册表（pluginApiVersion = 1）
 * @see docs/plugin-spec.md
 */

import { unregisterPluginHttp } from './httpRegistry.js'
import { unregisterPluginUi } from './uiRegistry.js'
import { unsubscribePluginEvents } from './eventBus.js'
import { forgetPluginDefaultAccess } from './accessControl.js'

export const PLUGIN_API_VERSION = 1

/** @type {Map<string, { pluginId: string, impl: object }>} */
const byCapability = new Map()
/** @type {Map<string, Set<string>>} */
const capsByPlugin = new Map()

function unregisterPluginCapabilities(id) {
  const owned = capsByPlugin.get(id)
  if (!owned) return
  for (const capId of owned) {
    const row = byCapability.get(capId)
    if (row?.pluginId === id) byCapability.delete(capId)
  }
  capsByPlugin.delete(id)
}

export function registerCapabilities(pluginId, payload = {}) {
  const id = String(pluginId || '').trim()
  if (!id) throw Object.assign(new Error('缺少 pluginId'), { code: 'PLUGIN_ID_REQUIRED' })
  const apiVersion = Number(payload.apiVersion)
  if (apiVersion !== PLUGIN_API_VERSION) {
    throw Object.assign(
      new Error(`插件 API 版本不匹配：需要 ${PLUGIN_API_VERSION}，收到 ${apiVersion || '?'}`),
      { code: 'PLUGIN_API_MISMATCH' },
    )
  }
  const capabilities = payload.capabilities && typeof payload.capabilities === 'object'
    ? payload.capabilities
    : null
  if (!capabilities || !Object.keys(capabilities).length) {
    throw Object.assign(new Error('未声明任何 capability'), { code: 'PLUGIN_NO_CAPABILITIES' })
  }

  for (const [capId, impl] of Object.entries(capabilities)) {
    const existing = byCapability.get(capId)
    if (existing && existing.pluginId !== id) {
      throw Object.assign(
        new Error(`能力「${capId}」已被插件 ${existing.pluginId} 占用`),
        { code: 'CAPABILITY_CONFLICT', capabilityId: capId, owner: existing.pluginId },
      )
    }
  }

  unregisterPluginCapabilities(id)
  const owned = new Set()
  for (const [capId, impl] of Object.entries(capabilities)) {
    byCapability.set(capId, { pluginId: id, impl: impl && typeof impl === 'object' ? impl : {} })
    owned.add(capId)
  }
  capsByPlugin.set(id, owned)
  return { pluginId: id, capabilities: [...owned] }
}

export function unregisterPlugin(pluginId) {
  const id = String(pluginId || '').trim()
  if (!id) return
  unregisterPluginCapabilities(id)
  unregisterPluginHttp(id)
  unregisterPluginUi(id)
  unsubscribePluginEvents(id)
  forgetPluginDefaultAccess(id)
}

export function hasCapability(capabilityId) {
  return byCapability.has(String(capabilityId || ''))
}

export function getCapability(capabilityId) {
  return byCapability.get(String(capabilityId || ''))?.impl || null
}

export function getCapabilityOwner(capabilityId) {
  return byCapability.get(String(capabilityId || ''))?.pluginId || null
}

export function listCapabilities() {
  return [...byCapability.keys()].sort()
}

export function listCapabilityDetails() {
  return [...byCapability.entries()].map(([id, row]) => ({
    id,
    pluginId: row.pluginId,
  }))
}

export function snapshotRegistry() {
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    capabilities: listCapabilities(),
    details: listCapabilityDetails(),
  }
}
