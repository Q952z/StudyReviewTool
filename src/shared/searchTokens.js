// ============================================================================
// searchTokens.js —— 搜索分词与命中评分（主进程侧 · 纯函数 · 零外部依赖）
// ----------------------------------------------------------------------------
// v76.40：免空格智能分词。用户习惯连着打字（「mysql脚本」「安装脚本」「mysql的脚本」），
// 只按空格切分 → 整串被当成死板字符串 → 中间夹了字号/标点/助词的记录搜不出来。
// v76.41：四项深水区加固（见下）。
//
// ① 边界虚拟拆分：英数字与中文的交界处自动插空格（mysql脚本 → mysql 脚本）
// ② 原生中文分词：Intl.Segmenter('zh', { granularity: 'word' })（V8/ICU 内置，零依赖）
// ③ 虚词过滤：单字助词（的/了/在/…）不参与检索；若全被过滤则回退保留原词（绝不空检索）
// ④ 技术符号保护（v76.41）：c++ / c# / .env / node_modules 等含符号专有名词**整词抠出**，
//    避免被通用切词剥成单字母（c++ → c）
// ⑤ 顺序命中 + 容错入围（v76.41）：见 orderedHit / scoreMatch / isRelaxEligible
//
// ⚠️ 本模块**只被主进程（src/main/db.js）引用**。
//    渲染层不 import 它 —— 渲染层两个入口（index / quick）一旦共用某个模块，
//    rollup 会把它拆成独立 chunk，入口产物就会出现跨文件 ESM import，
//    而桌面窗口走 loadFile(file://)，这类形态属白屏级风险（v76.40 实测）。
//    渲染层需要分词时，用主进程随检索结果回传的 tokens。
// ============================================================================

/** 无检索意义的单字虚词 / 助词（仅当 token 恰为该单字时剔除，不影响多字词） */
export const STOP_WORDS = new Set(['的', '了', '在', '中', '和', '与', '个', '是', '有', '及', '等', '之', '用'])

/**
 * v76.41：技术专有名词（含符号/下划线/点号，通用切词会把符号剥离而退化）。
 * 在通用切词**之前**整词抠出保护，作为独立 token（小写）参与 AND 匹配。
 * ⚠️ 只收「含符号」的写法；纯字母命令（git / npm / awk 等）本来就能正确切分，不必保护。
 * @type {string[]}
 */
export const PROTECTED_TERMS = [
  'c++',
  'c#',
  'f#',
  '.net',
  '.env',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.editorconfig',
  'node_modules',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'docker-compose',
  'x86_64',
  'aarch64',
  'utf-8',
  'base64',
  'sha256',
  '2>&1'
]

