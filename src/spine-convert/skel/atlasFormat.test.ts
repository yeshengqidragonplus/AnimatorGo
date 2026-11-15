import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseAtlas } from '../../core/atlas.ts'
import { atlasPageNames, downgradeAtlas } from './atlasFormat.ts'

/**
 * 图集的版本转换:4.0 起的新写法 → 3.8 的旧写法。
 *
 * ⭐ 这里的期望输出不是凭文档写的,是拿两个版本的 Spine 运行时读出来对过的(tools/spine-oracle 的 `--atlas` 模式):
 * 本机 985 个新写法的真实图集(32999 个区域)转完,3.8 的运行时全部读得进(原文件一个都读不进),
 * 每个区域的位置、uv、裁剪偏移、原始尺寸、旋转角度、所在页的尺寸 / 格式 / 过滤 / 平铺和 4.1 的运行时读原文件的逐项相同。
 * 下面这份合成图集(180° / 270° 旋转、序号、九宫格、缺省的页属性)也是同样对过的。见 docs/SPINE-BINARY.md 第 10 节。
 */

const MODERN = [
  'edge.png',
  'size:256,256',
  'format:RGBA4444',
  'filter:MipMapLinearLinear,Linear',
  'repeat:xy',
  'pma:true',
  'plain',
  'bounds:2,2,10,20',
  'turned',
  'bounds:14,2,30,12',
  'offsets:1,2,40,20',
  'rotate:90',
  'half',
  'bounds:50,2,8,8',
  'rotate:180',
  'frame',
  'bounds:70,2,4,4',
  'index:3',
  'nine',
  'bounds:80,2,16,16',
  'split:1,2,3,4',
  'pad:5,6,7,8',
  '',
  'second.png',
  'size:64,64',
  'only',
  'bounds:0,0,64,64',
  '',
].join('\n')

const LEGACY = [
  '',
  'edge.png',
  'size: 256,256',
  'format: RGBA4444',
  'filter: MipMapLinearLinear,Linear',
  'repeat: xy',
  'plain',
  '  rotate: false',
  '  xy: 2, 2',
  '  size: 10, 20',
  '  orig: 10, 20',
  '  offset: 0, 0',
  '  index: -1',
  'turned',
  '  rotate: true',
  '  xy: 14, 2',
  '  size: 30, 12',
  '  orig: 40, 20',
  '  offset: 1, 2',
  '  index: -1',
  'half',
  '  rotate: 180',
  '  xy: 50, 2',
  '  size: 8, 8',
  '  orig: 8, 8',
  '  offset: 0, 0',
  '  index: -1',
  'frame',
  '  rotate: false',
  '  xy: 70, 2',
  '  size: 4, 4',
  '  orig: 4, 4',
  '  offset: 0, 0',
  '  index: 3',
  'nine',
  '  rotate: false',
  '  xy: 80, 2',
  '  size: 16, 16',
  '  split: 1, 2, 3, 4',
  '  pad: 5, 6, 7, 8',
  '  orig: 16, 16',
  '  offset: 0, 0',
  '  index: -1',
  '',
  // 第二页什么页属性都没写:补的是 4.x 的缺省值(4.1 的运行时读原文件就是这几个值)
  'second.png',
  'size: 64,64',
  'format: RGBA8888',
  'filter: Nearest,Nearest',
  'repeat: none',
  'only',
  '  rotate: false',
  '  xy: 0, 0',
  '  size: 64, 64',
  '  orig: 64, 64',
  '  offset: 0, 0',
  '  index: -1',
  '',
].join('\n')

/** 两份图集按本工具自己的解析器读出来是不是同一批区域(位置、尺寸、旋转、裁剪、序号)和同样的页 */
function sameRegions(a: string, b: string): void {
  const p = parseAtlas(a)
  const q = parseAtlas(b)
  expect(q.pages.map((x) => [x.name, x.width, x.height])).toEqual(p.pages.map((x) => [x.name, x.width, x.height]))
  expect([...q.regions.keys()]).toEqual([...p.regions.keys()])
  for (const [name, region] of p.regions) expect(q.regions.get(name), name).toEqual(region)
}

