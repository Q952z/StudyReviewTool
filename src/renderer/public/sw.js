// ============================================================================
// v76.14 手机端离线 Service Worker（极简离线保障）
// v76.24 全量改为 network-first —— 修「电脑端换了新包，手机刷新仍是旧页面」
// ----------------------------------------------------------------------------
// 旧策略的致命处：静态资源走 stale-while-revalidate，命中缓存就**立刻回旧副本**，
// 新包要等第二次进入才可能生效；叠加 Safari 的 HTTP 缓存（旧服务端发了 max-age=3600），
// 用户不管怎么刷新都是旧界面。caching semantics：
//   · 全部同源 GET：network-first —— 在线永远拿最新字节，只把副本写进 cache 供离线回退；
//   · 网络失败（电脑关机 / 脱离 Wi-Fi）才回退缓存，保证离线可用；
//   · API 请求（/api/*）绝不缓存（数据必须真实）。
// CACHE 版本号升级即可丢弃全部旧缓存。
// ============================================================================
const CACHE = 'srt-offline-v7624'
const CORE = ['/', '/index.html']

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== location.origin) return
  if (url.pathname.startsWith('/api/')) return // 数据请求绝不缓存

  const putSafe = (key, res) => {
    if (!res || !res.ok) return Promise.resolve()
    // 只在有 body 可克隆时才落缓存（opaque / error 响应 clone 会抛）
    return caches
      .open(CACHE)
      .then((c) => c.put(key, res.clone()))
      .catch(() => {})
  }

  // v76.24：文档导航与静态资源统一 network-first —— 在线必拿最新，离线才吃缓存。
  e.respondWith(
    fetch(req)
      .then((res) => {
        const key = req.mode === 'navigate' ? '/index.html' : req
        return putSafe(key, res).then(() => res)
      })
      .catch(async () => {
        const fallback =
          req.mode === 'navigate'
            ? await caches.match('/index.html')
            : await caches.match(req).then((hit) => hit || caches.match('/index.html'))
        return fallback || Response.error()
      })
  )
})

// 页面要求立刻接管时（注册方发了 { type: 'SKIP_WAITING' }）
self.addEventListener('message', (e) => {
  if (e && e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting()
})
