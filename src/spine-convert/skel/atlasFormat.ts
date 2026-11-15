import { IssueCollector, type ConversionIssue } from '../types.ts'

/**
 * 图集(`.atlas`)的版本转换:4.0 起的新写法 → 3.8 的旧写法。
 *
 * 图集的**内容**不随版本变(同一张贴图、同样的区域),但 4.0 换了文本的写法,而 3.8 的运行时只认旧的 ——
 * 降级时原样拷过去,骨架本身转对了也加载不了(「Error reading atlas file」)。反方向不用转:4.x 的运行时两种都读(实测)。
 *
 * ```
 * 新(4.0+)                          旧(3.8)
 * ─────────────────────────────    ─────────────────────────────
 * page.png                          (空行)
 * size:136,160                      page.png
 * filter:Linear,Linear              size: 136,160
 * pma:true                          format: RGBA8888
 * scale:0.5                         filter: Linear,Linear
 * hand                              repeat: none
 * bounds:1,1,134,156                hand
 * offsets:15,0,160,160                rotate: true
 * rotate:90                           xy: 1, 1
 *                                     size: 134, 156
 *                                     orig: 160, 160
 *                                     offset: 15, 0
 *                                     index: -1
 * ```
 *
 * - 新写法里是缺省值的行不写(format / filter / repeat / offsets / rotate / index),字段顺序随意;
 *   旧写法**每一行都要有、顺序固定**(3.8 的读取器是按行数着读的)。所以缺的补缺省值
 * - `bounds` = `xy` + `size`,`offsets` = `offset` + `orig`,数值的含义两边一样(宽高都是摆正后的尺寸,见 core/atlas.ts 开头),
 *   数字的写法原样带过去
 * - `pma` / `scale` 旧写法里没有位置,多一行读取器就错位,只能去掉 —— 报出来
 *
 * 这里只按文本改写法,不解析成「图集模型」再写回:不认识的东西要么原样带过去、要么报丢失,不会静默变样。
 * (`core/atlas.ts` 的解析器是给编辑器和导出器用的,只留它们关心的字段;版本转换也不该依赖 `core/`。)
 */

export interface AtlasConversion {
  /** 转换后的文本;`changed` 为 false 时就是原文 */
  readonly text: string
  /** 改没改:本来就是旧写法的不动 */
  readonly changed: boolean
  readonly issues: readonly ConversionIssue[]
}

interface Entry {
  readonly key: string
  readonly values: readonly string[]
}

interface Block {
  readonly name: string
  readonly entries: Entry[]
}

interface Page extends Block {
  readonly regions: Block[]
}

/** 两种写法通用:空行分页;没有冒号的行是名字(页的第一行是贴图文件名,之后是区域名);`键: 值, 值` 归到它上面最近的名字 */
function parse(text: string): Page[] {
  const pages: Page[] = []
  let page: Page | null = null
  let region: Block | null = null
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (line === '') {
      page = null
      region = null
      continue
    }
    const colon = line.indexOf(':')
    if (colon < 0) {
      if (page === null) {
        page = { name: line, entries: [], regions: [] }
        pages.push(page)
      } else {
        region = { name: line, entries: [] }
        page.regions.push(region)
      }
      continue
    }
    if (page === null) continue // 名字之前的键值,没有归属
    const entry: Entry = { key: line.slice(0, colon).trim(), values: line.slice(colon + 1).split(',').map((v) => v.trim()) }
    ;(region ?? page).entries.push(entry)
  }
  return pages
}

/** 图集每一页的贴图文件名(相对图集所在的目录),按出现的顺序。两种写法通用 */
export function atlasPageNames(text: string): string[] {
  return parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).map((page) => page.name)
}

const valuesOf = (block: Block, key: string): readonly string[] | undefined => block.entries.find((e) => e.key === key)?.values

/** 旧写法的页里有位置的键 */
const LEGACY_PAGE_KEYS = new Set(['size', 'format', 'filter', 'repeat'])
/** 新写法的区域里,旧写法有位置的键 */
const REGION_KEYS = new Set(['bounds', 'offsets', 'rotate', 'index', 'split', 'pad'])

/**
 * 是不是 4.0 起的新写法。旧写法的区域一定有 `xy`;新写法的有 `bounds`,或者页上带着旧写法里没有的键。
 * 两样都没有(没有区域的空图集)按旧写法算,不动。
 */
