// 从合成探针(probes.mjs 生成、Program.cs 导出过的目录)里摘一小份出来,写成测试里嵌着的数据 ——
// res/ 不进版本库,没有探针数据的机器上 src/spine-eval/constraints.probe.test.ts 靠这一份验规则。
//
// 用法:node tools/spine-oracle/probeFixture.mjs res/spine-oracle-probes src/spine-eval/constraints.probe.fixture.ts
// 每个装置连同它的祖先骨骼、约束一起摘,答案是运行时导出的 setup 姿势(每根骨骼 a b c d worldX worldY,留 5 位小数)。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [dir, outFile] = process.argv.slice(2)
if (dir === undefined || outFile === undefined) {
  console.error('用法:node tools/spine-oracle/probeFixture.mjs <探针目录> <输出的 .ts>')
  process.exit(2)
}

/** 摘哪些:探针名 → 装置(骨骼名的前五段)。一条规则挑一两个,挑的都是「不照这条规则做就明显对不上」的 */
const PICKS = {
  inherit: [
    // 三种继承的世界矩阵:父骨骼带镜像、祖父不等比(两轴不垂直),自己带缩放和斜切
    'inherit|noRotationOrReflection|flipX+|sheared|0',
    'inherit|noScale|flipY+|sheared|0',
    'inherit|noScaleOrReflection|flipY+|sheared|0',
    // 父骨骼缩没了
    'inherit|noRotationOrReflection|sx0|plain|0',
    'inherit|noScale|both0|plain|0',
  ],
  ik: [
    // 不继承旋转的骨骼,父骨骼带镜像:骨骼原点取的不是真正的世界位置
    'ik1|noRotationOrReflection|flip|none-1-plain|0',
    // 不继承缩放的骨骼:拉伸时在世界里量距离
    'ik1|noScale|non|stretch-1-plain|0',
    'ik1|noScaleOrReflection|shr|stretchUniform-0.6-plain|0',
    // scaleX 是负数的骨骼不拉
    'ik1|normal|rot|stretch-1-neg|0',
    // 前臂的原点落在上臂的原点上:退化成一根骨骼的 IK,前臂的旋转归零
    'ik2zero|normal|rot|zero-0.5-plain-0-pos|0',
    'ik2zero|normal|non|tiny-1-stretch-50-neg|1',
    // 前臂长度是 0
    'ik2nolen|normal|non|pos|1',
  ],
  transform: [
    'tr|noRotationOrReflection|non|all-plain|0',
    'tr|noScale|flip|allRel-plain|0',
    // 约束完父骨骼又被改:4.x 由留下的局部值接回去(带斜切的接回去变了),3.8 由原始局部值重算 —— 两个版本的答案不一样
    'tr+p|normal|non|rot-plain|0',
    'tr+p|noRotationOrReflection|rot|pos-plain|0',
    'tr+p|normal|rot|pos-neg|0',
    // 约束完再做 IK:IK 读的是留下的局部值
    'tr+ik|onlyTranslation|rot|rot-plain|0',
    'tr+ik|noRotationOrReflection|non|pos-plain|1',
    // 负的缩放 mix:4.x 照算,3.8 不生效
    'mix|absolute|rot|sx-neg-plain|0',
    'mix|absolute|non|sy-neg-plain|0',
    // relative 的位移加的是目标的世界位置
    'mix|relative|non|x-pos-plain|0',
    // 斜切的 mix 是负数:不生效
    'mix|absolute|rot|shear-neg-plain|0',
  ],
  applied: [
    'applied|noRotationOrReflection|rot|pos-plain|0',
    'applied|normal|flip|rot-neg|0',
    'applied|noScale|shr|scale-sheared|0',
    'applied0|normal|rot|pos-sx0|0',
  ],
}

const round = (v) => Math.round(v * 1e5) / 1e5
const cases = []
for (const version of ['41', '38']) {
  for (const [probe, ids] of Object.entries(PICKS)) {
    const skeleton = JSON.parse(readFileSync(join(dir, version, `${probe}.json`), 'utf8'))
    const dumpFile = readdirSync(join(dir, version, 'out')).find((f) => f.startsWith(`${probe}__`))
    const dump = JSON.parse(readFileSync(join(dir, version, 'out', dumpFile), 'utf8'))
    const byName = new Map(skeleton.bones.map((b) => [b.name, b]))
    const row = new Map(dump.bones.map((name, i) => [name, dump.setup[i]]))
    for (const id of ids) {
      // 装置自己的骨骼(祖父有不等比缩放的那种,父骨骼挂在另一个装置的骨骼下面)连同祖先
      const own = skeleton.bones.filter((b) => b.name.startsWith(`${id}|`))
      if (own.length === 0) throw new Error(`${probe} 里没有装置 ${id}`)
      const wanted = new Set(['root'])
      for (const b of own) for (let at = b; at !== undefined && !wanted.has(at.name); at = byName.get(at.parent)) wanted.add(at.name)
      const bones = skeleton.bones.filter((b) => wanted.has(b.name))
      const mine = (c) => c.name.startsWith(`${id}|`)
      const expected = {}
      for (const b of bones) {
        if (b.name === 'root') continue
        const r = row.get(b.name)
        if (r.some((v) => v === null)) throw new Error(`${id}:${b.name} 的答案里有 NaN`)
        expected[b.name] = r.map(round)
      }
      cases.push({ id, version: skeleton.skeleton.spine, bones, ik: (skeleton.ik ?? []).filter(mine), transform: (skeleton.transform ?? []).filter(mine), expected })
    }
  }
}

const text = `// ⚠️ 生成的文件,不要手改:node tools/spine-oracle/probeFixture.mjs res/spine-oracle-probes src/spine-eval/constraints.probe.fixture.ts
// 合成探针(tools/spine-oracle/probes.mjs)里摘出来的一小份:骨骼和约束是自己造的,expected 是 Spine 运行时算出来的 setup 姿势
// (每根骨骼 a b c d worldX worldY)。完整的探针在 res/spine-oracle-probes(本机才有)。

export interface ProbeCase {
  /** 装置的名字:<装置>|<继承模式>|<父骨骼的样子>|<变体>|<序号> */
  readonly id: string
  /** Spine 的版本(决定 JSON 怎么读、求解器走哪个版本的规则) */
  readonly version: string
  /** Spine JSON 里的写法,原样 */
  readonly bones: readonly Record<string, unknown>[]
  readonly ik: readonly Record<string, unknown>[]
  readonly transform: readonly Record<string, unknown>[]
  readonly expected: Readonly<Record<string, readonly number[]>>
}

export const PROBE_CASES: readonly ProbeCase[] = ${JSON.stringify(cases)}
`
writeFileSync(outFile, text)
console.log(`${cases.length} 个装置 → ${outFile}(${(text.length / 1024).toFixed(0)} KB)`)
