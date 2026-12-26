// ============================================================================
// ocr.js —— Windows 原生实况文本（Live Text）OCR（v76.47 / v1.0 双语工程级提精）
// ----------------------------------------------------------------------------
// 目标：点击查看大图时，用 Windows 10/11 **系统自带**的本地 OCR 引擎
//       （Windows.Media.Ocr，WinRT）离线提取图片中的文字与词段级精准包围盒，
//       给渲染层铺一层「透明可划选」的实况文本层 —— 零三方依赖、零云端 API。
//
// v1.0 工程级提精：
//   ① 同进程 WinRT 双语加载（en-US + zh-Hans-CN），零额外进程开销；
//   ② 图像内存预处理（System.Drawing.Bitmap，绝不改原文件）：
//      - 大图上限放宽至 4800px（避免竖长 YAML / 终端截图降采样发糊）；
//      - 小中图（max < 2200 或 min < 1200）以 HighQualityBicubic 2x 超分放大；
//      - 暗色底图（采样背景均值亮度 < 95）自动 ColorMatrix 反色并轻度拉伸对比度；
//   ③ 词段级水平拆分（gap > 1.35 * medianWordHeight）+ 双语 IoU 对齐融合：
//      - 纯 ASCII / 代码 / YAML / 路径 / IP / URL 段优先采用 en-US（根治大小写与符号错乱）；
//      - 中文主导段采用 zh-Hans-CN，并回填同位置高置信 en-US 英文词精准大小写。
// ============================================================================

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const OCR_MAX_DIM = 4800

