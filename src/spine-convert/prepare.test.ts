import { describe, expect, it } from 'vitest'
import { fromJson } from '../spine-format/json/fromJson.ts'
import type { SkeletonPart } from '../spine-format/binary/readSkeleton.ts'
import { constrainedPoseAt, constrainedSetup } from '../spine-eval/constraints.ts'
import { localsAt, poseAt, setupPose, type Affine } from '../spine-eval/pose.ts'
import { BAKE_FPS, prepareForEngine } from './prepare.ts'
import { IssueCollector } from './types.ts'

/**
 * 导出前的两件事(prepare.ts):3.8 的旋转展开成连续角度、约束烘成关键帧。
 *
 * 这里用合成骨架验「烘完的骨架按普通骨骼动画求值 = 带约束求值」和各种边角(阶梯、子骨骼排在父骨骼前面、改挂);
 * 求解器本身对不对由 spine-eval/constraints.oracle.test.ts 拿 Spine 运行时的输出验。
 */

type Json = Record<string, unknown>

const skeleton = (version: '3.8.99' | '4.1.24', extra: Json): SkeletonPart =>
  fromJson({ skeleton: { hash: 'synth', spine: version, images: './', audio: '' }, slots: [], skins: [{ name: 'default', attachments: {} }], ...extra })

const prepare = (part: SkeletonPart) => {
  const issues = new IssueCollector()
  const baked = prepareForEngine(part, issues)
  return { baked, issues: issues.all.map((i) => `${i.level}:${i.path}`) }
}

const gap = (p: Affine, q: Affine): number =>
  Math.max(Math.hypot(p.x - q.x, p.y - q.y), Math.max(Math.abs(p.a - q.a), Math.abs(p.b - q.b), Math.abs(p.c - q.c), Math.abs(p.d - q.d)) * 100)

/** 烘完的骨架(普通骨骼动画)和带约束求值,在 setup 和每条动画的每个 30 fps 时刻上每根骨骼的世界矩阵差多少(像素;线性部分按 100 像素长折算) */
function worstGap(raw: SkeletonPart, baked: SkeletonPart, between = false): number {
  let worst = 0
  const compare = (ours: readonly Affine[], truth: readonly Affine[]) => ours.forEach((m, i) => { worst = Math.max(worst, gap(m, truth[i]!)) })
  compare(setupPose(baked), constrainedSetup(raw))
  raw.animations.forEach((animation, index) => {
    let end = 0
    for (const t of animation.timelines) for (const f of t.frames) end = Math.max(end, Number(f['time'] ?? 0))
    for (let k = 0; k / BAKE_FPS <= end + 1e-9; k++) {
      const t = Math.fround(k / BAKE_FPS) + (between ? 0.5 / BAKE_FPS : 0)
      if (t > end) break
      compare(poseAt(baked, baked.animations[index]!, t), constrainedPoseAt(raw, animation, t))
    }
  })
  return worst
}

describe('3.8 的旋转走最短路径 → 关键帧改写成连续的角度', () => {
  const bones = [{ name: 'root' }, { name: 'arm', parent: 'root', length: 100 }]
  const keys = (field: 'angle' | 'value') => ({ spin: { bones: { arm: { rotate: [{ time: 0, [field]: 170 }, { time: 1, [field]: -170 }, { time: 2, [field]: 100 }] } } } })

  it('相邻两帧差到 180° 以上的:改成 Spine 实际转过的角度(170 → −170 是转 20°,不是倒转 340°)', () => {
    const raw = skeleton('3.8.99', { bones, animations: keys('angle') })
    const { baked, issues } = prepare(raw)
    const rotate = baked.animations[0]!.timelines.find((t) => t.kind === 'rotate')!
    expect(rotate.frames.map((f) => f['value'])).toEqual([170, 190, 100])
    expect(issues).toContain('info:rotation')
    // 求值结果不变:3.8 的求值本来就走最短路径,改写只是让「直接插值」的引擎得到同样的结果
    for (const t of [0, 0.25, 0.5, 1, 1.4, 2]) {
      const before = localsAt(raw, raw.animations[0]!, t)[1]!.rotation
      const after = localsAt(baked, baked.animations[0]!, t)[1]!.rotation
      expect(Math.abs(((after - before + 540) % 360) - 180), `t=${t}`).toBeLessThan(1e-9)
    }
    // 中点:20° 的一半
    expect(localsAt(baked, baked.animations[0]!, 0.5)[1]!.rotation).toBeCloseTo(180, 9)
  })

  it('4.x 不折,原样不动', () => {
    const raw = skeleton('4.1.24', { bones, animations: keys('value') })
    const { baked, issues } = prepare(raw)
    expect(baked).toBe(raw)
    expect(issues).toEqual([])
  })

  it('做过一遍的骨架再做一遍是空操作(导出器拿到已经处理过的骨架不会再动它)', () => {
    const { baked } = prepare(skeleton('3.8.99', { bones, animations: keys('angle') }))
    const again = prepare(baked)
    expect(again.baked).toBe(baked)
    expect(again.issues).toEqual([])
  })
})

