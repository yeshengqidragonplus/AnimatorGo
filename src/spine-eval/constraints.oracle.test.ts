import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { readSkeletonPart, type SkeletonPart } from '../spine-format/binary/readSkeleton.ts'
import { bakeConstraints, unwrapRotations } from '../spine-convert/prepare.ts'
import { IssueCollector } from '../spine-convert/types.ts'
import { constrainedPoseAt, constrainedSetup, unsupportedPaths } from './constraints.ts'
import { poseAt, setupPose, withCurveSegments, type Affine } from './pose.ts'

/**
 * 约束求解器(constraints.ts)和约束烘焙(spine-convert/prepare.ts)对照 **Spine 运行时的输出**。
 *
 * 标准答案在 `res/spine-oracle/`:tools/spine-oracle 调用户自己工程里的 spine-csharp,把骨架在各时刻每根骨骼的世界矩阵导出来
 * (只当黑盒答案用;求解器是自己推导自己写的)。res/ 不进版本库、骨架也在本机的游戏工程里,所以这个测试只在有数据的机器上跑。
 * `res/spine-oracle/` 是 MergeCooking2 的 78 个带约束的骨架(3.8);`res/spine-oracle-extra/` 是别的工程里逼出过规则的十几个
 * (4.x 的非默认继承 / 负的缩放 mix / 长度为 0 的 IK,3.8 的 path 负间距 …)。开发时拿全盘 771 个 3.8 骨架、493 个 4.x 骨架跑过同样的比对。
 *
 * 比的时候:
 * - 运行时的贝塞尔是折线近似(每段曲线 10 截),这里也切到折线(`withCurveSegments(10)`)—— 导出时用的是精确的曲线
 * - 标准答案的时刻是 float32,文件里的关键帧时刻也是:折回 float32 再比
 * - 没启用的骨骼(皮肤专属、当前皮肤里没有)运行时不更新,不比
 * - 求解器那一条**每根骨骼都比**(继承模式不是默认的也按 Spine 的规则算)。烘焙那一条不比「继承模式不是默认 / 只继承位置」的骨骼及其后代 ——
 *   引擎的节点表达不了,烘完的骨架是按完整继承摆的(导出器报 approximated);约束依赖这种骨骼的骨架整个不比(烘焙跟着引擎里的位置解)
 */

const DIRS = ['res/spine-oracle', 'res/spine-oracle-extra']

interface Entry { source: string; skin: string | null; dump: string; dir: string }
interface Dump {
  bones: string[]
  active: number[]
  setup: number[][]
  animations: { name: string; samples: { time: number; pose: number[][] }[] }[]
}

const index: Entry[] = DIRS.flatMap((dir) => (existsSync(`${dir}/index.json`)
  ? (JSON.parse(readFileSync(`${dir}/index.json`, 'utf8')) as Entry[]).map((e) => ({ ...e, dir })).filter((e) => existsSync(e.source) && existsSync(`${dir}/${e.dump}`))
  : []))

const onGrid = (t: number): boolean => Math.abs(t * 30 - Math.round(t * 30)) < 1e-3

/** 继承模式不是「默认 / 只继承位置」的骨骼,连同它们的后代 */
function exoticBones(part: SkeletonPart): boolean[] {
  const exotic: boolean[] = []
  part.bones.forEach((b, i) => { exotic[i] = b.transformMode >= 2 || (b.parent >= 0 && exotic[b.parent]!) })
  return exotic
}

/** 有没有约束依赖(受约束的骨骼 / 目标 / 路径所在的骨骼)非默认继承的骨骼 */
function constraintsTouchExotic(part: SkeletonPart): boolean {
  const exotic = exoticBones(part)
  return part.ik.some((c) => [...c.bones, c.target].some((b) => exotic[b]))
    || part.transform.some((c) => [...c.bones, c.target].some((b) => exotic[b]))
    || part.path.some((c) => [...c.bones, part.slots[c.target]!.bone].some((b) => exotic[b]))
}