/** 内嵌 PowerShell 脚本（v2：同进程 en-US + zh-Hans-CN 双语 + 2x 超分 + 暗色反色预处理） */
const OCR_PS = String.raw`param([string]$ImagePath)
$ErrorActionPreference = 'Stop'
$srcBmp = $null
$workBmp = $null
$invBmp = $null
$stream = $null
$bitmap = $null
$tmpPng = $null
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  Add-Type -AssemblyName System.Drawing
  $null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Storage.StorageFile,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Storage.Streams.IRandomAccessStream,Windows.Foundation,ContentType=WindowsRuntime]
  $global:asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') })[0]
  function Await($op, $t) { $m = $global:asTask.MakeGenericMethod($t); $task = $m.Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }

  $avail = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages)
  $enLang = $avail | Where-Object { $_.LanguageTag -eq 'en-US' } | Select-Object -First 1
  if (-not $enLang) { $enLang = $avail | Where-Object { $_.LanguageTag -like 'en-*' } | Select-Object -First 1 }
  $zhLang = $avail | Where-Object { $_.LanguageTag -eq 'zh-Hans-CN' } | Select-Object -First 1
  if (-not $zhLang) { $zhLang = $avail | Where-Object { $_.LanguageTag -like 'zh-*' } | Select-Object -First 1 }

  $enEngine = $null
  $zhEngine = $null
  if ($enLang) { try { $enEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($enLang) } catch {} }
  if ($zhLang) { try { $zhEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($zhLang) } catch {} }
  if (-not $enEngine -and -not $zhEngine) {
    $fallbackEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if (-not $fallbackEngine -and $avail.Count -gt 0) {
      $fallbackEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($avail[0])
    }
    if (-not $fallbackEngine) { Write-Output ('{"supported":false,"reason":"no-ocr-engine"}'); exit 0 }
    $zhEngine = $fallbackEngine
  }

  # 1. 内存级预处理（绝不修改原图）：4800px 上限 + 小中图 2x HighQualityBicubic 放大 + 暗底反色提对比
  $srcBmp = New-Object System.Drawing.Bitmap($ImagePath)
  $origW = [int]$srcBmp.Width
  $origH = [int]$srcBmp.Height
  if ($origW -le 0 -or $origH -le 0) { Write-Output ('{"supported":false,"reason":"empty-image"}'); exit 0 }

  $maxDim = [math]::Max($origW, $origH)
  $minDim = [math]::Min($origW, $origH)
  $scale = 1.0
  if ($maxDim -gt 4800) {
    $scale = 4800.0 / [double]$maxDim
  } elseif ($maxDim -lt 2200 -or $minDim -lt 1200) {
    $scale = [math]::Min(2.0, 4800.0 / [double]$maxDim)
  }
  $prepW = [math]::Max(1, [int][math]::Round($origW * $scale))
  $prepH = [math]::Max(1, [int][math]::Round($origH * $scale))
  $scaleX = [double]$prepW / [double]$origW
  $scaleY = [double]$prepH / [double]$origH

  # 快速稀疏网格 + 边缘采样估算背景亮度
  $lumSum = 0.0
  $lumCount = 0
  $gridN = 10
  for ($gx = 0; $gx -lt $gridN; $gx++) {
    $px = [math]::Min($origW - 1, [int][math]::Floor(($gx + 0.5) * $origW / $gridN))
    for ($gy = 0; $gy -lt $gridN; $gy++) {
      $py = [math]::Min($origH - 1, [int][math]::Floor(($gy + 0.5) * $origH / $gridN))
      $c = $srcBmp.GetPixel($px, $py)
      $a = $c.A / 255.0
      $r = $c.R * $a + 255.0 * (1.0 - $a)
      $gVal = $c.G * $a + 255.0 * (1.0 - $a)
      $b = $c.B * $a + 255.0 * (1.0 - $a)
      $lumSum += (0.299 * $r + 0.587 * $gVal + 0.114 * $b)
      $lumCount++
    }
  }
  $edgeSteps = 12
  $lastX = $origW - 1
  $lastY = $origH - 1
  for ($ei = 0; $ei -lt $edgeSteps; $ei++) {
    $ex = [math]::Min($lastX, [int][math]::Floor($ei * $lastX / [math]::Max(1, $edgeSteps - 1)))
    $ey = [math]::Min($lastY, [int][math]::Floor($ei * $lastY / [math]::Max(1, $edgeSteps - 1)))
    $edgePts = @(
      @( $ex, 0 ),
      @( $ex, $lastY ),
      @( 0, $ey ),
      @( $lastX, $ey )
    )
    foreach ($pt in $edgePts) {
      $c = $srcBmp.GetPixel([int]$pt[0], [int]$pt[1])
      $a = $c.A / 255.0
      $r = $c.R * $a + 255.0 * (1.0 - $a)
      $gVal = $c.G * $a + 255.0 * (1.0 - $a)
      $b = $c.B * $a + 255.0 * (1.0 - $a)
      $lumSum += (0.299 * $r + 0.587 * $gVal + 0.114 * $b)
      $lumCount++
    }
  }
  $avgLum = if ($lumCount -gt 0) { $lumSum / $lumCount } else { 255.0 }
  $isDark = ($avgLum -lt 95.0)

  $workBmp = New-Object System.Drawing.Bitmap($prepW, $prepH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($workBmp)
  try {
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    if ($isDark) {
      $g.Clear([System.Drawing.Color]::FromArgb(255, 24, 24, 27))
    } else {
      $g.Clear([System.Drawing.Color]::White)
    }
    $g.DrawImage($srcBmp, (New-Object System.Drawing.Rectangle(0, 0, $prepW, $prepH)))
  } finally {
    $g.Dispose()
  }

  $feedBmp = $workBmp
  if ($isDark) {
    # 暗色代码/终端截图自动反色 + 轻度对比度拉伸（纯 GDI+ ColorMatrix，零逐像素循环开销）
    $invBmp = New-Object System.Drawing.Bitmap($prepW, $prepH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $gInv = [System.Drawing.Graphics]::FromImage($invBmp)
    $ia = New-Object System.Drawing.Imaging.ImageAttributes
    try {
      $cm = New-Object System.Drawing.Imaging.ColorMatrix
      $cm.Matrix00 = -1.12; $cm.Matrix11 = -1.12; $cm.Matrix22 = -1.12; $cm.Matrix33 = 1.0; $cm.Matrix44 = 1.0
      $cm.Matrix40 = 1.06; $cm.Matrix41 = 1.06; $cm.Matrix42 = 1.06
      $ia.SetColorMatrix($cm)
      $gInv.Clear([System.Drawing.Color]::White)
      $gInv.DrawImage($workBmp, (New-Object System.Drawing.Rectangle(0, 0, $prepW, $prepH)), 0, 0, $prepW, $prepH, [System.Drawing.GraphicsUnit]::Pixel, $ia)
    } finally {
      $ia.Dispose()
      $gInv.Dispose()
    }
    $feedBmp = $invBmp
  }

  $tmpPng = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ('sr-ocr-prep-' + [System.Guid]::NewGuid().ToString('N') + '.png'))
  $feedBmp.Save($tmpPng, [System.Drawing.Imaging.ImageFormat]::Png)

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmpPng)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  function Extract-EngineLines($eng, [double]$sx, [double]$sy) {
    if (-not $eng) { return @() }
    $res = Await ($eng.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $arr = New-Object System.Collections.ArrayList
    foreach ($line in $res.Lines) {
      $words = New-Object System.Collections.ArrayList
      foreach ($word in $line.Words) {
        $r = $word.BoundingRect
        if ($r.Width -le 0 -or $r.Height -le 0) { continue }
        $null = $words.Add(@{
          t = $word.Text
          x = [math]::Round(($r.X / $sx), 1)
          y = [math]::Round(($r.Y / $sy), 1)
          w = [math]::Round(($r.Width / $sx), 1)
          h = [math]::Round(($r.Height / $sy), 1)
        })
      }
      if ($words.Count -eq 0) { continue }
      $null = $arr.Add(@{
        text = $line.Text
        words = @($words)
      })
    }
    return @($arr)
  }

  $enLines = @(Extract-EngineLines $enEngine $scaleX $scaleY)
  $zhLines = @(Extract-EngineLines $zhEngine $scaleX $scaleY)

  $out = @{
    supported = $true
    width = $origW
    height = $origH
    isDark = $isDark
    scaleX = [math]::Round($scaleX, 4)
    scaleY = [math]::Round($scaleY, 4)
    en = $enLines
    zh = $zhLines
  }
  ConvertTo-Json -InputObject $out -Compress -Depth 6
} catch {
  $msg = ('' + $_.Exception.Message).Replace([char]92, ' ').Replace('"', "'")
  Write-Output ('{"supported":false,"reason":"' + $msg + '"}')
} finally {
  if ($bitmap) { try { $bitmap.Dispose() } catch {} }
  if ($stream) { try { $stream.Dispose() } catch {} }
  if ($invBmp) { try { $invBmp.Dispose() } catch {} }
  if ($workBmp) { try { $workBmp.Dispose() } catch {} }
  if ($srcBmp) { try { $srcBmp.Dispose() } catch {} }
  if ($tmpPng -and (Test-Path -LiteralPath $tmpPng)) {
    try { Remove-Item -LiteralPath $tmpPng -Force -ErrorAction SilentlyContinue } catch {}
  }
}`