describe.each(['3.8.99', '4.1.24'] as const)('约束烘成关键帧(%s)', (version) => {
  const is38 = version === '3.8.99'
  const angle = is38 ? 'angle' : 'value'
  /** 只开旋转的 transform 约束 */
  const rotateOnly = is38 ? { rotateMix: 1, translateMix: 0, scaleMix: 0, shearMix: 0 } : { mixRotate: 1, mixX: 0, mixY: 0, mixScaleX: 0, mixScaleY: 0, mixShearY: 0 }

  it('IK:目标动,骨骼跟着转 —— 烘完没有约束了,普通骨骼动画求值和带约束求值一致;报 approximated', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'arm', parent: 'root', length: 100 }, { name: 'hand', parent: 'arm', x: 100, length: 20 }, { name: 'target', parent: 'root', x: 100 }],
      ik: [{ name: 'reach', bones: ['arm'], target: 'target' }],
      animations: { wave: { bones: { target: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: -100, y: 100 }, { time: 2, x: -200, y: 0 }] } } } },
    })
    const { baked, issues } = prepare(raw)
    expect(baked.ik.length + baked.transform.length + baked.path.length).toBe(0)
    expect(issues).toEqual(['approximated:ik.reach'])
    // 只烘被约束改了的那一组通道:arm 只多了旋转,别的骨骼的时间轴原样留着
    const timelines = baked.animations[0]!.timelines.map((t) => `${t.kind}:${baked.bones[t.owner]!.name}`)
    expect(timelines.sort()).toEqual(['rotate:arm', 'translate:target'])
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    // 两帧之间:线性插值和真实的弧线差不到半个像素(手在 100 像素远的地方)
    expect(worstGap(raw, baked, true)).toBeLessThan(0.5)
    // 中间的姿势:目标在 (0, 100),骨骼朝上
    const arm = poseAt(baked, baked.animations[0]!, 1)[1]!
    expect(Math.atan2(arm.c, arm.a) * 180 / Math.PI).toBeCloseTo(90, 3)
  })

  it('阶梯:目标是跳过去的,烘出来的键也是跳的(不抹成一帧的过渡)', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'arm', parent: 'root', length: 100 }, { name: 'target', parent: 'root', x: 100 }],
      ik: [{ name: 'reach', bones: ['arm'], target: 'target' }],
      animations: { snap: { bones: { target: { translate: [{ time: 0, x: 0, y: 0, curve: 'stepped' }, { time: 0.5, x: -100, y: 100, curve: 'stepped' }, { time: 1, x: -200, y: 0 }] } } } },
    })
    const { baked } = prepare(raw)
    const animation = baked.animations[0]!
    const rotate = animation.timelines.find((t) => t.kind === 'rotate' && baked.bones[t.owner]!.name === 'arm')!
    expect(rotate.frames.filter((f) => f['curve'] === 'stepped').length).toBe(2)
    const facing = (t: number) => { const m = poseAt(baked, animation, t)[1]!; return Math.atan2(m.c, m.a) * 180 / Math.PI }
    // 跳之前的一瞬还停在原来的方向上,到点就过去
    expect(facing(0.4999)).toBeCloseTo(0, 3)
    expect(facing(0.5)).toBeCloseTo(90, 3)
    expect(facing(0.9999)).toBeCloseTo(90, 3)
    expect(Math.abs(facing(1))).toBeCloseTo(180, 3)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    expect(worstGap(raw, baked, true)).toBeLessThan(0.01)
  })

  it('世界空间的约束、子骨骼排在父骨骼前面:父骨骼后摆,子骨骼的世界矩阵留在原地 —— 局部值要由最终的世界矩阵反解', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'upper', parent: 'root', x: 50, length: 50 },
        { name: 'lower', parent: 'upper', x: 50, length: 50 },
        { name: 'tip', parent: 'lower', x: 50 },
        { name: 'target', parent: 'root', y: 100, rotation: 90 },
      ],
      transform: [{ name: 'follow', bones: ['lower', 'upper'], target: 'target', ...rotateOnly }],
      animations: { turn: { bones: { target: { rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: -120 }] } } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues).toEqual(['approximated:transform.follow'])
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    // 带约束求值里:lower 先被转到朝上(那时 upper 还朝右),upper 随后也转到朝上 —— lower 的位置留在 (100, 0),没跟着 upper 转上去
    const truth = constrainedSetup(raw)
    expect(truth[2]!.x).toBeCloseTo(100, 6)
    expect(truth[2]!.y).toBeCloseTo(0, 6)
    const ours = setupPose(baked)
    expect(ours[2]!.x).toBeCloseTo(100, 4)
    expect(ours[2]!.y).toBeCloseTo(0, 4)
    // 没受约束的子骨骼跟着它的父骨骼
    expect(gap(ours[3]!, truth[3]!)).toBeLessThan(0.01)
  })

  it('改挂:父骨骼缩放不均匀,世界空间里转出来的姿势留在它下面要靠斜切 —— 改挂到缩放均匀的祖先下面,不带斜切', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'squash', parent: 'root', scaleX: 2 },
        { name: 'blade', parent: 'squash', x: 10, length: 50 },
        { name: 'edge', parent: 'blade', x: 50 },
        { name: 'target', parent: 'root', rotation: 45 },
      ],
      transform: [{ name: 'aim', bones: ['blade'], target: 'target', ...rotateOnly }],
      animations: { swing: { bones: { target: { rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: 60 }] }, squash: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 30, y: 0 }] } } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues.sort()).toEqual(['approximated:transform.aim', 'info:bone.blade'])
    const blade = baked.bones[2]!
    expect(baked.bones[blade.parent]!.name).toBe('root')
    expect(blade.shearX).toBe(0)
    expect(blade.shearY).toBe(0)
    expect(blade.rotation).toBeCloseTo(45, 4)
    expect(blade.scaleX).toBeCloseTo(2, 4)
    expect(baked.animations[0]!.timelines.some((t) => t.kind === 'shear')).toBe(false)
    // 世界姿势不变(含它下面没受约束的骨骼;父骨骼的位移也烘进去了)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    expect(worstGap(raw, baked, true)).toBeLessThan(0.05)
  })

  it('烘出了动作的通道每条动画都有键 —— 停在 setup 上的那条也写(Cocos 换剪辑不回 setup,没键的属性会留着上一条动画的值)', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'arm', parent: 'root', length: 100 }, { name: 'target', parent: 'root', x: 100 }, { name: 'other', parent: 'root' }],
      ik: [{ name: 'reach', bones: ['arm'], target: 'target' }],
      animations: {
        wave: { bones: { target: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: -100, y: 100 }] } } },
        still: { bones: { other: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 10, y: 0 }] } } },
      },
    })
    const { baked } = prepare(raw)
    const armRotate = (name: string) => baked.animations.find((a) => a.name === name)!.timelines.filter((t) => t.kind === 'rotate' && baked.bones[t.owner]!.name === 'arm')
    expect(armRotate('wave').length).toBe(1)
    // still 里目标没动,arm 停在 setup 上:照样有一条旋转时间轴,值是 0(相对 setup)
    expect(armRotate('still').length).toBe(1)
    expect(armRotate('still')[0]!.frames.every((f) => Math.abs(Number(f['value'])) < 1e-6)).toBe(true)
    // 约束没碰的通道不多写
    expect(baked.animations.find((a) => a.name === 'still')!.timelines.some((t) => t.kind !== 'rotate' && baked.bones[t.owner]!.name === 'arm')).toBe(false)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
  })

  it('皮肤专属的约束:按初始皮肤决定 —— 皮肤里列了它才生效;没列的不烘,报 info', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'arm', parent: 'root', length: 100 }, { name: 'target', parent: 'root', y: 100 }],
      ik: [{ name: 'reach', bones: ['arm'], target: 'target', skin: true }],
      skins: [{ name: 'default', attachments: {} }, { name: 'armed', ik: ['reach'], attachments: {} }, { name: 'plain', attachments: {} }],
      animations: {},
    })
    const run = (skin?: string) => {
      const issues = new IssueCollector()
      const baked = prepareForEngine(raw, issues, skin === undefined ? {} : { skin })
      return { baked, issues: issues.all.map((i) => `${i.level}:${i.path}`) }
    }
    const off = run('plain')
    expect(off.issues).toEqual(['info:ik.reach'])
    expect(off.baked.bones[1]!.rotation).toBe(0)
    expect(off.baked.ik.length).toBe(0)

    const on = run('armed')
    expect(on.issues).toEqual(['approximated:ik.reach'])
    expect(on.baked.bones[1]!.rotation).toBeCloseTo(90, 4)

    // 不指定:默认皮肤是空的,初始皮肤取第一套具名皮肤(和三个导出器同一条规则)
    expect(run().issues).toEqual(['approximated:ik.reach'])
  })

  it('约束的目标挂在「不继承旋转」的骨骼下面:求解器按 Spine 的规则算,烘焙跟着引擎里(按完整继承摆)的位置解 —— 两者不同,报出来', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'body', parent: 'root', rotation: 90 },
        // 盘子不跟着身体转;把手在盘子的右边
        { name: 'plate', parent: 'body', x: 100, transform: 'noRotationOrReflection' },
        { name: 'handle', parent: 'plate', x: 50 },
        { name: 'arm', parent: 'root', length: 80 },
      ],
      ik: [{ name: 'hold', bones: ['arm'], target: 'handle' }],
      animations: {},
    })
    const degrees = (m: Affine) => (Math.atan2(m.c, m.a) * 180) / Math.PI
    // Spine:盘子在 (0, 100)、没转,把手在 (50, 100),胳膊指向它
    const spine = constrainedSetup(raw)
    expect(spine[3]!.x).toBeCloseTo(50, 6)
    expect(spine[3]!.y).toBeCloseTo(100, 6)
    expect(degrees(spine[4]!)).toBeCloseTo((Math.atan2(100, 50) * 180) / Math.PI, 6)

    // 引擎里盘子跟着身体转了 90°,把手在 (0, 150):烘出来的胳膊指着那儿(和产物里的盘子对得上,和 Spine 不一样)
    const issues = new IssueCollector()
    const baked = prepareForEngine(raw, issues)
    const engine = setupPose(baked)
    expect(engine[3]!.x).toBeCloseTo(0, 6)
    expect(engine[3]!.y).toBeCloseTo(150, 6)
    expect(degrees(engine[4]!)).toBeCloseTo(90, 4)
    constrainedSetup(raw, undefined, { plainInherit: true }).forEach((m, i) => expect(gap(m, engine[i]!), raw.bones[i]!.name).toBeLessThan(1e-6))
    const report = issues.all.find((i) => i.path === 'ik.hold')!
    expect(report.level).toBe('approximated')
    expect(report.message).toContain('非默认继承')
  })
})
