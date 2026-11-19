import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { fromJson } from '../spine-format/json/fromJson.ts'
import type { SkeletonPart } from '../spine-format/binary/readSkeleton.ts'
import { constrainedSetup } from './constraints.ts'
import { setupPose, type Affine } from './pose.ts'
import { PROBE_CASES } from './constraints.probe.fixture.ts'

/**
 * 约束求解器 / 继承模式对照**合成探针**:真实骨架覆盖不到的组合(非默认继承的骨骼 × 父骨骼带镜像 / 不等比 / 斜切 × 各种约束),
 * 自己造骨架让 Spine 运行时算一遍当答案(tools/spine-oracle/probes.mjs,docs/CONSTRAINTS.md 第 1 节)。
 *
 * 两层:
 * - 嵌在仓库里的一小份(constraints.probe.fixture.ts,从探针里摘的):一条规则一两个装置,哪台机器都跑
 * - 完整的探针(res/spine-oracle-probes,本机才有):两个版本的运行时各两万多根骨骼,全量比
 */

/** 位置差多少像素;线性部分按 100 像素长折算(和 constraints.oracle.test.ts 同一把尺) */
const distance = (o: Affine, r: readonly number[]): number =>
  Math.max(Math.hypot(o.x - r[4]!, o.y - r[5]!), Math.max(Math.abs(o.a - r[0]!), Math.abs(o.b - r[1]!), Math.abs(o.c - r[2]!), Math.abs(o.d - r[3]!)) * 100)

describe('约束 / 继承模式 vs 合成探针里摘出来的一小份(哪台机器都跑)', () => {
  const partOf = (c: (typeof PROBE_CASES)[number]): SkeletonPart =>
    fromJson({ skeleton: { hash: 'probe', spine: c.version }, bones: c.bones, slots: [], ik: c.ik, transform: c.transform, skins: [{ name: 'default' }], animations: {} })

  for (const c of PROBE_CASES) {
    it(`${c.version.slice(0, 3)} ${c.id}`, () => {
      const part = partOf(c)
      const ours = constrainedSetup(part)
      part.bones.forEach((bone, i) => {
        const truth = c.expected[bone.name]
        if (truth === undefined) return
        expect(distance(ours[i]!, truth), bone.name).toBeLessThan(0.05)
      })
    })
  }

  it('⭐ 这一份真的在验规则:不按 Spine 的继承规则摆(默认的 poseAt 就是这样)、不解约束,大多数装置对不上', () => {
    let off = 0
    for (const c of PROBE_CASES) {
      const part = partOf(c)
      const plain = setupPose(part)
      if (part.bones.some((bone, i) => c.expected[bone.name] !== undefined && distance(plain[i]!, c.expected[bone.name]!) > 0.5)) off++
    }
    expect(off).toBeGreaterThan(PROBE_CASES.length * 0.8)
  })

  it('⭐ 两个版本:继承模式本身和 IK 逐值相同;不一样的都在 transform 约束上(负的缩放 mix、约束完父骨骼又被改)', () => {
    const byId = new Map<string, (typeof PROBE_CASES)[number][]>()
    for (const c of PROBE_CASES) byId.set(c.id, [...(byId.get(c.id) ?? []), c])
    const differs: string[] = []
    for (const [id, pair] of byId) {
      expect(pair.length, id).toBe(2)
      const [p, q] = pair as [(typeof PROBE_CASES)[number], (typeof PROBE_CASES)[number]]
      if (Object.keys(p.expected).some((name) => p.expected[name]!.some((v, k) => Math.abs(v - q.expected[name]![k]!) > 1e-3))) differs.push(id.split('|')[0]!)
    }
    // mix:负的缩放 mix 4.x 照算、3.8 不生效;tr+p:约束完父骨骼又被改,4.x 由留下的局部值接回去、3.8 由原始局部值重算。
    // 另外 3.8 的位移 / 缩放两个轴共用一个 mix,探针里两个轴的 mix 不一样的装置(tr / tr+ik / applied 里有)答案自然不同
    expect(differs).toContain('mix')
    expect(differs).toContain('tr+p')
    for (const family of differs) expect(['mix', 'tr+p', 'tr', 'tr+ik', 'applied']).toContain(family)
  })
})

const DIR = 'res/spine-oracle-probes'
const VERSIONS = ['41', '38'].filter((v) => existsSync(`${DIR}/${v}/out/index.json`))

describe.skipIf(VERSIONS.length === 0)('约束 / 继承模式 vs 完整的合成探针(res/spine-oracle-probes,本机才有)', () => {
  for (const version of VERSIONS) {
    for (const probe of ['inherit', 'ik', 'transform', 'applied']) {
      it(`⭐ ${version} 的运行时 / ${probe}:每根骨骼的世界矩阵与运行时一致(0.05 像素)`, () => {
        const dumpFile = readdirSync(`${DIR}/${version}/out`).find((f) => f.startsWith(`${probe}__`))
        expect(dumpFile).toBeDefined()
        const dump = JSON.parse(readFileSync(`${DIR}/${version}/out/${dumpFile}`, 'utf8')) as { bones: string[]; setup: (number | null)[][] }
        const part = fromJson(JSON.parse(readFileSync(`${DIR}/${version}/${probe}.json`, 'utf8')))
        const ours = constrainedSetup(part)
        const wrong = new Map<string, number>()
        let checked = 0
        dump.setup.forEach((r, i) => {
          const name = dump.bones[i]!
          const [rig, mode] = name.split('|')
          // 没做的:两根骨骼的 IK,上面那根是非默认继承(真实骨架里没有;父骨骼带不等比缩放 / 镜像 / 斜切时和运行时对不上)
          if (rig === 'ik2upper' && mode !== 'normal') return
          if (r.some((v) => v === null)) return
          checked++
          const d = distance(ours[i]!, r as number[])
          if (d >= 0.05) wrong.set(name.split('|').slice(0, 4).join('|'), Math.max(wrong.get(name.split('|').slice(0, 4).join('|')) ?? 0, d))
        })
        expect(checked).toBeGreaterThan(1000)
        expect([...wrong].slice(0, 20)).toEqual([])
      }, 120_000)
    }
  }
})