/** 脚本落盘一次、反复使用（应用生命周期内 %TEMP% 里只留一份；v2 独立文件名防复用旧脚本） */
let scriptFile = null
function ensureScript() {
  if (scriptFile && fs.existsSync(scriptFile)) return scriptFile
  const dir = path.join(os.tmpdir(), 'study-review-ocr')
  fs.mkdirSync(dir, { recursive: true })
  scriptFile = path.join(dir, 'ocr-live-text-v2.ps1')
  const normalized = OCR_PS.replace(/\r?\n/g, '\r\n')
  let needWrite = true
  try {
    if (fs.existsSync(scriptFile) && fs.readFileSync(scriptFile, 'utf8') === normalized) {
      needWrite = false
    }
  } catch {}
  if (needWrite) fs.writeFileSync(scriptFile, normalized, 'utf8')
  return scriptFile
}

/** dataURL → 临时图片文件（每次 OCR 用完即删） */
function dataUrlToTempFile(dataUrl) {
  const m = /^data:image\/([a-z+]+);base64,(.+)$/i.exec(String(dataUrl || ''))
  if (!m) return null
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()
  const file = path.join(os.tmpdir(), 'study-review-ocr-' + crypto.randomBytes(6).toString('hex') + '.' + ext)
  fs.writeFileSync(file, Buffer.from(m[2], 'base64'))
  return file
}

// ============================================================================
// 词段级水平拆分 + 双语 IoU 智能融合（纯 JS，易单测、零额外进程开销）
// ============================================================================

const CJK_RE = /[\u3400-\u9fff]/
const CJK_CHAR_RE = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/