/** 正则元字符转义（送入 RegExp 前必用；搜 c++ / arr[0] / *.sh / $PATH 时不转义会抛 SyntaxError） */
export function escapeRegExp(s) {
  return String(s == null ? '' : s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Intl.Segmenter 惰性单例：环境不支持时降级为 false，走正则兜底 */
let wordSegmenter = null
function getWordSegmenter() {
  if (wordSegmenter !== null) return wordSegmenter
  try {
    wordSegmenter =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter('zh', { granularity: 'word' })
        : false
  } catch {
    wordSegmenter = false
  }
  return wordSegmenter
}

/** 是否含中文字符（CJK 基本区） */
const CJK_RE = /[\u4e00-\u9fa5]/

/** 纯中文连打（整串都是汉字，无人为空格/英数/符号） */
const PURE_CJK_RE = /^[\u4e00-\u9fa5]+$/

/** 是否**含**中文（v76.74：用于中英混合查询的容错判定） */
const HAS_CJK_RE = /[\u4e00-\u9fa5]/

/** 英数字 ↔ 中文 交界处虚拟插空格；用户自己打的空格原样保留 */
function virtualSpace(raw) {
  return raw
    .replace(/([a-z0-9]+)([\u4e00-\u9fa5]+)/gi, '$1 $2')
    .replace(/([\u4e00-\u9fa5]+)([a-z0-9]+)/gi, '$1 $2')
}

/**
 * v76.41：把输入里出现的受保护术语整词抠出来，其余部分用空格占位（保持词边界）。
 * 词边界用 (?<![a-z0-9_])…(?![a-z0-9_]) 判定，避免「gitignore」里的 git 被误当独立词。
 * @param {string} kw
 * @returns {{ masked: string, hits: string[] }}
 */
function extractProtectedTerms(kw) {
  let masked = kw
  const hits = []
  for (const term of PROTECTED_TERMS) {
    let re
    try {
      re = new RegExp('(?<![a-z0-9_])' + escapeRegExp(term) + '(?![a-z0-9_])', 'gi')
    } catch {
      continue // 环境不支持 lookbehind 时跳过该词，不影响主流程
    }
    masked = masked.replace(re, () => {
      hits.push(term.toLowerCase())
      return ' '
    })
  }
  return { masked, hits }
}

/** 把一段「含中文」的字符串切成词（Intl.Segmenter 优先，不可用时正则兜底） */
function segmentChunk(chunk) {
  const seg = getWordSegmenter()
  if (seg) {
    const out = []
    for (const part of seg.segment(chunk)) {
      if (part.isWordLike) out.push(part.segment)
    }
    return out.length ? out : [chunk]
  }
  const out = []
  const re = /[a-z0-9]+|[\u4e00-\u9fa5]+/gi
  let m
  while ((m = re.exec(chunk)) !== null) out.push(m[0])
  return out.length ? out : [chunk]
}

/**
 * 智能分词。
 * @param {string} input 用户原始输入
 * @returns {{ kw: string, full: string, tokens: string[] }}
 *   kw     —— 原始输入（仅 trim），用于 Tier1「完整连续串」判定
 *   full   —— kw 的小写形式
 *   tokens —— 小写 + 去重后的有效分词；输入非空时**永不返回空数组**
 */
export function tokenizeKeyword(input) {
  const kw = String(input == null ? '' : input).trim()
  if (!kw) return { kw: '', full: '', tokens: [] }
  const full = kw.toLowerCase()

  // ④ 技术符号保护：先整词抠出（c++ / .env / node_modules …），避免被剥成单字母
  const { masked, hits } = extractProtectedTerms(kw)

  const spaced = virtualSpace(masked)
  const raw = []
  for (const chunk of spaced.split(/\s+/)) {
    if (!chunk) continue
    if (CJK_RE.test(chunk)) raw.push(...segmentChunk(chunk))
    else raw.push(chunk)
  }

  let tokens = raw.map((t) => t.toLowerCase()).filter((t) => t && !(t.length === 1 && STOP_WORDS.has(t)))
  tokens = hits.concat(tokens)

  // 安全兜底：用户就是搜单个虚词（如「在」）时 tokens 会空 → 回退为按空格拆出的原词
  if (!tokens.length) {
    tokens = spaced
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => t.toLowerCase())
  }
  if (!tokens.length) tokens = [full]

  return { kw, full, tokens: [...new Set(tokens)] }
}

/**
 * v76.41：顺序命中 —— 各分词按原文**先后顺序**依次出现（允许中间夹任意内容）。
 * 用途：Tier 1 的「间隙容忍」。输入「mysql脚本」时，
 *   「MYSQL8-二进制安装自动脚本」与「mysql 脚本」都会判为顺序命中（不被生硬降级）。
 * 这同时覆盖了「分词之间只隔 0~3 个空格/短横线/下划线」的紧邻情形。
 * @param {string} lower 原文小写全文
 * @param {string[]} tokens 分词列表（小写）
 * @returns {boolean}
 */
export function orderedHit(lower, tokens) {
  let pos = 0
  for (const tk of tokens) {
    const i = lower.indexOf(tk, pos)
    if (i < 0) return false
    pos = i + tk.length
  }
  return true
}

/**
 * v76.41：一次算出「命中词数 + 档位」。调用方据此决定是否入围与排序。
 * @param {string} lower     原文小写全文
 * @param {string} firstLine 第一行/标题（小写）
 * @param {string} full      完整未分词短语（小写）
 * @param {string[]} tokens  分词列表（小写）
 * @returns {{ matchCount: number, tier: 1|2|3 }}
 *   matchCount —— tokens 中在原文里出现的个数
 *   tier = 1 —— 完整短语连续出现，或**各分词按序全部命中**，或首行命中全部分词（核心命中）
 *   tier = 2 —— 分词全部命中但顺序被打乱（正文分散）
 *   tier = 3 —— 仅部分命中（容错入围，见 isRelaxEligible）
 */
export function scoreMatch(lower, firstLine, full, tokens) {
  let matchCount = 0
  for (const tk of tokens) {
    if (lower.includes(tk)) matchCount++
  }
  if (matchCount < tokens.length) return { matchCount, tier: 3 }
  const firstAll = !!firstLine && tokens.every((tk) => firstLine.includes(tk))
  const contiguous = !!full && lower.includes(full)
  return { matchCount, tier: contiguous || firstAll || orderedHit(lower, tokens) ? 1 : 2 }
}

/**
 * v76.41 ③ 长词串连打容错（查全率保护 · Option B）：
 * 仅当「用户连打的一整串纯中文」被拆成 **>= 3** 个分词时才放宽 ——
 * 拆得越多越可能因为一两个词没写全而整条漏掉，故允许按比例入围；
 * tokens <= 2（含所有带空格/英数的输入）保持严格 AND，缺一不可。
 * @param {string} kw 原始输入
 * @param {string[]} tokens 分词列表
 * @returns {boolean}
 */
export function isRelaxEligible(kw, tokens) {
  if (tokens.length < 3) return false
  const k = String(kw || '')
  // v76.74：从「纯中文」放宽到「含中文」—— 中英混合长句（如「mysql 安装脚本」）也能享受弱命中兜底。
  //   仍然要求 >= 3 个分词：短查询（含所有带空格的两词输入）保持严格 AND，缺一不可。
  //   ⛔ 纯英文/纯数字的多词输入不放宽（如 "git push origin"）—— 那类查询用户意图就是精确匹配。
  return PURE_CJK_RE.test(k) || HAS_CJK_RE.test(k)
}

/** 容错入围门槛：命中词数 >= ceil(n * 0.66) 且 >= 2 */
export function relaxNeed(n) {
  return Math.max(2, Math.ceil(n * 0.66))
}

/** v76.41 综合排序比较器：matchCount 降序 → tier 升序 → date 降序 → created_at 降序 */
export function compareHits(a, b) {
  return (
    b.matchCount - a.matchCount ||
    a.tier - b.tier ||
    (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) ||
    (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)
  )
}


/* ============================================================================
   v76.74 拼音兜底匹配（轻量 · 只作 tier 3 补充，绝不参与前排排序）
   ----------------------------------------------------------------------------
   · 为什么自己带表而不是引库：本模块是主进程唯一的分词依赖，引第三方拼音库会直接
     进 asar 体积；而这里只需要「常用汉字 → 音节」一张表。
   · 表是**常用字**（不是全字库）：未收录的字用 '|' 断开，因此不会跨未知字拼出假匹配，
     代价只是那一段拼音链断掉、匹配不到而已。
   · 只在「纯小写字母」查询上启用（jb / jiaoben / mysql 之类）；中文、符号、空格查询
     一律走原逻辑，零性能开销。
   ============================================================================ */
const PINYIN_TABLE = `
a 啊
ai 爱
an 安按案暗岸
ao 奥
ba 八把吧爸
bai 白百
ban 半办版板般
bang 帮
bao 包保报宝
bei 备北被贝
ben 本
bi 比必笔闭避
bian 变边编
biao 表标
bing 并病
bo 波播博
bu 不步部布补捕
cai 才采菜
can 参
cao 操
ce 测策侧
ceng 层
cha 查差插
chan 产
chang 常长场
chao 超
che 车
cheng 成程城称乘
chi 持吃池
chong 重冲
chu 出处初储除触
chuan 传
chuang 创窗
ci 次词此
cong 从
cun 存
cuo 错
da 大打
dai 带代待
dan 单但
dao 到道导
de 得德
deng 等登
di 地第低底
dian 电点典
diao 调
ding 定顶
dong 动东懂
du 读度独
duan 端段断
dui 对队
duo 多
er 二而
fa 发法
fan 反返范
fang 方防房
fei 费非
fen 分份
feng 封风
fu 复服符负付副
gai 改盖
gan 干感
gang 刚钢
gao 高告
ge 个各格
gei 给
gen 跟根
geng 更
gong 工公共功
gou 够构
gu 故固鼓
guan 关管观
guang 光
gui 规归
guo 过国果
hai 还海
han 含汉
hao 好号毫
he 和合核何
hei 黑
hen 很
hong 红宏
hou 后候
hu 互户
hua 化话划画
huan 换环缓
huang 黄
hui 回会恢
huo 活火或获
ji 机级技记计基集极即急己
jia 加家假价
jian 件建简间监检减键健
jiang 将讲
jiao 脚交教较角
jie 接解结节界
jin 进近金
jing 经精静警镜
jiu 就旧
ju 具局据
jue 决
kai 开
kan 看
kao 考
ke 可科客刻
kong 空控
kou 口
ku 库苦
kuai 快块
kuan 宽
la 拉
lai 来
lan 蓝
lei 类累
li 里理力例立利
lian 连联练
liang 量两
liao 了料
lin 临
ling 零另领
liu 流六留
long 龙
lu 路录陆
lun 论轮
luo 逻落
lv 律率
ma 码吗马
mai 买卖
man 满慢
mao 毛
mei 每美没
men 门们
mi 密秘
mian 面免眠
ming 名明命
mo 默模末
mu 目木
na 那拿
nan 难南
nei 内
neng 能
ni 你
nian 年
nin 您
niu 牛
nong 农
nu 努
nv 女
pai 排派
pan 判盘
pei 配
peng 碰
pi 批皮
pian 片偏
pin 频品拼
ping 平评屏
po 破
pu 普
qi 其起器期企
qian 前签钱
qiang 强
qie 切
qin 亲勤
qing 请清情轻
qiu 求
qu 去取区
quan 全权
que 确缺
ran 然
rang 让
re 热
ren 人任认
ri 日
rong 容
rou 肉
ru 如入
ruan 软
san 三
se 色
sha 沙
shan 删山
shang 上商
shao 少
she 设社
shen 深身审
sheng 生声省升
shi 时使事是实试世识食
shou 手收受
shu 数书输树属署
shua 刷
shuang 双
shui 水睡
shuo 说
si 四思司
song 送松
su 速素
suan 算
sui 随
sun 损
suo 所索缩
ta 他它她
tai 太台
tan 探谈
tang 糖
tao 套
te 特
ti 体题提
tian 天添
tiao 条调跳
ting 停听
tong 同通统
tou 头投
tu 图突
tui 推退
wai 外
wan 完万
wang 网王忘
wei 为位维
wen 文问稳
wo 我
wu 无五务物误
xi 系细习希析
xia 下
xian 线现先限显
xiang 想相详项像
xiao 小效
xie 写些协
xin 新信心
xing 行性型
xiu 修
xu 需许序
xuan 选
xue 学
xun 训询
ya 压
yan 验研严延
yang 样阳
yao 要
ye 也业页
yi 一已以移意译
yin 因引音
ying 应硬英影
yong 用
you 有又优
yu 于与语预
yuan 元源原员
yue 月越
yun 运云
za 杂
zai 在再载
zan 暂
zao 造早
ze 则责
zeng 增
zhan 站展占
zhang 张账
zhao 找照招
zhe 这折者
zhen 真针
zheng 整正证
zhi 只之知制支指置职志
zhong 中重终种
zhou 周
zhu 主注住助
zhuan 专转
zhuang 装状
zhui 追
zhun 准
zi 字子自
zong 总
zou 走
zu 组租阻
zui 最
zuo 作做左
`

/** 汉字 → 音节（惰性构建一次；表是静态的，无需失效） */
let charPinyinMap = null
function getCharPinyinMap() {
  if (charPinyinMap) return charPinyinMap
  const map = Object.create(null)
  for (const line of PINYIN_TABLE.split('\n')) {
    const seg = line.trim()
    if (!seg) continue
    const sp = seg.indexOf(' ')
    if (sp < 0) continue
    const syl = seg.slice(0, sp)
    for (const ch of seg.slice(sp + 1).replace(/\s+/g, '')) {
      if (!map[ch]) map[ch] = syl // 同字多音时保留第一个（常用读音）
    }
  }
  charPinyinMap = map
  return map
}

/**
 * 查询串是否值得走拼音兜底：纯小写字母、2~24 位。
 * 中文 / 含空格 / 含符号的查询一律返回 false（继续走原有的字面匹配）。
 * @param {string} q
 * @returns {boolean}
 */
export function isPinyinQuery(q) {
  return /^[a-z]{2,24}$/.test(String(q || ''))
}

/**
 * 拼音兜底命中：全拼包含 **或** 首字母串包含。
 *   jiaoben → 脚(jiao)本(ben) → "jiaoben" ✓
 *   jb      → 首字母串 "jb"           ✓
 * 未收录的字会写入 '|' 断链，避免跨未知字拼出假匹配。
 * @param {string} text 原文
 * @param {string} q    小写查询串
 * @returns {boolean}
 */
export function pinyinMatch(text, q) {
  const needle = String(q || '')
  if (!isPinyinQuery(needle)) return false
  const map = getCharPinyinMap()
  let full = ''
  let initials = ''
  for (const ch of String(text || '')) {
    const py = map[ch]
    if (!py) {
      full += '|'
      initials += '|'
      continue
    }
    full += py
    initials += py[0]
  }
  return full.indexOf(needle) >= 0 || initials.indexOf(needle) >= 0
}
