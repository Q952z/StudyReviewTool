// ============================================================================
// 本机局域网 IPv4 探测（v76.22 抽成零依赖纯函数模块）
// ----------------------------------------------------------------------------
// 抽出来的原因：server.js 会 import db.js → better-sqlite3（Electron ABI 原生模块），
// 核验脚本在独立 Node 进程里 import server.js 会 ABI 不匹配直接崩。把探测逻辑放到
// 这个只依赖 node:os 的模块里，核验脚本就能 import「生产代码里同一个函数」做断言，
// 而不是在测试里手抄一份逻辑（手抄必然漂移，见 MEMORY §三「绝不按注释取值」）。
// ============================================================================
import os from 'node:os'

/**
 * 本机对外服务用的局域网 IPv4 探测（v76.22 重写）。
 *
 * 优先级：① 手机热点网段（iPhone 个人热点）最高 ② Windows 移动热点次之
 *         ③ 物理 Wi-Fi / 以太网网卡 ④ 私网段；并彻底剔除回环 / 链路本地 / 虚拟网卡。
 *
 * ⚠️ 两个历史坑都导致过「手机连不上」，别再犯：
 *   · v76.8：把 Windows「移动热点 / ICS」的 192.168.137.x 当虚拟网段拉黑 →
 *     手机连电脑热点拿到的正是这个地址，二维码给不出可连 IP。
 *   · v76.22（本次）：同一个错误发生在 **iPhone 个人热点** 上 ——
 *     旧的 `172\.2\d\.` 把 **172.20.10.x** 一起拉黑了，而 iPhone 个人热点固定用
 *     172.20.10.0/28，于是手机切到热点后二维码仍是旧网段、扫码必然打不开。
 *     → 现在改为「显式黑洞名单 + 热点优先打分」，不再用大范围私网段一刀切。
 *
 * ⚠️ 关于需求里的「与网关同段」：Node 的 `os.networkInterfaces()` **不提供网关与路由表**，
 *    而本项目禁止 spawn `cmd.exe` / `powershell.exe`（宿主硬限制，见 MEMORY §二）
 *    → 拿不到默认网关。这里用「热点网段 > 物理网卡名 > 私网段」打分来逼近该语义。
 */

/** 虚拟网卡名（命中即整张网卡跳过）。⚠️ 含中文：中文 Windows 下蓝牙 PAN 网卡名是「蓝牙网络连接」，
 *  只写英文 Bluetooth 会漏掉它（v76.22 补），故中英文都列。 */
const VIRTUAL_IFACE_RE = /vEthernet|VirtualBox|VMware|Hyper-?V|Loopback|Bluetooth|蓝牙|WSL|Docker|Tailscale|ZeroTier|Virtual|TAP|TUN|VPN/i

/**
 * 虚拟网卡 MAC OUI 前缀 —— 比「按名字猜」可靠得多，网卡被改过名字也照样识别：
 * VMware(00:05:69 / 00:0C:29 / 00:1C:14 / 00:50:56) · VirtualBox(08:00:27 / 0A:00:27)
 * · Hyper-V(00:15:5D) · Xen(00:16:3E) · Parallels(00:1C:42) · 常见虚拟占位(52:54:00)
 */
const VIRTUAL_MAC_RE = /^(00[:\-]05[:\-]69|00[:\-]0c[:\-]29|00[:\-]1c[:\-]14|00[:\-]50[:\-]56|08[:\-]00[:\-]27|0a[:\-]00[:\-]27|00[:\-]15[:\-]5d|00[:\-]16[:\-]3e|00[:\-]1c[:\-]42|52[:\-]54[:\-]00)/i

/**
 * 地址黑洞名单 —— **只放确定无用的**，绝不再把整个 172.16/12 一刀切（那就是本次的 bug）：
 * 127.*（回环）、169.254.*（链路本地，不可路由）、192.168.56.*（VirtualBox host-only 默认段）、
 * 10.211.*（常见虚拟/容器段）。
 */
const BLACKHOLE_NET_RE = /^(127\.|169\.254\.|192\.168\.56\.|10\.211\.)/

/** 手机热点网段：iPhone 个人热点 = 172.20.10.0/28；Windows 移动热点 / ICS = 192.168.137.x */
const IPHONE_HOTSPOT_RE = /^172\.20\.10\./
const WIN_HOTSPOT_RE = /^192\.168\.137\./

/** 物理网卡名线索（只加分，不命中也不淘汰） */
const PHYSICAL_IFACE_RE = /wi-?fi|wlan|无线|以太网|ethernet|^eth|^en\d|^ens|^enp/i

const PRIVATE_NET_RE = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/

/**
 * **纯函数**：从 `os.networkInterfaces()` 的结果里挑出对外可用的 IPv4（按优先级降序）。
 * 抽成纯函数是为了让核验脚本能用「模拟多网卡环境」直接断言这个算法本身
 * （见 `scripts/verify/verify-network-hotspot-v7622.cjs` 断言 1）—— 而不是断言测试里手抄的一份逻辑。
 * @param {object} ifaces os.networkInterfaces() 的返回值（或同构对象）
 * @returns {string[]} 排序后的 IPv4 列表（至少含 ['127.0.0.1']）
 */
export function pickLanIPv4s(ifaces) {
  const scored = []
  for (const name of Object.keys(ifaces || {})) {
    if (VIRTUAL_IFACE_RE.test(name)) continue
    for (const ni of ifaces[name] || []) {
      if (!ni || ni.family !== 'IPv4' || ni.internal) continue
      const ip = String(ni.address || '')
      if (BLACKHOLE_NET_RE.test(ip)) continue
      if (ni.mac && VIRTUAL_MAC_RE.test(String(ni.mac))) continue
      let score = 0
      if (IPHONE_HOTSPOT_RE.test(ip)) score += 1000 // ★ iPhone 个人热点：跨端最需要它
      if (WIN_HOTSPOT_RE.test(ip)) score += 900 // Windows 移动热点 / ICS
      if (PHYSICAL_IFACE_RE.test(name)) score += 100 // 物理 Wi-Fi / 以太网
      if (PRIVATE_NET_RE.test(ip)) score += 10 // 私网段（可路由，能到达手机）
      scored.push({ ip, name, score })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  const list = scored.map((x) => x.ip)
  return list.length ? list : ['127.0.0.1']
}

/** 实时嗅探（**每次都重新抓**，绝不缓存 —— 切网后必须立刻反映真实地址） */
export function lanIPv4s() {
  try {
    return pickLanIPv4s(os.networkInterfaces())
  } catch {
    return ['127.0.0.1']
  }
}