function asArray(v) {
  if (Array.isArray(v)) return v
  return v ? [v] : []
}

function medianOf(nums) {
  if (!nums.length) return 0
  const s = nums.slice().sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

function joinSegmentWords(words, lang) {
  if (!words.length) return ''
  const medH = medianOf(words.map((w) => Number(w.h) || 0).filter((v) => v > 0)) || 14
  let out = ''
  for (let i = 0; i < words.length; i++) {
    const cur = words[i]
    const txt = String(cur.t || '')
    if (!txt) continue
    if (!out) {
      out = txt
      continue
    }
    const prev = words[i - 1]
    const prevTxt = String(prev.t || '')
    const gap = (Number(cur.x) || 0) - ((Number(prev.x) || 0) + (Number(prev.w) || 0))
    const prevLast = prevTxt[prevTxt.length - 1] || ''
    const curFirst = txt[0] || ''

    if (lang === 'zh') {
      // 中文词之间直接相连；拉丁词之间保空格；中英之间若像素间隔明显保留 1 空格
      const prevCjk = CJK_CHAR_RE.test(prevLast)
      const curCjk = CJK_CHAR_RE.test(curFirst)
      if (prevCjk && curCjk) {
        out += txt
      } else if (!prevCjk && !curCjk) {
        if (gap < medH * 0.14 && /^[:.,;)\]}-]$/.test(curFirst)) out += txt
        else if (gap < medH * 0.14 && /^[(\[{/\-]$/.test(prevLast)) out += txt
        else out += ' ' + txt
      } else {
        out += gap > medH * 0.18 ? ' ' + txt : txt
      }
    } else {
      // en-US 代码/YAML/路径：紧邻连接符（: / - . _）无额外空格，常规词间保留单空格
      // 注意等宽字体中冒号/逗号/分号/右括号本身字形极窄，即使无空格像素间距也会略宽（~0.35*medH）
      const tight = gap <= medH * 0.16
      if (gap <= medH * 0.55 && /^[:.,;)\]}]$/.test(curFirst)) {
        out += txt
      } else if (tight && /^[(\[{/\-_]$/.test(prevLast)) {
        out += txt
      } else if (tight && curFirst === '-' && /[A-Za-z0-9]$/.test(prevLast)) {
        out += txt
      } else if (tight && prevLast === ':' && /^[A-Za-z0-9./_-]/.test(curFirst)) {
        // 如 nginx:1.15-alpine（冒号后无空格），而 imagePullPolicy: IfNotPresent（冒号后有空格）会 gap > 0.16 * medH
        out += txt
      } else {
        out += ' ' + txt
      }
    }
  }
  return out
}

function buildSegmentFromWords(words, lang) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const w of words) {
    const x = Number(w.x) || 0
    const y = Number(w.y) || 0
    const ww = Number(w.w) || 0
    const wh = Number(w.h) || 0
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x + ww > maxX) maxX = x + ww
    if (y + wh > maxY) maxY = y + wh
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null
  const text = joinSegmentWords(words, lang).trim()
  if (!text) return null
  return {
    text,
    x: Math.round(minX * 10) / 10,
    y: Math.round(minY * 10) / 10,
    w: Math.round((maxX - minX) * 10) / 10,
    h: Math.round((maxY - minY) * 10) / 10,
    lang,
    words
  }
}

function splitEngineLinesIntoSegments(rawLines, lang) {
  const segments = []
  for (const line of asArray(rawLines)) {
    const words = asArray(line && line.words)
      .filter((w) => w && String(w.t || '').trim() && Number(w.w) > 0 && Number(w.h) > 0)
      .sort((a, b) => (Number(a.x) || 0) - (Number(b.x) || 0))
    if (!words.length) continue
    const medH = medianOf(words.map((w) => Number(w.h) || 0)) || 14
    const splitGap = Math.max(8, medH * 1.35)
    let curGroup = [words[0]]
    for (let i = 1; i < words.length; i++) {
      const prev = words[i - 1]
      const cur = words[i]
      const gap = (Number(cur.x) || 0) - ((Number(prev.x) || 0) + (Number(prev.w) || 0))
      if (gap > splitGap) {
        const seg = buildSegmentFromWords(curGroup, lang)
        if (seg) segments.push(seg)
        curGroup = [cur]
      } else {
        curGroup.push(cur)
      }
    }
    const lastSeg = buildSegmentFromWords(curGroup, lang)
    if (lastSeg) segments.push(lastSeg)
  }
  return segments
}

