/**
 * 飞牛选目录 / mounts 有时返回对象而不是字符串。
 * 统一抽成可用路径，避免界面出现 [object Object]。
 */
export function normalizeFsPath(value, depth = 0) {
  if (depth > 5 || value == null) return ''
  if (typeof value === 'string') {
    const s = value.trim()
    if (!s || s === '[object Object]') return ''
    if (
      (s.startsWith('{') && s.endsWith('}'))
      || (s.startsWith('[') && s.endsWith(']'))
    ) {
      try {
        return normalizeFsPath(JSON.parse(s), depth + 1)
      } catch {
        return s
      }
    }
    return s
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const got = normalizeFsPath(item, depth + 1)
      if (got) return got
    }
    return ''
  }
  if (typeof value === 'object') {
    for (const key of ['path', 'filePath', 'dirPath', 'realpath', 'realPath', 'uri', 'value']) {
      if (value[key] != null) {
        const got = normalizeFsPath(value[key], depth + 1)
        if (got) return got
      }
    }
    if (value.host != null) {
      const got = normalizeFsPath(value.host, depth + 1)
      if (got) return got
    }
    if (value.container != null) {
      const got = normalizeFsPath(value.container, depth + 1)
      if (got) return got
    }
  }
  return ''
}

export function formatMountHost(entry) {
  if (!entry) return ''
  return normalizeFsPath(entry.host) || normalizeFsPath(entry) || ''
}