/** 一个骨架和标准答案最多差多少像素(位置;线性部分按 100 像素长折算),以及差在哪。`skipExotic`:非默认继承的骨骼及其后代不比 */
function worstAgainst(
  entry: Entry,
  skipExotic: boolean,
  evaluate: (part: SkeletonPart, skin: string | undefined) => { setup: Affine[]; at: (animation: string, time: number) => Affine[] | null; wants: (time: number) => boolean } | null,
): { worst: number; where: string } {
  const dump = JSON.parse(readFileSync(`${entry.dir}/${entry.dump}`, 'utf8')) as Dump
  const part = readSkeletonPart(new Uint8Array(readFileSync(entry.source)))
  const exotic = skipExotic ? exoticBones(part) : []
  const run = evaluate(part, entry.skin ?? undefined)
  let worst = 0
  let where = ''
  if (run === null) return { worst, where }
  const check = (ours: readonly Affine[], truth: number[][], label: string) => {
    truth.forEach((r, i) => {
      if (exotic[i] || dump.active[i] === 0 || r.some((v) => v === null)) return
      const o = ours[i]!
      const d = Math.max(
        Math.hypot(o.x - r[4]!, o.y - r[5]!),
        Math.max(Math.abs(o.a - r[0]!), Math.abs(o.b - r[1]!), Math.abs(o.c - r[2]!), Math.abs(o.d - r[3]!)) * 100,
      )
      if (d > worst) { worst = d; where = `${entry.dump} ${label} ${dump.bones[i]}` }
    })
  }
  check(run.setup, dump.setup, 'setup')
  for (const a of dump.animations) {
    for (const s of a.samples) {
      const time = Math.fround(s.time)
      if (!run.wants(time)) continue
      const ours = run.at(a.name, time)
      if (ours !== null) check(ours, s.pose, `${a.name}@${s.time.toFixed(3)}`)
    }
  }
  return { worst, where }
}

describe.skipIf(index.length === 0)('约束 vs Spine 运行时的输出(res/spine-oracle,本机才有)', () => {
  it('⭐ 求解器:setup 和每条动画各时刻,每根骨骼(非默认继承的也算)的世界矩阵与运行时一致(0.5 像素)', () => {
    let checked = 0
    for (const entry of index) {
      const { worst, where } = withCurveSegments(10, () => worstAgainst(entry, false, (part, skin) => {
        // 没做的 path 模式(非匀速 / 间距按固定值 / 方向取 chain)导出时报有损,这里不比
        if (unsupportedPaths(part).length > 0) return null
        checked++
        return {
          setup: constrainedSetup(part, skin),
          at: (name, time) => { const a = part.animations.find((x) => x.name === name); return a === undefined ? null : constrainedPoseAt(part, a, time, skin) },
          wants: () => true,
        }
      }))
      expect(worst, where).toBeLessThan(0.5)
    }
    expect(checked).toBeGreaterThan(0)
  }, 600_000)

  it('⭐ 烘成关键帧之后按普通骨骼动画求值(引擎里就是这么播的):整帧时刻与运行时一致(1 像素)', () => {
    let checked = 0
    for (const entry of index) {
      const { worst, where } = withCurveSegments(10, () => worstAgainst(entry, true, (part, skin) => {
        if (unsupportedPaths(part).length > 0) return null
        // 约束依赖非默认继承的骨骼:烘焙是跟着引擎里(按完整继承摆)的位置解的,本来就和 Spine 不一样,导出时报了
        if (constraintsTouchExotic(part)) return null
        checked++
        const baked = bakeConstraints(unwrapRotations(part, new IssueCollector()), new IssueCollector(), skin)
        expect(baked.ik.length + baked.transform.length + baked.path.length).toBe(0)
        return {
          setup: setupPose(baked),
          at: (name, time) => { const a = baked.animations.find((x) => x.name === name); return a === undefined ? null : poseAt(baked, a, time) },
          // 烘出来的键在整帧上;两帧之间是线性插值,和约束的真实轨迹本来就不一样(腿伸直那一瞬 IK 的角度变得很快)
          wants: onGrid,
        }
      }))
      expect(worst, where).toBeLessThan(1)
    }
    expect(checked).toBeGreaterThan(0)
  }, 900_000)
})