function boxOverlap1D(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))
}

function segmentYOverlapRatio(a, b) {
  const ov = boxOverlap1D(a.y, a.y + a.h, b.y, b.y + b.h)
  const minH = Math.min(a.h, b.h)
  return minH > 0 ? ov / minH : 0
}

function segmentXOverlapRatio(a, b) {
  const ov = boxOverlap1D(a.x, a.x + a.w, b.x, b.x + b.w)
  const minW = Math.min(a.w, b.w)
  return minW > 0 ? ov / minW : 0
}

function segmentIoU(a, b) {
  const ox = boxOverlap1D(a.x, a.x + a.w, b.x, b.x + b.w)
  const oy = boxOverlap1D(a.y, a.y + a.h, b.y, b.y + b.h)
  const inter = ox * oy
  if (inter <= 0) return 0
  const union = a.w * a.h + b.w * b.h - inter
  return union > 0 ? inter / union : 0
}

function isPureAsciiCodeWord(text) {
  const s = String(text || '').trim()
  return Boolean(s) && !CJK_RE.test(s) && /^[\x20-\x7e]+$/.test(s)
}

function countCjkChars(text) {
  const m = String(text || '').match(/[\u3400-\u9fff]/g)
  return m ? m.length : 0
}

/**
 * 通用等宽字体 OCR 字母内嵌数字形近误识纠偏（仅作用于纯字母词内部误识，豁免版本号/十六进制/IP/单位）：
 * 例如 Consolas 等宽字体在 WinRT 下常将字母词内部的 l→1、o→0（如 a1pine、Pu11P01icy、v01ume）。
 * ① 若同位置另一引擎在对应字符位给出同形字母（1↔l / 0↔o），优先采信字母；
 * ② 否则仅对严格夹在字母词内部的孤立 1/11/0（排除 v1beta1/v1alpha1/0x.../纯数字/词尾数字）做纠偏。
 */
function fixAlphabeticSubToken(sub, peerSub) {
  if (!sub || !/[01]/.test(sub) || !/[A-Za-z]/.test(sub)) return sub
  // 豁免 K8s/API 版本号（v1beta1 / v1alpha2 / v2rc1）、十六进制（0x...）、数字开头（100ms / 15px）
  if (/^v\d+(?:alpha|beta|rc)\d*$/i.test(sub)) return sub
  if (/^0x[0-9a-f]+$/i.test(sub)) return sub
  if (/^\d/.test(sub)) return sub
  let s = sub
  // 1) 同长度跨引擎字符级投票：en 判为 0/1 而 zh 对应位判为 o/l 时采信字母
  if (peerSub && peerSub.length === s.length) {
    const chars = s.split('')
    for (let i = 0; i < chars.length; i++) {
      const p = peerSub[i]
      if (chars[i] === '1' && (p === 'l' || p === 'L')) chars[i] = p
      else if (chars[i] === '0' && (p === 'o' || p === 'O')) chars[i] = p
    }
    s = chars.join('')
  }
  // 2) 严格字母内部孤立形近数字纠偏（需右侧仍有小写字母延续，保护 node1 / eth0 / base64 / k8s / sha256）
  s = s.replace(/([A-Za-z])0([a-z])/g, '$1o$2')
  s = s.replace(/([A-Za-z])01([a-z]{2,})/g, '$1ol$2')
  s = s.replace(/([a-z])11([A-Za-z])/g, '$1ll$2')
  s = s.replace(/([A-Za-z])1([a-z]{2,})/g, '$1l$2')
  s = s.replace(/([A-Za-z])0([a-z])/g, '$1o$2')
  return s
}

function refineAsciiCodeText(enText, zhPeerText) {
  if (!enText || CJK_RE.test(enText)) return enText
  const peerParts = String(zhPeerText || '').split(/([:\-_/.,\s()\[\]{}=]+)/)
  return String(enText).replace(/[A-Za-z0-9]+/g, (sub) => {
    if (!/[01]/.test(sub) || !/[A-Za-z]/.test(sub)) return sub
    const normSub = sub.toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o')
    const peer = peerParts.find((p) =>
      p.length === sub.length &&
      p.toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o') === normSub
    )
    return fixAlphabeticSubToken(sub, peer || '')
  })
}

