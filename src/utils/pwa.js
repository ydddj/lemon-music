/**
 * PWA：注册 Service Worker；检测是否已从主屏幕 / 独立窗口启动。
 */
function matchDisplayMode(query) {
  try {
    return window.matchMedia(query).matches
  } catch {
    return false
  }
}

/** 是否已从主屏幕 / 独立窗口启动 */
export function isPwaStandalone() {
  if (typeof window === 'undefined') return false
  if (matchDisplayMode('(display-mode: standalone)')) return true
  if (matchDisplayMode('(display-mode: fullscreen)')) return true
  if (matchDisplayMode('(display-mode: minimal-ui)')) return true
  // iOS Safari
  if (window.navigator.standalone === true) return true
  // 部分 WebView / 鸿蒙容器会带自定义参数
  try {
    const q = new URLSearchParams(window.location.search)
    if (q.get('source') === 'pwa' || q.get('utm_source') === 'homescreen') return true
  } catch {}
  return false
}

/** 仅生产环境注册，避免开发态缓存干扰 */
export function registerServiceWorker() {
  if (!import.meta.env.PROD) return
  if (!('serviceWorker' in navigator)) return

  const start = () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((reg) => {
        // 鸿蒙 / 部分 WebKit：进入页面时主动检查更新
        try { reg.update() } catch {}
      })
      .catch(() => {})
  }

  if (document.readyState === 'complete') start()
  else window.addEventListener('load', start, { once: true })
}