function isModern(pages: readonly Page[]): boolean {
  const regions = pages.flatMap((p) => p.regions)
  if (regions.some((r) => valuesOf(r, 'xy') !== undefined)) return false
  return regions.some((r) => valuesOf(r, 'bounds') !== undefined) || pages.some((p) => p.entries.some((e) => !LEGACY_PAGE_KEYS.has(e.key)))
}

/** 新写法的 rotate:`true` / `false` 或角度。旧写法 3.8 的运行时也认角度(实测 180 / 270),90 写成它自己导出时的 `true` */
function legacyRotate(values: readonly string[] | undefined): string {
  const value = values?.[0]
  if (value === undefined || value === 'false' || Number(value) === 0) return 'false'
  if (value === 'true' || Number(value) === 90) return 'true'
  return value
}

/** 降级:新写法的图集改成 3.8 读得了的旧写法。本来就是旧写法的原样返回 */
export function downgradeAtlas(source: string): AtlasConversion {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const pages = parse(text)
  if (!isModern(pages)) return { text: source, changed: false, issues: [] }

  const issues = new IssueCollector()
  const lines: string[] = []
  for (const page of pages) {
    // 旧写法每一页前面有一个空行(3.8 自己导出的就是这样)
    lines.push('', page.name)
    const size = valuesOf(page, 'size')
    if (size !== undefined) lines.push(`size: ${size.join(',')}`)
    else issues.add('approximated', `atlas.${page.name}`, '这一页没有写 size,旧写法里也只好不写 —— 3.8 的运行时要自己从贴图量尺寸')
    lines.push(`format: ${(valuesOf(page, 'format') ?? ['RGBA8888']).join(',')}`)
    lines.push(`filter: ${(valuesOf(page, 'filter') ?? ['Nearest', 'Nearest']).join(',')}`)
    lines.push(`repeat: ${(valuesOf(page, 'repeat') ?? ['none']).join(',')}`)
    for (const entry of page.entries) {
      if (LEGACY_PAGE_KEYS.has(entry.key)) continue
      if (entry.key === 'pma') {
        if (entry.values[0] === 'true') {
          issues.add('info', `atlas.${page.name}`, '3.8 的图集写法里没有 pma(贴图是不是预乘 alpha)这一项,已去掉 —— 贴图本身没动,3.8 里是不是预乘由运行时的材质设置决定')
        }
      } else if (entry.key === 'scale') {
        issues.add('info', `atlas.${page.name}`, `3.8 的图集写法里没有 scale(打包时的缩放,${entry.values.join(',')})这一项,已去掉 —— 只是记录,不影响显示`)
      } else {
        issues.loss(`atlas.${page.name}`, `页上的「${entry.key}」3.8 的图集写法里没有位置,已丢弃`)
      }
    }

    for (const region of page.regions) {
      const bounds = valuesOf(region, 'bounds') ?? []
      const [x = '0', y = '0', width = '0', height = '0'] = bounds
      // 没写 offsets = 没裁过:原始尺寸就是区域尺寸,偏移 0
      const [offsetX = '0', offsetY = '0', originalWidth = width, originalHeight = height] = valuesOf(region, 'offsets') ?? []
      const split = valuesOf(region, 'split')
      const pad = valuesOf(region, 'pad')
      lines.push(
        region.name,
        `  rotate: ${legacyRotate(valuesOf(region, 'rotate'))}`,
        `  xy: ${x}, ${y}`,
        `  size: ${width}, ${height}`,
        // 九宫格的两行在 size 和 orig 之间
        ...(split === undefined ? [] : [`  split: ${split.join(', ')}`]),
        ...(pad === undefined ? [] : [`  pad: ${pad.join(', ')}`]),
        `  orig: ${originalWidth}, ${originalHeight}`,
        `  offset: ${offsetX}, ${offsetY}`,
        `  index: ${valuesOf(region, 'index')?.[0] ?? '-1'}`,
      )
      for (const entry of region.entries) {
        if (!REGION_KEYS.has(entry.key)) issues.loss(`atlas.${region.name}`, `区域上的「${entry.key}」3.8 的图集写法里没有位置,已丢弃`)
      }
    }
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  return { text: lines.join(eol) + eol, changed: true, issues: issues.all }
}