/**
 * 若 zh 段内部同时混合「左侧纯代码 + 右侧 # 中文注释」（间隔未超过 1.35*medH），
 * 在词级按边界拆成「纯代码子段」与「中文注释子段」，确保各自走最优势引擎。
 */
function splitMixedCodeAndCjkComment(zhSeg) {
  if (!zhSeg || !CJK_RE.test(zhSeg.text)) return [zhSeg]
  const words = zhSeg.words || []
  if (words.length < 2) return [zhSeg]
  // 查找首次出现 '#' 且后续含 CJK，或从纯 ASCII 代码突然切入连续 CJK 注释的位置
  let splitIdx = -1
  for (let i = 1; i < words.length; i++) {
    const t = String(words[i].t || '').trim()
    const restText = words.slice(i).map((w) => w.t).join('')
    const leftText = words.slice(0, i).map((w) => w.t).join('')
    if (t.startsWith('#') && !CJK_RE.test(leftText) && countCjkChars(restText) >= 2) {
      splitIdx = i
      break
    }
  }
  if (splitIdx <= 0) return [zhSeg]
  const left = buildSegmentFromWords(words.slice(0, splitIdx), 'zh')
  const right = buildSegmentFromWords(words.slice(splitIdx), 'zh')
  return [left, right].filter(Boolean)
}

/**
 * 中文主导段中若嵌入纯英文词（例如 `# 容器里 html 目录和 Node 节点的 nfs 映射`），
 * 从同位置 en-US 词框回填高置信大小写。
 */
function refineEmbeddedEnglishInZh(zhSeg, enWords) {
  if (!zhSeg || !zhSeg.words || !zhSeg.words.length || !enWords.length) return zhSeg
  const refinedWords = zhSeg.words.map((w) => {
    const raw = String(w.t || '')
    if (!/^[A-Za-z][A-Za-z0-9._:/-]{1,}$/.test(raw)) return w
    // 找同位置水平+垂直重叠最高的 en 词
    let best = null
    let bestScore = 0
    for (const ew of enWords) {
      const yOv = boxOverlap1D(w.y, w.y + w.h, ew.y, ew.y + ew.h) / Math.max(1, Math.min(w.h, ew.h))
      if (yOv < 0.45) continue
      const xOv = boxOverlap1D(w.x, w.x + w.w, ew.x, ew.x + ew.w) / Math.max(1, Math.min(w.w, ew.w))
      if (xOv < 0.5) continue
      const et = String(ew.t || '').trim()
      if (!et || CJK_RE.test(et)) continue
      const sameLower = et.toLowerCase() === raw.toLowerCase()
      const score = xOv * yOv + (sameLower ? 1 : 0)
      if (sameLower && score > bestScore) {
        bestScore = score
        best = et
      }
    }
    return best && best !== raw ? { ...w, t: best } : w
  })
  return buildSegmentFromWords(refinedWords, 'zh') || zhSeg
}

