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

})

/**
 * Spine 的骨骼可以只继承位置、不继承旋转、不继承缩放;引擎的节点只有完整继承。烘完之后这些骨骼是默认继承的普通骨骼
 * (`poseAt` 默认 = 引擎里怎么播),世界矩阵要和 Spine 里真正的那个一样 —— `constrainedSetup` / `constrainedPoseAt` 默认按 Spine 的规则算五种继承,
 * 那一套对照运行时的输出验过(constraints.oracle.test.ts / constraints.probe.test.ts)。
 */
describe.each(['3.8.99', '4.1.24'] as const)('非默认继承的骨骼烘成关键帧(%s)', (version) => {
  const is38 = version === '3.8.99'
  const angle = is38 ? 'angle' : 'value'
  const degrees = (m: Affine) => (Math.atan2(m.c, m.a) * 180) / Math.PI
  const named = (part: SkeletonPart, name: string) => part.bones.findIndex((b) => b.name === name)
  /** 这条动画里某根骨骼有哪几种时间轴 */
  const kindsOf = (part: SkeletonPart, animation: string, bone: string) =>
    part.animations.find((a) => a.name === animation)!.timelines.filter((t) => t.owner === named(part, bone)).map((t) => t.kind).sort()

  it('不继承旋转:身体转,盘子不跟着转 —— 只烘旋转,位移的时间轴(连同贝塞尔)原样留着;继承模式改成默认,报 approximated', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'body', parent: 'root' },
        { name: 'plate', parent: 'body', x: 100, transform: 'noRotationOrReflection' },
        { name: 'food', parent: 'plate', y: 20 },
      ],
      animations: {
        turn: { bones: {
          body: { rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: 90 }] },
          plate: { translate: [{ time: 0, x: 0, y: 0, curve: is38 ? [0.25, 0, 0.75, 1] : [0.25, 0, 0.75, 30, 0.25, 0, 0.75, 0] }, { time: 1, x: 30, y: 0 }] },
        } },
        still: { bones: { body: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 10, y: 0 }] } } },
      },
    })
    const { baked, issues } = prepare(raw)
    expect(issues).toEqual(['approximated:bone.plate'])
    expect(baked.bones.every((b) => b.transformMode === 0)).toBe(true)
    // 位置五种继承模式都一样(父矩阵 · 局部位置),位移的时间轴不动;父骨骼转了多少,旋转就往回烘多少
    expect(kindsOf(baked, 'turn', 'plate')).toEqual(['rotate', 'translate'])
    const translate = (part: SkeletonPart) => part.animations[0]!.timelines.find((t) => t.kind === 'translate' && t.owner === named(part, 'plate'))
    expect(translate(baked)).toBe(translate(raw))
    expect(localsAt(baked, baked.animations[0]!, 1)[named(baked, 'plate')]!.rotation).toBeCloseTo(-90, 4)
    // 世界里盘子始终没转;挂在它下面的普通骨骼跟着它
    for (const t of [0, 0.5, 1]) expect(degrees(poseAt(baked, baked.animations[0]!, t)[named(baked, 'plate')]!)).toBeCloseTo(0, 4)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    expect(worstGap(raw, baked, true)).toBeLessThan(0.01)
    // 烘出了动作的通道每条动画都写:still 里身体没转,盘子的旋转照样有一条停在 setup 上的时间轴
    expect(kindsOf(baked, 'still', 'plate')).toEqual(['rotate'])
  })

  it('只继承位置:父骨骼又转又放大,它自己的朝向和大小不变 —— 旋转和缩放往回烘', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'hand', parent: 'root', rotation: 30, scaleX: 2, scaleY: 2 },
        { name: 'badge', parent: 'hand', x: 40, rotation: 10, transform: 'onlyTranslation' },
      ],
      animations: { wave: { bones: { hand: {
        rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: 120 }],
        scale: [{ time: 0, x: 1, y: 1 }, { time: 1, x: 1.5, y: 1.5 }],
      } } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues).toEqual(['approximated:bone.badge'])
    const badge = baked.bones[2]!
    expect(badge.transformMode).toBe(0)
    // setup:手转了 30°、放大 2 倍,徽章要往回转 20°(10 − 30)、缩到 0.5
    expect(badge.rotation).toBeCloseTo(-20, 4)
    expect(badge.scaleX).toBeCloseTo(0.5, 6)
    expect(badge.scaleY).toBeCloseTo(0.5, 6)
    expect(kindsOf(baked, 'wave', 'badge')).toEqual(['rotate', 'scale'])
    // 世界里:朝向一直是自己的 10°,大小一直是 1
    for (const t of [0, 0.5, 1]) {
      const m = poseAt(baked, baked.animations[0]!, t)[2]!
      expect(degrees(m)).toBeCloseTo(10, 4)
      expect(Math.hypot(m.a, m.c)).toBeCloseTo(1, 3)
    }
    // 缩放的键按 1e-4 抽稀,父骨骼放大了 3 倍:折成 100 像素长是 0.03 像素
    expect(worstGap(raw, baked)).toBeLessThan(0.05)
  })

  it.each(['noScale', 'noScaleOrReflection'] as const)('不继承缩放(%s):父骨骼放大、翻面,它跟着转但大小不变', (mode) => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'balloon', parent: 'root', rotation: 20 },
        { name: 'label', parent: 'balloon', x: 30, rotation: 15, transform: mode },
        { name: 'flipped', parent: 'root', scaleX: -1.5, scaleY: 1.5 },
        { name: 'tag', parent: 'flipped', x: 30, rotation: 15, transform: mode },
      ],
      animations: { grow: { bones: { balloon: {
        rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: 60 }],
        scale: [{ time: 0, x: 1, y: 1 }, { time: 1, x: 3, y: 3 }],
      } } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues.sort()).toEqual(['approximated:bone.label', 'approximated:bone.tag'])
    expect(baked.bones.every((b) => b.transformMode === 0)).toBe(true)
    // 气球放大到 3 倍:标签的局部缩放烘成 1/3,旋转没变(跟着父骨骼转)
    expect(kindsOf(baked, 'grow', 'label')).toEqual(['scale'])
    const label = poseAt(baked, baked.animations[0]!, 1)[2]!
    expect(Math.hypot(label.a, label.c)).toBeCloseTo(1, 5)
    expect(degrees(label)).toBeCloseTo(20 + 60 + 15, 4)
    // 父骨骼带镜像:noScale 的 y 轴跟着翻过去,noScaleOrReflection 不翻
    const tag = setupPose(baked)[4]!
    expect(Math.sign(tag.a * tag.d - tag.b * tag.c)).toBe(mode === 'noScale' ? -1 : 1)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
  })

  it('阶梯:父骨骼是跳着转的,烘出来的键也是跳的', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'body', parent: 'root' }, { name: 'plate', parent: 'body', x: 100, transform: 'noRotationOrReflection' }],
      animations: { snap: { bones: { body: { rotate: [{ time: 0, [angle]: 0, curve: 'stepped' }, { time: 0.5, [angle]: 90, curve: 'stepped' }, { time: 1, [angle]: 45 }] } } } },
    })
    const { baked } = prepare(raw)
    const rotate = baked.animations[0]!.timelines.find((t) => t.kind === 'rotate' && t.owner === 2)!
    expect(rotate.frames.filter((f) => f['curve'] === 'stepped').length).toBe(2)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    expect(worstGap(raw, baked, true)).toBeLessThan(0.01)
  })

  it('时间上折返的贝塞尔(时间控制点出了这一段):父骨骼到段尾是跳过去的,烘出来的键也跟着跳,跳之前那一帧不歪', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'body', parent: 'root' }, { name: 'plate', parent: 'body', x: 100, transform: 'noRotationOrReflection' }],
      // 时间控制点出到段外 4 倍:求值取第一个交点,到 1 秒之前只转了两三度,1 秒整跳到 90°
      animations: { jerk: { bones: { body: { rotate: [{ time: 0, [angle]: 0, curve: is38 ? [4, 0, 0.67, 1] : [4, 0, 0.67, 90] }, { time: 1, [angle]: 90 }, { time: 2, [angle]: 90 }] } } } },
    })
    const body = (t: number) => localsAt(raw, raw.animations[0]!, t)[1]!.rotation
    expect(body(1 - 1e-4)).toBeLessThan(5)
    expect(body(1)).toBeCloseTo(90, 6)
    const { baked } = prepare(raw)
    const rotate = baked.animations[0]!.timelines.find((t) => t.kind === 'rotate' && t.owner === 2)!
    expect(rotate.frames.filter((f) => f['curve'] === 'stepped').length).toBe(1)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    // 两帧之间(含跳之前的最后半帧):不前后各采的话,这半帧盘子歪 40 多度
    expect(worstGap(raw, baked, true)).toBeLessThan(0.5)
  })

  it('改挂的骨骼自己翻面(scaleX 的动画过零):写法跟着它的符号走,两帧之间不会插出一个压扁的姿势', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'squash', parent: 'root', scaleX: 2, rotation: 30 },
        { name: 'card', parent: 'squash', x: 10, transform: 'onlyTranslation' },
      ],
      animations: { flip: { bones: {
        squash: { rotate: [{ time: 0, [angle]: 0 }, { time: 0.5, [angle]: 40 }] },
        card: { scale: [{ time: 0, x: -1, y: 1 }, { time: 0.5, x: 1, y: 1 }] },
      } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues.sort()).toEqual(['approximated:bone.card', 'info:bone.card'])
    expect(baked.bones[baked.bones[2]!.parent]!.name).toBe('root')
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    // 牌翻到一半是一条竖线(x 方向压没了、y 方向还是 1);拆矩阵的写法一正一反的话,过零的那两帧之间 y 方向也跟着压没
    expect(worstGap(raw, baked, true)).toBeLessThan(0.5)
  })

  it('改挂:父骨骼缩放不等比、自己又不跟着它转,留在它下面要靠斜切 —— 改挂到缩放均匀的祖先下面,不带斜切', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'squash', parent: 'root', scaleX: 2 },
        { name: 'badge', parent: 'squash', x: 10, rotation: 25, transform: 'onlyTranslation' },
        { name: 'pin', parent: 'badge', x: 20 },
      ],
      animations: { spin: { bones: { squash: { rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: 80 }] } } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues.sort()).toEqual(['approximated:bone.badge', 'info:bone.badge'])
    const badge = baked.bones[2]!
    expect(baked.bones[badge.parent]!.name).toBe('root')
    expect(badge.transformMode).toBe(0)
    expect(badge.shearX).toBe(0)
    expect(badge.shearY).toBe(0)
    expect(baked.animations[0]!.timelines.some((t) => t.kind.startsWith('shear'))).toBe(false)
    // 改挂之后相对 root:朝向和大小就是它自己的(一直不变),只有位置跟着原来的父骨骼走
    expect(kindsOf(baked, 'spin', 'badge')).toEqual(['translate'])
    expect(badge.rotation).toBeCloseTo(25, 4)
    expect(badge.x).toBeCloseTo(20, 4)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    expect(worstGap(raw, baked, true)).toBeLessThan(0.05)
  })

  it('继承模式没起作用的(父骨骼那一链没转也没缩放):只把继承模式改成默认,一个键都不多写,报 info', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'body', parent: 'root' }, { name: 'plate', parent: 'body', x: 100, rotation: 30, transform: 'noRotationOrReflection' }],
      animations: { slide: { bones: { body: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 50, y: 0 }] } } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues).toEqual(['info:bone.plate'])
    expect(baked.bones[2]).toEqual({ ...raw.bones[2]!, transformMode: 0 })
    expect(baked.animations[0]!.timelines).toEqual(raw.animations[0]!.timelines)
    expect(worstGap(raw, baked)).toBeLessThan(1e-9)
    // 再做一遍是空操作
    expect(prepare(baked).baked).toBe(baked)
  })

  it('皮肤专属、初始皮肤里没有的骨骼:运行时不更新它,没有姿势可烘 —— 原样留着(导出器按完整继承摆、报 approximated)', () => {
    const raw = skeleton(version, {
      bones: [{ name: 'root' }, { name: 'body', parent: 'root', rotation: 90 }, { name: 'plate', parent: 'body', x: 100, transform: 'noRotationOrReflection', skin: true }],
      skins: [{ name: 'default', attachments: {} }, { name: 'bare', attachments: {} }, { name: 'serving', bones: ['plate'], attachments: {} }],
      animations: {},
    })
    const run = (skin: string) => {
      const issues = new IssueCollector()
      const baked = prepareForEngine(raw, issues, { skin })
      return { baked, issues: issues.all.map((i) => `${i.level}:${i.path}`) }
    }
    const off = run('bare')
    expect(off.baked).toBe(raw)
    expect(off.issues).toEqual([])
    const on = run('serving')
    expect(on.issues).toEqual(['approximated:bone.plate'])
    expect(on.baked.bones[2]!.transformMode).toBe(0)
    expect(on.baked.bones[2]!.rotation).toBeCloseTo(-90, 4)
  })

  it('约束的目标挂在「不继承旋转」的骨骼下面:盘子和伸向它的胳膊都和 Spine 里一样', () => {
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
      animations: { lean: { bones: { body: { rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: -60 }] } } } },
    })
    // Spine:盘子在 (0, 100)、没转,把手在 (50, 100),胳膊指向它
    const spine = constrainedSetup(raw)
    expect(spine[3]!.x).toBeCloseTo(50, 6)
    expect(spine[3]!.y).toBeCloseTo(100, 6)

    const { baked, issues } = prepare(raw)
    expect(issues.sort()).toEqual(['approximated:bone.plate', 'approximated:ik.hold'])
    expect(baked.ik.length).toBe(0)
    expect(baked.bones.every((b) => b.transformMode === 0)).toBe(true)
    const engine = setupPose(baked)
    expect(degrees(engine[2]!)).toBeCloseTo(0, 4)
    expect(engine[3]!.x).toBeCloseTo(50, 4)
    expect(engine[3]!.y).toBeCloseTo(100, 4)
    expect(degrees(engine[4]!)).toBeCloseTo((Math.atan2(100, 50) * 180) / Math.PI, 4)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    expect(worstGap(raw, baked, true)).toBeLessThan(0.5)
  })

  it('约束直接作用在非默认继承的骨骼上:IK 转一根「不继承旋转」的骨骼,父骨骼还在转 —— 烘完和 Spine 一致', () => {
    const raw = skeleton(version, {
      bones: [
        { name: 'root' },
        { name: 'body', parent: 'root', rotation: 40 },
        { name: 'pointer', parent: 'body', x: 60, length: 50, transform: 'noRotationOrReflection' },
        { name: 'tip', parent: 'pointer', x: 50 },
        { name: 'target', parent: 'root', x: 120, y: 80 },
      ],
      ik: [{ name: 'aim', bones: ['pointer'], target: 'target' }],
      animations: { sway: { bones: {
        body: { rotate: [{ time: 0, [angle]: 0 }, { time: 1, [angle]: 70 }] },
        target: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: -150, y: 40 }] },
      } } },
    })
    const { baked, issues } = prepare(raw)
    expect(issues.sort()).toEqual(['approximated:bone.pointer', 'approximated:ik.aim'])
    expect(baked.bones.every((b) => b.transformMode === 0)).toBe(true)
    expect(worstGap(raw, baked)).toBeLessThan(0.01)
    // 骨骼的 x 轴始终指着目标
    for (const t of [0, 0.5, 1]) {
      const pose = poseAt(baked, baked.animations[0]!, t)
      const pointer = pose[2]!
      const target = pose[4]!
      expect(degrees(pointer)).toBeCloseTo((Math.atan2(target.y - pointer.y, target.x - pointer.x) * 180) / Math.PI, 2)
    }
  })
})