describe('图集:4.0 起的新写法 → 3.8 的旧写法', () => {
  it('⭐ 旧写法每一行都要有、顺序固定:缺的补缺省值,bounds / offsets 拆成 xy + size / orig + offset', () => {
    const result = downgradeAtlas(MODERN)
    expect(result.changed).toBe(true)
    expect(result.text).toBe(LEGACY)
    sameRegions(MODERN, result.text)
  })

  it('pma / scale 旧写法里没有位置(多一行读取器就错位):去掉,报 info', () => {
    const result = downgradeAtlas('a.png\nsize:8,8\nfilter:Linear,Linear\npma:true\nscale:0.5\nr\nbounds:0,0,8,8\n')
    expect(result.text).not.toMatch(/pma|scale/)
    expect(result.issues.map((i) => [i.level, i.path])).toEqual([['info', 'atlas.a.png'], ['info', 'atlas.a.png']])
    expect(result.issues[0]!.message).toContain('pma')
    expect(result.issues[1]!.message).toContain('0.5')
    // pma:false 是缺省值,去掉了也不用说
    expect(downgradeAtlas('a.png\nsize:8,8\npma:false\nr\nbounds:0,0,8,8\n').issues).toEqual([])
  })

  it('旧写法放不下的东西报 loss,不静默:区域上的自定义键、页上不认识的键', () => {
    const result = downgradeAtlas('a.png\nsize:8,8\nmystery:1\nr\nbounds:0,0,8,8\nfoo:1,2\n')
    expect(result.issues.map((i) => [i.level, i.path])).toEqual([['loss', 'atlas.a.png'], ['loss', 'atlas.r']])
    expect(result.text).not.toMatch(/mystery|foo/)
  })

  it('本来就是旧写法的不动(连同行尾、空行一个字节不改)', () => {
    const windows = LEGACY.split('\n').join('\r\n')
    for (const text of [LEGACY, windows]) {
      const result = downgradeAtlas(text)
      expect(result.changed).toBe(false)
      expect(result.text).toBe(text)
      expect(result.issues).toEqual([])
    }
  })

  it('行尾跟着原文件(Windows 上的图集多半是 CRLF);开头的 BOM 去掉', () => {
    const windows = downgradeAtlas(MODERN.split('\n').join('\r\n'))
    expect(windows.text).toBe(LEGACY.split('\n').join('\r\n'))
    expect(downgradeAtlas(`\ufeff${MODERN}`).text).toBe(LEGACY)
  })

  it('每一页的贴图文件名:两种写法都认(第二页起的贴图和骨架不同名,转换时要一并带上)', () => {
    expect(atlasPageNames(MODERN)).toEqual(['edge.png', 'second.png'])
    expect(atlasPageNames(LEGACY)).toEqual(['edge.png', 'second.png'])
    expect(atlasPageNames('')).toEqual([])
  })
})

/** 真实的新写法图集(在本机的游戏工程里,存在才跑):转完按本工具的解析器读,和原文件是同一批区域 */
const REAL = [
  // 一页,带旋转和裁剪
  'E:/UnityProject/ArrowPuzzle2/Assets/Res/Activity/BattlePass/Spine/Banner_Ship.atlas.txt',
  // 带 scale
  'E:/UnityProject/Cooking11/Cooking11/Assets/AssetsExports/ActivityEvents/DigTreasure/spine/chanzi.atlas.txt',
]

describe.skipIf(!REAL.every(existsSync))('图集:真实的新写法图集(本机才有)', () => {
  it.each(REAL)('转成旧写法之后区域一个不少、逐项相同 %s', (file) => {
    const source = readFileSync(file, 'utf-8')
    const result = downgradeAtlas(source)
    expect(result.changed).toBe(true)
    expect(result.issues.filter((i) => i.level !== 'info')).toEqual([])
    sameRegions(source, result.text)
    // 转出来的已经是旧写法,再转一遍不动
    expect(downgradeAtlas(result.text).changed).toBe(false)
  })
})