export function fuseBilingualOcr(rawEnLines, rawZhLines) {
  const enSegs = splitEngineLinesIntoSegments(rawEnLines, 'en')
  const rawZhSegs = splitEngineLinesIntoSegments(rawZhLines, 'zh')
  const zhSegs = []
  for (const s of rawZhSegs) {
    for (const part of splitMixedCodeAndCjkComment(s)) zhSegs.push(part)
  }

  if (!enSegs.length) {
    return zhSegs.map(({ text, x, y, w, h }) => ({ text, x, y, w, h }))
  }
  if (!zhSegs.length) {
    return enSegs.map(({ text, x, y, w, h }) => ({ text: refineAsciiCodeText(text, ''), x, y, w, h }))
  }

  const allEnWords = []
  for (const s of enSegs) {
    for (const w of s.words || []) allEnWords.push(w)
  }

  const usedEn = new Set()
  const fused = []

  for (const z of zhSegs) {
    // 收集与该 zh 段处于同一视觉行且水平重叠的 en 段
    const overlappingEn = []
    for (let ei = 0; ei < enSegs.length; ei++) {
      const e = enSegs[ei]
      if (segmentYOverlapRatio(z, e) < 0.42) continue
      const xOv = segmentXOverlapRatio(z, e)
      const iou = segmentIoU(z, e)
      if (xOv >= 0.4 || iou >= 0.25) {
        overlappingEn.push({ ei, seg: e, xOv, iou })
      }
    }

    const zCjkCount = countCjkChars(z.text)
    const zIsAsciiDominant = zCjkCount === 0 || (
      zCjkCount === 1 &&
      z.text.length >= 6 &&
      overlappingEn.length > 0 &&
      overlappingEn.every((it) => isPureAsciiCodeWord(it.seg.text)) &&
      /[:/.\-_=@#$%]/.test(overlappingEn.map((it) => it.seg.text).join(' '))
    )

    if (zIsAsciiDominant && overlappingEn.length > 0) {
      // 纯 ASCII / 代码 / YAML / 路径 / IP / URL 段：全面采用 en-US 精准词段与包围盒，并结合 zh 同位置做等宽形近纠偏
      overlappingEn.sort((a, b) => a.seg.x - b.seg.x)
      for (const it of overlappingEn) {
        if (usedEn.has(it.ei)) continue
        usedEn.add(it.ei)
        const fixedText = refineAsciiCodeText(it.seg.text, z.text)
        fused.push(fixedText !== it.seg.text ? { ...it.seg, text: fixedText } : it.seg)
      }
    } else {
      // 中文主导段：保留 zh-Hans-CN，同时标记已覆盖的 en 段避免重复输出，并回填嵌入英文词大小写
      for (const it of overlappingEn) {
        // 仅当该 en 段主体落在本 zh 段水平范围内时才标记消费
        const ox = boxOverlap1D(z.x, z.x + z.w, it.seg.x, it.seg.x + it.seg.w)
        if (it.seg.w > 0 && ox / it.seg.w >= 0.55) usedEn.add(it.ei)
      }
      const refined = refineEmbeddedEnglishInZh(z, allEnWords)
      fused.push(refined)
    }
  }

  // 补齐 zh 漏识但 en 清晰识别的独立纯英文/符号段（确保零重叠重复）
  for (let ei = 0; ei < enSegs.length; ei++) {
    if (usedEn.has(ei)) continue
    const e = enSegs[ei]
    const duplicated = fused.some(
      (f) => segmentYOverlapRatio(f, e) >= 0.45 && segmentXOverlapRatio(f, e) >= 0.55
    )
    if (!duplicated) {
      const fixedText = refineAsciiCodeText(e.text, '')
      fused.push(fixedText !== e.text ? { ...e, text: fixedText } : e)
    }
  }

  // 严格行主序排列（先按 y 聚视觉行，行内按 x 升序）
  const medH = medianOf(fused.map((s) => s.h).filter((v) => v > 0)) || 14
  const rowTol = Math.max(2, medH * 0.6)
  fused.sort((a, b) => a.y - b.y)
  const rows = []
  for (const seg of fused) {
    const cur = rows[rows.length - 1]
    if (cur && Math.abs(seg.y - cur.y) < rowTol) cur.items.push(seg)
    else rows.push({ y: seg.y, items: [seg] })
  }
  const ordered = []
  for (const r of rows) {
    r.items.sort((a, b) => a.x - b.x)
    for (const s of r.items) {
      ordered.push({ text: s.text, x: s.x, y: s.y, w: s.w, h: s.h })
    }
  }
  return ordered
}

/**
 * 识别一张图片。src 只接受两种：
 *   ① 本地绝对路径（调用方负责把 appimg:///xxx 解析成 data/images/xxx，见 index.js）
 *   ② dataURL（写临时文件后走同一条 OCR 管线）
 * @returns {Promise<{supported:boolean, reason?:string, width?:number, height?:number,
 *                     lines?:Array<{text:string,x:number,y:number,w:number,h:number}>,
 *                     segments?:Array<{text:string,x:number,y:number,w:number,h:number}>, tempFile?:string}>}
 */
let activeOcrCancel = null

export function recognizeImage(src) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ supported: false, reason: 'unsupported-platform' })
  }
  if (typeof activeOcrCancel === 'function') {
    try { activeOcrCancel() } catch {}
  }
  return new Promise((resolve) => {
    let target = String(src || '')
    let tempFile = null
    let scaledFile = null
    let origW = 0
    let origH = 0
    let scaleBack = 1

    const cleanupTemps = () => {
      if (tempFile) { try { fs.rmSync(tempFile, { force: true }) } catch {} tempFile = null }
      if (scaledFile) { try { fs.rmSync(scaledFile, { force: true }) } catch {} scaledFile = null }
    }

    if (/^data:image\//i.test(target)) {
      tempFile = dataUrlToTempFile(target)
      if (!tempFile) return resolve({ supported: false, reason: 'bad-data-url' })
      target = tempFile
    }
    if (!target || !fs.existsSync(target)) {
      cleanupTemps()
      return resolve({ supported: false, reason: 'file-not-found' })
    }

    // 超大图（> 4800px 宽或高）先由 Electron nativeImage 等比缩放，识别后再映射回原图坐标
    ;(async () => {
      try {
        const { nativeImage } = await import('electron')
        if (nativeImage && typeof nativeImage.createFromPath === 'function') {
          const ni = nativeImage.createFromPath(target)
          if (ni && !ni.isEmpty()) {
            const sz = ni.getSize()
            if (sz.width > OCR_MAX_DIM || sz.height > OCR_MAX_DIM) {
              origW = sz.width
              origH = sz.height
              const factor = OCR_MAX_DIM / Math.max(sz.width, sz.height)
              const nw = Math.max(1, Math.round(sz.width * factor))
              const nh = Math.max(1, Math.round(sz.height * factor))
              const resized = ni.resize({ width: nw, height: nh, quality: 'good' })
              const png = resized.toPNG()
              if (png && png.length > 0) {
                scaledFile = path.join(os.tmpdir(), 'study-review-ocr-scaled-' + crypto.randomBytes(6).toString('hex') + '.png')
                fs.writeFileSync(scaledFile, png)
                scaleBack = sz.width / nw
                target = scaledFile
              }
            }
          }
        }
      } catch { /* 非 Electron 环境或读取失败 → 走原图直识 */ }

      const ps = ensureScript()
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps, '-ImagePath', target],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      )
      let out = ''
      let err = ''
      let done = false
      const finish = (result) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (activeOcrCancel === cancelMe) activeOcrCancel = null
        try { child.kill() } catch {}
        cleanupTemps()
        resolve(result)
      }
      const cancelMe = () => finish({ supported: false, reason: 'superseded' })
      activeOcrCancel = cancelMe
      const timer = setTimeout(() => finish({ supported: false, reason: 'ocr-timeout' }), 25000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (b) => { out += b })
      child.stderr.on('data', (b) => { err += b })
      child.on('error', (e) => finish({ supported: false, reason: 'spawn-failed: ' + e.message }))
      child.on('close', () => {
        if (done) return
        const line = (out || '').split(/\r?\n/).find((l) => l.trim().startsWith('{'))
        if (!line) {
          return finish({ supported: false, reason: (err || 'no-output').slice(0, 200) })
        }
        try {
          const parsed = JSON.parse(line)
          if (!parsed.supported) {
            return finish({ supported: false, reason: parsed.reason || 'unsupported', tempFile: null })
          }
          const fused = (parsed.en || parsed.zh)
            ? fuseBilingualOcr(parsed.en, parsed.zh)
            : asArray(parsed.lines)
          const lines = scaleBack !== 1
            ? fused.map((ln) => ({
                text: ln.text,
                x: Math.round(ln.x * scaleBack * 10) / 10,
                y: Math.round(ln.y * scaleBack * 10) / 10,
                w: Math.round(ln.w * scaleBack * 10) / 10,
                h: Math.round(ln.h * scaleBack * 10) / 10
              }))
            : fused
          finish({
            supported: true,
            reason: parsed.reason,
            width: origW || parsed.width,
            height: origH || parsed.height,
            isDark: !!parsed.isDark,
            lines,
            segments: lines,
            tempFile: null
          })
        } catch (e) {
          finish({ supported: false, reason: 'bad-json: ' + e.message })
        }
      })
    })()
  })
}
