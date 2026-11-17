import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { readSkeletonPart, type SkeletonPart } from '../../spine-format/binary/readSkeleton.ts'
import { writeSkeleton } from '../../spine-format/binary/writeSkeleton.ts'
import { fromJson } from '../../spine-format/json/fromJson.ts'
import { localsAt } from '../../spine-eval/pose.ts'
import { convertSkeleton } from './convert.ts'

/**
 * ⭐ 这些测试有**标准答案**:同一个骨架分别用 3.8 和 4.1 导出。
 * 把 3.8 转成 4.1 之后,结果必须与真实的 4.1 导出一致 —— 反之亦然。
 *
 * 这是整个转换器最强的检验,别的路径都没有这种现成答案。
 */
const FILES = {
  '3.8': 'res/spine/3.8/MX2_cat.skel.bytes',
  '4.1': 'res/spine/4.1/MX2_cat.skel.bytes',
} as const

const bothExist = Object.values(FILES).every(existsSync)
const load = (v: keyof typeof FILES) => readSkeletonPart(new Uint8Array(readFileSync(FILES[v])))

/** 转换 → 写出 → 重新读回,确保产物是合法文件而不只是内存结构 */
const roundTrip = (part: SkeletonPart) => readSkeletonPart(writeSkeleton(part))

const timelines = (s: SkeletonPart) => s.animations.flatMap((a) => a.timelines)
const tally = (s: SkeletonPart) => {
  const out: Record<string, number> = {}
  for (const t of timelines(s)) out[t.kind] = (out[t.kind] ?? 0) + 1
  return out
}

/**
 * 浮点比对的容差。
 *
 * ⚠️ **不能用绝对容差。** 实测 Spine 自己的 3.8 与 4.1 导出,同一个值会差
 * `7.63e-6` —— 那正好是 float32 在 113 这个量级上的 **1 个 ULP**(2⁻¹⁷)。
 * 也就是说两次导出的舍入本来就不同,不是转换出错。
 *
 * float32 只有约 7 位有效数字,所以按**相对容差 1e-6** 比,量级越大容许的
 * 绝对误差越大,这才符合浮点的实际精度。
 */
function expectClose(actual: number, expected: number, label: string): void {
  const tolerance = Math.max(1e-6, Math.abs(expected) * 1e-6)
  expect(Math.abs(actual - expected), `${label}: ${actual} vs ${expected}`).toBeLessThanOrEqual(
    tolerance,
  )
}

/** 按 动画名/类型#归属 建索引,便于逐条比对 */
const indexed = (s: SkeletonPart) => {
  const m = new Map<string, (typeof s.animations)[number]['timelines'][number]>()
  for (const a of s.animations) for (const t of a.timelines) m.set(`${a.name}/${t.kind}#${t.owner}`, t)
  return m
}

describe.skipIf(!bothExist)('.skel 版本转换', () => {
  describe('3.8 → 4.1(升级,应当无损)', () => {
    const converted = () => roundTrip(convertSkeleton(load('3.8'), '4.x').part)

    it('产物是合法的 4.1 文件', () => {
      const c = converted()
      expect(c.failure).toBeNull()
      expect(c.header.major).toBe('4.x')
      expect(c.endOffset).toBe(c.totalBytes)
    })

    it('骨骼数值与真实 4.1 导出完全一致', () => {
      const c = converted()
      const real = load('4.1')
      expect(c.bones.length).toBe(real.bones.length)
      c.bones.forEach((b, i) => expect(b).toEqual(real.bones[i]))
    })

    it('时间轴种类与数量与真实 4.1 导出一致', () => {
      expect(tally(converted())).toEqual(tally(load('4.1')))
    })

    it('⭐ 算出来的 bezierCount 与 Spine 自己写的完全一致', () => {
      // bezierCount 在 3.8 文件里根本不存在,是按「各帧曲线所占分量数之和」推出来的。
      // 全部命中说明对 4.x 曲线编码的理解是对的。
      const real = indexed(load('4.1'))
      let compared = 0
      for (const [key, t] of indexed(converted())) {
        const r = real.get(key)
        expect(r, key).toBeDefined()
        if (t.bezierCount >= 0 || r!.bezierCount >= 0) {
          expect(t.bezierCount, key).toBe(r!.bezierCount)
          compared++
        }
      }
      expect(compared).toBeGreaterThan(100)
    })

    it('所有帧数值与真实 4.1 导出一致', () => {
      const real = indexed(load('4.1'))
      let compared = 0
      for (const [key, t] of indexed(converted())) {
        const r = real.get(key)!
        expect(t.frames.length, key).toBe(r.frames.length)
        t.frames.forEach((f, i) => {
          for (const k of ['time', 'value', 'x', 'y']) {
            if (typeof f[k] === 'number') {
              expectClose(f[k] as number, r.frames[i]![k] as number, `${key} 帧${i}.${k}`)
              compared++
            }
          }
        })
      }
      expect(compared).toBeGreaterThan(1000)
    })

    /**
     * ⭐ **两版的贝塞尔控制点不是一个坐标系** —— 3.8 是归一化的百分比,
     * 4.x 是绝对的时间与取值。照抄过去动画照播,但所有缓动都会变形,
     * 自己是看不出来的。幸好这里有标准答案。
     */
    it('⭐ 升级后的贝塞尔控制点与真实 4.1 导出一致', () => {
      const real = indexed(load('4.1'))
      let compared = 0
      for (const [key, t] of indexed(converted())) {
        const r = real.get(key)!
        t.frames.forEach((f, i) => {
          if (f['curve'] !== 'bezier') return
          expect(r.frames[i]!['curve'], `${key} 帧${i} 曲线类型`).toBe('bezier')
          const mine = f['beziers'] as number[][]
          const theirs = r.frames[i]!['beziers'] as number[][]
          expect(mine.length, `${key} 帧${i} 分量数`).toBe(theirs.length)
          mine.forEach((b, c) => {
            b.forEach((v, at) => {
              expectClose(v, theirs[c]![at]!, `${key} 帧${i} 分量${c} 控制点${at}`)
              compared++
            })
          })
        })
      }
      expect(compared).toBeGreaterThan(500)
    })

    it('升级方向不报 loss', () => {
      const { issues } = convertSkeleton(load('3.8'), '4.x')
      expect(issues.filter((i) => i.level === 'loss')).toEqual([])
    })
  })

  describe('4.1 → 3.8(降级,有损但必须报告)', () => {
    const converted = () => roundTrip(convertSkeleton(load('4.1'), '3.8').part)

    it('产物是合法的 3.8 文件', () => {
      const c = converted()
      expect(c.failure).toBeNull()
      expect(c.header.major).toBe('3.8')
      expect(c.endOffset).toBe(c.totalBytes)
    })

    it('时间轴种类与数量与真实 3.8 导出一致', () => {
      expect(tally(converted())).toEqual(tally(load('3.8')))
    })

    it('所有帧数值与真实 3.8 导出一致', () => {
      const real = indexed(load('3.8'))
      for (const [key, t] of indexed(converted())) {
        const r = real.get(key)!
        t.frames.forEach((f, i) => {
          for (const k of ['time', 'value', 'x', 'y']) {
            if (typeof f[k] === 'number') {
              expectClose(f[k] as number, r.frames[i]![k] as number, `${key} 帧${i}.${k}`)
            }
          }
        })
      }
    })

    /**
     * 各分量的**绝对**控制点几乎必然互不相等(取值范围不同),但归一化之后
     * 形状往往是同一条。按绝对值比会把这种情况误报成有损 —— 这份真实素材就是。
     */
    it('分量曲线形状相同时不报 loss(别按绝对值比)', () => {
      const { issues } = convertSkeleton(load('4.1'), '3.8')
      const curveLosses = issues.filter((i) => i.level === 'loss' && i.message.includes('贝塞尔'))
      expect(curveLosses).toEqual([])
    })

    it('⭐ 各分量曲线形状真的不同时:插键分段拟合并报 approximated —— 不静默,也不是只留一个分量的曲线', () => {
      // 找一帧:两个分量的取值都在变(只有一个在变的话,共用它的曲线就是精确的),然后把 y 分量的曲线掰弯
      const part = structuredClone(load('4.1')) as SkeletonPart
      let touched = ''
      let animation = ''
      let before = 0
      outer: for (const anim of part.animations) {
        for (const t of anim.timelines) {
          if (t.kind !== 'translate') continue
          for (let i = 0; i + 1 < t.frames.length; i++) {
            const f = t.frames[i]!
            const next = t.frames[i + 1]!
            if (f['curve'] !== 'bezier') continue
            if (f['x'] === next['x'] || f['y'] === next['y']) continue
            const beziers = f['beziers'] as number[][]
            // 把 y 分量的控制点挪一大截,归一化之后形状必然与 x 不同
            beziers[1] = [beziers[1]![0]!, beziers[1]![1]! + 1234, beziers[1]![2]!, beziers[1]![3]! - 987]
            touched = `${t.kind}[${t.owner}]`
            animation = anim.name
            before = t.frames.length
            break outer
          }
        }
      }
      expect(touched, '素材里没有可用来构造的双分量贝塞尔帧').not.toBe('')

      const { part: down, issues } = convertSkeleton(part, '3.8')
      // 报告要精确到具体时间轴,不是笼统一句
      const mine = issues.filter((i) => i.path === `${animation}.${touched}`)
      expect(mine.map((i) => i.level)).toEqual(['approximated'])
      expect(mine[0]!.message).toContain('分段拟合')
      // 那条时间轴多了键;照 3.8 的规则求值,这条动画里每根骨骼的位置和原来的差在容差里(以前是只留 x 的曲线,y 能差出几百像素)
      const owner = Number(/\[(\d+)\]/.exec(touched)![1])
      const after = down.animations.find((a) => a.name === animation)!.timelines.find((t) => t.kind === 'translate' && t.owner === owner)!
      expect(after.frames.length).toBeGreaterThan(before)
      const worst = worstLocal(part, roundTrip(down), [animation])
      expect(worst.translate).toBeLessThan(0.26)
      expect(worst.scale).toBeLessThan(0.0011)
    })

    it('同一条时间轴只报一次,不逐帧刷屏', () => {
      const { issues } = convertSkeleton(load('4.1'), '3.8')
      const paths = issues.filter((i) => i.level === 'loss').map((i) => i.path)
      expect(new Set(paths).size).toBe(paths.length)
    })
  })

  it('同版本转换是空操作', () => {
    const { part, issues } = convertSkeleton(load('4.1'), '4.x')
    expect(issues).toEqual([])
    expect(part).toBe(part)
  })
})

// ─── rotate:两个版本的运行时求值不一样 ──────────────────────────────────────
//
// 3.8 相邻两个旋转关键帧之间走最短路径(差值折到 [−180°, 180°)),4.x 写多少转多少 —— 值照抄的话文件合法、动画照播,
// 但差到 180° 以上的两帧在另一个版本里多转一圈 / 反着转。拿两个版本的运行时实测过(docs/CONSTRAINTS.md 第 5 节);
// 这里的断言是「各按各的版本求值,整段动画上朝向一致」—— `localsAt` 对 3.8 的骨架按 3.8 的规则算,对 4.x 的按 4.x 的。
//
// ⚠️ 所以带这种键的 rotate 时间轴**往返不再逐值相同**:3.8 → 4.x → 3.8 回来的值差整圈,4.x → 3.8 → 4.x 回来多了键。
// 播放等价,数值不等 —— 这是有意的。MX2_cat 没有这种键,上面对真实导出的逐值比对不受影响。

type Json = Record<string, unknown>

/** 两根骨骼(root、arm)、一条动画 spin 的合成骨架;arm 的时间轴按各版本 JSON 的写法给 */
const synth = (version: '3.8.99' | '4.1.24', arm: Json): SkeletonPart =>
  fromJson({
    skeleton: { hash: 'synth', spine: version, images: './', audio: '' },
    bones: [{ name: 'root' }, { name: 'arm', parent: 'root', length: 100, rotation: 10 }],
    slots: [],
    skins: [{ name: 'default', attachments: {} }],
    animations: { spin: { bones: { arm } } },
  })

const rotateOf = (part: SkeletonPart) => part.animations[0]!.timelines.find((t) => t.kind === 'rotate')!
const anglesOf = (part: SkeletonPart) => rotateOf(part).frames.map((f) => Number(f['value']))
const timesOf = (part: SkeletonPart) => rotateOf(part).frames.map((f) => Number(f['time']))
const levelsAt = (issues: readonly { level: string; path: string }[], path: string) => issues.filter((i) => i.path === path).map((i) => i.level)

/** 两个角度差多少(折掉整圈) */
const turnGap = (p: number, q: number): number => Math.abs(((((p - q) % 360) + 540) % 360) - 180)

/** 两副骨架在整段动画上每根骨骼的朝向最多差多少度(折掉整圈)—— 各按各的版本求值 */
function worstTurn(a: SkeletonPart, b: SkeletonPart, steps = 600): number {
  let worst = 0
  a.animations.forEach((animation) => {
    const twin = b.animations.find((x) => x.name === animation.name)!
    let end = 0
    for (const t of animation.timelines) if (t.kind === 'rotate') for (const f of t.frames) end = Math.max(end, Number(f['time']))
    for (let k = 0; k <= steps; k++) {
      const t = (end * k) / steps
      const p = localsAt(a, animation, t)
      const q = localsAt(b, twin, t)
      p.forEach((l, i) => { worst = Math.max(worst, turnGap(l.rotation, q[i]!.rotation)) })
    }
  })
  return worst
}

describe('rotate 时间轴:3.8 → 4.x 展开成连续的角度', () => {
  it('线性:170 → −170 → 100 改写成 170、190、100(3.8 里是转 20°,不是倒转 340°)', () => {
    const raw = synth('3.8.99', { rotate: [{ time: 0, angle: 170 }, { time: 1, angle: -170 }, { time: 2, angle: 100 }] })
    const { part, issues } = convertSkeleton(raw, '4.x')
    expect(anglesOf(part)).toEqual([170, 190, 100])
    expect(worstTurn(raw, part)).toBeLessThan(1e-9)
    // 写成文件再读回来(float32)还是一样
    expect(worstTurn(raw, roundTrip(part))).toBeLessThan(1e-3)
    // 4.x 里的中点:setup 10° + 180°。照抄的话是 10° + 0°(倒转 340° 的一半)
    expect(localsAt(part, part.animations[0]!, 0.5)[1]!.rotation).toBeCloseTo(190, 9)
    expect(levelsAt(issues, 'spin.rotate[1]')).toEqual(['info'])
  })

  it('⭐ 贝塞尔段:3.8 的曲线作用在折过的差值上 —— 绝对控制点按展开后的取值算', () => {
    const raw = synth('3.8.99', {
      rotate: [
        { time: 0, angle: -100, curve: 0.25, c2: 0, c3: 0.75, c4: 1 },
        // −100 → 120 差 220°,3.8 折成 −140°;曲线带过冲(1.3)
        { time: 1, angle: 120, curve: 0.1, c2: 0.9, c3: 0.6, c4: 1.3 },
        { time: 2.5, angle: -150 },
      ],
    })
    const { part } = convertSkeleton(raw, '4.x')
    expect(anglesOf(part)).toEqual([-100, -240, -150])
    const curves = rotateOf(part).frames.map((f) => (f['beziers'] as number[][] | undefined)?.[0])
    // 第一段:时间 0 → 1,取值 −100 → −240;第二段:时间 1 → 2.5,取值 −240 → −150
    const expected = [[0.25, -100, 0.75, -240], [1.15, -159, 1.9, -123]]
    expected.forEach((e, i) => e.forEach((v, at) => expect(curves[i]![at], `段${i} 控制点${at}`).toBeCloseTo(v, 9)))
    expect(worstTurn(raw, part)).toBeLessThan(1e-6)
    expect(worstTurn(raw, roundTrip(part))).toBeLessThan(1e-2)
  })

  it('阶梯键到下一帧是跳变,不展开;再往后的键接着它算', () => {
    // 0 → 200 折成 −160;200(阶梯)→ 100 是跳变,照原值写;100 → −120 差 −220°,折成 +140°
    const raw = synth('3.8.99', { rotate: [{ time: 0, angle: 0 }, { time: 1, angle: 200, curve: 'stepped' }, { time: 2, angle: 100 }, { time: 3, angle: -120 }] })
    const { part } = convertSkeleton(raw, '4.x')
    expect(anglesOf(part)).toEqual([0, -160, 100, 240])
    expect(rotateOf(part).frames[1]!['curve']).toBe('stepped')
    expect(worstTurn(raw, part)).toBeLessThan(1e-9)

    // 全是阶梯的时间轴没有插值,一个值都不用动
    const steps = synth('3.8.99', { rotate: [{ time: 0, angle: 170, curve: 'stepped' }, { time: 1, angle: -170, curve: 'stepped' }, { time: 2, angle: 170 }] })
    const converted = convertSkeleton(steps, '4.x')
    expect(anglesOf(converted.part)).toEqual([170, -170, 170])
    expect(levelsAt(converted.issues, 'spin.rotate[1]')).toEqual([])
  })

  it('⭐ 正好 180° 按 −180° 转;折不折按 float32 的差值定(都是拿 3.8 运行时实测的)', () => {
    const converted = (from: number, to: number) => {
      const raw = synth('3.8.99', { rotate: [{ time: 0, angle: from }, { time: 1, angle: to }] })
      const { part } = convertSkeleton(raw, '4.x')
      expect(worstTurn(raw, part), `${from} → ${to}`).toBeLessThan(1e-9)
      return anglesOf(part)
    }
    // 0 → 180:顺时针转过去(−180°);0 → −180:本来就是 −180°,不动
    expect(converted(0, 180)).toEqual([0, -180])
    expect(converted(0, -180)).toEqual([0, -180])
    // −0.1 → 179.9:双精度下差 179.9999954°(不到 180,不折),float32 下正好 180° —— 运行时是顺时针转的
    expect(converted(-0.1, 179.9)[1]).toBeCloseTo(-180.1, 9)
    // 0.7 → −179.3:双精度下差 −180.000003°(该折),float32 下正好 −180° —— 运行时不折
    expect(converted(0.7, -179.3)).toEqual([0.7, -179.3])
  })

  it('没有这种键的时间轴原样透传,不报', () => {
    // 170 → −10 正好差 −180°,3.8 就是按 −180° 转的,不用动
    const raw = synth('3.8.99', { rotate: [{ time: 0, angle: 0 }, { time: 1, angle: 90 }, { time: 2, angle: 170 }, { time: 3, angle: -10 }] })
    const { part, issues } = convertSkeleton(raw, '4.x')
    expect(anglesOf(part)).toEqual([0, 90, 170, -10])
    expect(levelsAt(issues, 'spin.rotate[1]')).toEqual([])
  })

  it('往返 3.8 → 4.x → 3.8:回来的值差整圈,不再逐值相同,播放等价', () => {
    const raw = synth('3.8.99', { rotate: [{ time: 0, angle: 170 }, { time: 1, angle: -170 }, { time: 2, angle: 100 }] })
    const up = roundTrip(convertSkeleton(raw, '4.x').part)
    const back = roundTrip(convertSkeleton(up, '3.8').part)
    expect(back.failure).toBeNull()
    expect(anglesOf(back)).toEqual([170, 190, 100]) // 原来是 170、−170、100
    expect(worstTurn(raw, back)).toBeLessThan(1e-3)
  })
})

describe('rotate 时间轴:4.x → 3.8 表达不了的段插键', () => {
  it('线性 0 → 360:3.8 里照抄是原地不动(差值折成 0),中间插两个键、每步 120°', () => {
    const raw = synth('4.1.24', { rotate: [{ time: 0, value: 0 }, { time: 1, value: 360 }] })
    const { part, issues } = convertSkeleton(raw, '3.8')
    expect(anglesOf(part)).toEqual([0, 120, 240, 360])
    timesOf(part).forEach((t, i) => expect(t).toBeCloseTo(i / 3, 9))
    expect(worstTurn(raw, part)).toBeLessThan(1e-9)
    expect(worstTurn(raw, roundTrip(part))).toBeLessThan(1e-3)
    const mine = issues.filter((i) => i.path === 'spin.rotate[1]')
    expect(mine.map((i) => i.level)).toEqual(['info'])
    expect(mine[0]!.message).toContain('插了 2 个键')
  })

  it('0 → 180 要插(3.8 按 −180° 转,方向反了),0 → −180 不用;不到 180° 的原样透传', () => {
    const down = (to: number) => {
      const raw = synth('4.1.24', { rotate: [{ time: 0, value: 0 }, { time: 1, value: to }] })
      const { part } = convertSkeleton(raw, '3.8')
      expect(worstTurn(raw, part), `0 → ${to}`).toBeLessThan(1e-9)
      return anglesOf(part)
    }
    expect(down(180)).toEqual([0, 90, 180])
    expect(down(-180)).toEqual([0, -180])
    expect(down(179)).toEqual([0, 179])
    // 多圈:725° 拆成 5 步,每步 145°
    expect(down(725)).toEqual([0, 145, 290, 435, 580, 725])
  })

  it('⭐ 贝塞尔段:拆出来的每一截还是同一条曲线(按精确曲线求值逐点相同)', () => {
    // 缓动很猛的一整圈:大半的角度挤在中间
    const ease = synth('4.1.24', { rotate: [{ time: 0, value: 0, curve: [0.8, 0, 0.2, 360] }, { time: 1, value: 360 }] })
    // 多圈 + 过冲:−100 → 620 → −150
    const wild = synth('4.1.24', {
      rotate: [{ time: 0, value: -100, curve: [0.25, -100, 0.75, 620] }, { time: 1, value: 620, curve: [1.15, -73, 1.9, -381] }, { time: 2.5, value: -150 }],
    })
    for (const raw of [ease, wild]) {
      const { part, issues } = convertSkeleton(raw, '3.8')
      const frames = rotateOf(part).frames
      expect(frames.length).toBeGreaterThan(rotateOf(raw).frames.length)
      // 每一步都在 180° 以内,拆出来的还是贝塞尔
      frames.slice(0, -1).forEach((f, i) => {
        expect(Math.abs(Number(frames[i + 1]!['value']) - Number(f['value']))).toBeLessThanOrEqual(175)
        expect(f['curve']).toBe('bezier')
      })
      expect(worstTurn(raw, part)).toBeLessThan(1e-6)
      expect(worstTurn(raw, roundTrip(part))).toBeLessThan(1e-2)
      expect(issues.filter((i) => i.level === 'loss')).toEqual([])
    }
  })

  it('⭐ 首尾取值相同、中间有起伏的贝塞尔段:3.8 的曲线是「百分比 × 首尾差值」,差值为 0 就不动 —— 也插键拆开', () => {
    // 鼓出去再回来(真实骨架里不少,magician 的 hand_L4 就是这样:0° → 0°,中间摆到 44°)
    const bump = synth('4.1.24', { rotate: [{ time: 0, value: 0, curve: [0.3, 0, 0.7, 99.66] }, { time: 1, value: 0 }] })
    // 先上后下、正中间正好回到原值:从中间劈开的两截自己又是首尾相同的,要多拆一截
    const wave = synth('4.1.24', { rotate: [{ time: 0, value: 5, curve: [1 / 3, 65, 2 / 3, -55] }, { time: 1, value: 5 }] })
    for (const raw of [bump, wave]) {
      // 4.x 里确实在动
      const moved = Math.max(...[0.25, 0.5, 0.75].map((t) => Math.abs(localsAt(raw, raw.animations[0]!, t)[1]!.rotation - localsAt(raw, raw.animations[0]!, 0)[1]!.rotation)))
      expect(moved).toBeGreaterThan(5)
      const { part, issues } = convertSkeleton(raw, '3.8')
      expect(rotateOf(part).frames.length).toBeGreaterThan(2)
      expect(worstTurn(raw, part)).toBeLessThan(1e-6)
      expect(worstTurn(raw, roundTrip(part))).toBeLessThan(1e-2)
      const mine = issues.filter((i) => i.path === 'spin.rotate[1]')
      expect(mine.map((i) => i.level)).toEqual(['info'])
      expect(mine[0]!.message).toContain('首尾取值相同')
    }
    expect(rotateOf(convertSkeleton(bump, '3.8').part).frames.length).toBe(3)
    expect(rotateOf(convertSkeleton(wave, '3.8').part).frames.length).toBe(4)
  })

  it('阶梯段是跳变,不动;它前面的段照样拆', () => {
    const raw = synth('4.1.24', { rotate: [{ time: 0, value: 0 }, { time: 1, value: 400, curve: 'stepped' }, { time: 2, value: 100 }] })
    const { part } = convertSkeleton(raw, '3.8')
    const frames = rotateOf(part).frames
    expect(frames.length).toBe(5)
    ;[0, 400 / 3, 800 / 3, 400, 100].forEach((v, i) => expect(Number(frames[i]!['value'])).toBeCloseTo(v, 9))
    expect(frames[3]!['curve']).toBe('stepped')
    expect(worstTurn(raw, part)).toBeLessThan(1e-9)
  })

  it('拆不开的(两帧挨到 float32 分不出中间时刻)照抄并报 loss', () => {
    const raw = synth('4.1.24', { rotate: [{ time: 1, value: 0 }, { time: 1 + 2 ** -23, value: 360 }] })
    const { part, issues } = convertSkeleton(raw, '3.8')
    expect(rotateOf(part).frames.length).toBe(2)
    expect(levelsAt(issues, 'spin.rotate[1]')).toEqual(['loss'])
  })

  it('往返 4.x → 3.8 → 4.x:回来多了键,不再逐值相同,播放等价', () => {
    const raw = synth('4.1.24', { rotate: [{ time: 0, value: 0 }, { time: 1, value: 360 }] })
    const down = roundTrip(convertSkeleton(raw, '3.8').part)
    const back = roundTrip(convertSkeleton(down, '4.x').part)
    expect(anglesOf(back)).toEqual([0, 120, 240, 360]) // 原来是 0、360
    expect(worstTurn(raw, back)).toBeLessThan(1e-3)
  })

  it('文件头的 hash 写空字符串,不是 null —— 3.8 的运行时读到 null 的 hash 整个骨架加载不了(实测)', () => {
    const raw = synth('4.1.24', { rotate: [{ time: 0, value: 0 }, { time: 1, value: 90 }] })
    const { part } = convertSkeleton(raw, '3.8')
    expect(part.header.hash).toBe('')
    const back = roundTrip(part)
    expect(back.failure).toBeNull()
    expect(back.header.major).toBe('3.8')
    expect(back.header.hash).toBe('')
    expect(back.endOffset).toBe(back.totalBytes)
  })
})

// ─── 位移 / 缩放 / 斜切:两个分量共用一条曲线 ────────────────────────────────
//
// 4.x 每个分量一条曲线,还能拆成 X、Y 两条单轴时间轴;3.8 只有双轴的、两个分量共用一条归一化曲线。
// 降级时把两个分量各自的轨迹拟合成共用曲线的关键帧(sharedCurve.ts),贴不上的地方插键。
// 容差:位移 0.25 像素、缩放 0.001、斜切 0.05°(每个分量)。验的是「各按各的版本求值,整段动画上差在容差里」。

/**
 * 两副骨架每根骨骼的局部位移(像素,x、y 里大的)/ 缩放(相对 setup 的倍数)/ 斜切(度)最多差多少 —— 各按各的版本求值。
 * 采样:两边所有骨骼时间轴的关键帧时刻,相邻两个时刻之间再均分 6 个点。`skip` 里的时刻不比。
 */
function worstLocal(
  a: SkeletonPart,
  b: SkeletonPart,
  only?: readonly string[],
  skip: (time: number) => boolean = () => false,
): { translate: number; scale: number; shear: number } {
  const worst = { translate: 0, scale: 0, shear: 0 }
  for (const animation of a.animations) {
    if (only !== undefined && !only.includes(animation.name)) continue
    const twin = b.animations.find((x) => x.name === animation.name)!
    const keys = new Set<number>()
    for (const side of [animation, twin]) {
      for (const t of side.timelines) if (/^(rotate|translate|scale|shear)/.test(t.kind)) for (const f of t.frames) keys.add(Number(f['time']))
    }
    const sorted = [...keys].sort((p, q) => p - q)
    const times: number[] = []
    sorted.forEach((t, i) => {
      times.push(t)
      const next = sorted[i + 1]
      if (next !== undefined) for (let k = 1; k < 7; k++) times.push(t + ((next - t) * k) / 7)
    })
    for (const t of times) {
      if (skip(t)) continue
      const p = localsAt(a, animation, t)
      const q = localsAt(b, twin, t)
      p.forEach((l, i) => {
        const setup = a.bones[i]!
        worst.translate = Math.max(worst.translate, Math.abs(l.x - q[i]!.x), Math.abs(l.y - q[i]!.y))
        worst.scale = Math.max(worst.scale, Math.abs(l.scaleX - q[i]!.scaleX) / Math.abs(setup.scaleX || 1), Math.abs(l.scaleY - q[i]!.scaleY) / Math.abs(setup.scaleY || 1))
        worst.shear = Math.max(worst.shear, Math.abs(l.shearX - q[i]!.shearX), Math.abs(l.shearY - q[i]!.shearY))
      })
    }
  }
  return worst
}

const axesOf = (part: SkeletonPart, kind: string) => part.animations[0]!.timelines.filter((t) => t.kind === kind && t.owner === 1)
const keysOf = (part: SkeletonPart, kind: string) => axesOf(part, kind)[0]!.frames.map((f) => [Number(f['time']), Number(f['x']), Number(f['y']), f['curve']])

describe('位移 / 缩放 / 斜切:4.x → 3.8 拟合成两个分量共用的曲线', () => {
  it('两个分量的曲线形状相同(绝大多数时间轴):一个键都不加,共用的就是那条曲线', () => {
    // x: 0 → 100,y: 0 → 40,归一化之后都是 (0.25, 0, 0.75, 1)
    const raw = synth('4.1.24', { translate: [{ time: 0, x: 0, y: 0, curve: [0.25, 0, 0.75, 100, 0.25, 0, 0.75, 40] }, { time: 1, x: 100, y: 40 }] })
    const { part, issues } = convertSkeleton(raw, '3.8')
    const frames = axesOf(part, 'translate')[0]!.frames
    expect(frames.length).toBe(2)
    ;[0.25, 0, 0.75, 1].forEach((v, at) => expect((frames[0]!['beziers'] as number[][])[0]![at]).toBeCloseTo(v, 6))
    expect(levelsAt(issues, 'spin.translate[1]')).toEqual([])
    expect(worstLocal(raw, roundTrip(part)).translate).toBeLessThan(1e-3)
  })

  it('⭐ 形状不同(x 先慢后快、y 先快后慢):插键分段拟合,每个分量离原来的曲线不超过容差,报 approximated', () => {
    const translate = synth('4.1.24', { translate: [{ time: 0, x: 0, y: 0, curve: [0.8, 0, 0.9, 100, 0.1, 0, 0.2, 80] }, { time: 1, x: 100, y: 80 }] })
    const scale = synth('4.1.24', { scale: [{ time: 0, x: 1, y: 1, curve: [0.2, 1, 0.3, 2, 0.7, 1, 0.8, 0.5] }, { time: 1, x: 2, y: 0.5 }] })
    for (const [raw, kind] of [[translate, 'translate'], [scale, 'scale']] as const) {
      const { part, issues } = convertSkeleton(raw, '3.8')
      expect(axesOf(part, kind)[0]!.frames.length).toBeGreaterThan(4)
      const mine = issues.filter((i) => i.path === `spin.${kind}[1]`)
      expect(mine.map((i) => i.level)).toEqual(['approximated'])
      expect(mine[0]!.message).toContain('分段拟合')
      const worst = worstLocal(raw, roundTrip(part))
      expect(worst.translate).toBeLessThan(0.26)
      expect(worst.scale).toBeLessThan(0.0011)
    }
  })

  it('⭐ 一个分量首尾取值相同、中间有起伏(3.8 里「终点 − 起点」是 0,它就不动了):也拟合出来', () => {
    // 只有 x 在动(0 → 0,中间鼓到 45):从中间劈开就精确了,报 info
    const alone = synth('4.1.24', { translate: [{ time: 0, x: 0, y: 0, curve: [0.3, 0, 0.7, 120, 0.3, 0, 0.7, 0] }, { time: 1, x: 0, y: 0 }] })
    const exact = convertSkeleton(alone, '3.8')
    expect(axesOf(exact.part, 'translate')[0]!.frames.length).toBe(3)
    expect(levelsAt(exact.issues, 'spin.translate[1]')).toEqual(['info'])
    expect(worstLocal(alone, roundTrip(exact.part)).translate).toBeLessThan(1e-3)
    // 4.x 里确实在动
    expect(Math.abs(localsAt(alone, alone.animations[0]!, 0.5)[1]!.x - alone.bones[1]!.x)).toBeGreaterThan(40)

    // x 在走(0 → 100)、y 鼓出去再回来(0 → 0):两个分量形状不同,在容差里拟合
    const both = synth('4.1.24', { translate: [{ time: 0, x: 0, y: 0, curve: [0.3, 0, 0.7, 100, 0.3, 60, 0.7, 60] }, { time: 1, x: 100, y: 0 }] })
    const fitted = convertSkeleton(both, '3.8')
    expect(levelsAt(fitted.issues, 'spin.translate[1]')).toEqual(['approximated'])
    expect(worstLocal(both, roundTrip(fitted.part)).translate).toBeLessThan(0.26)
  })

  it('⭐ X、Y 两条单轴时间轴合成一条(各转成一条双轴的话,3.8 里后一条把前一条整个盖掉 —— 运行时实测位移差 100 像素)', () => {
    const raw = synth('4.1.24', {
      translateX: [{ time: 0, value: 0 }, { time: 1, value: 100 }],
      translateY: [{ time: 0, value: 0 }, { time: 0.5, value: 50 }, { time: 1, value: 0 }],
      scaleY: [{ time: 0, value: 1 }, { time: 0.4, value: 0.5 }, { time: 1, value: 1.5 }],
      scaleX: [{ time: 0, value: 1 }, { time: 1, value: 2 }],
    })
    const { part, issues } = convertSkeleton(raw, '3.8')
    // 每族只剩一条;键的时刻是两条的并集,每个分量在别人的键上取自己那一刻的值
    expect(axesOf(part, 'translate').length).toBe(1)
    expect(axesOf(part, 'scale').length).toBe(1)
    const translate = keysOf(part, 'translate')
    expect(translate.map((k) => [k[0], k[3]])).toEqual([[0, 'linear'], [0.5, 'linear'], [1, undefined]])
    ;[[0, 0], [50, 50], [100, 0]].forEach(([x, y], i) => {
      expect(translate[i]![1]).toBeCloseTo(x!, 9)
      expect(translate[i]![2]).toBeCloseTo(y!, 9)
    })
    const scale = keysOf(part, 'scale')
    expect(scale.map((k) => k[0])).toEqual([0, 0.4, 1])
    expect(scale[1]![1]).toBeCloseTo(1.4, 9)
    expect(scale[1]![2]).toBe(0.5)
    expect(levelsAt(issues, 'spin.translate[1]')).toEqual(['info'])
    expect(levelsAt(issues, 'spin.scale[1]')).toEqual(['info'])
    const worst = worstLocal(raw, roundTrip(part))
    expect(worst.translate).toBeLessThan(1e-3)
    expect(worst.scale).toBeLessThan(1e-6)
  })

  it('合并的两条曲线不一样(X 是缓动、Y 是线性的折线):并集的每一段里再分段拟合', () => {
    const raw = synth('4.1.24', {
      translateX: [{ time: 0, value: 0, curve: [0.4, 0, 0.6, 100] }, { time: 1, value: 100 }],
      translateY: [{ time: 0, value: 0 }, { time: 0.5, value: 50 }, { time: 1, value: 0 }],
    })
    const { part, issues } = convertSkeleton(raw, '3.8')
    expect(axesOf(part, 'translate').length).toBe(1)
    expect(levelsAt(issues, 'spin.translate[1]').sort()).toEqual(['approximated', 'info'])
    expect(worstLocal(raw, roundTrip(part)).translate).toBeLessThan(0.26)
  })

  it('合并时一条是阶梯、另一条在动:动的拟合到跳变前 0.1 毫秒,补一个阶梯键撑到跳变', () => {
    const raw = synth('4.1.24', {
      translateX: [{ time: 0, value: 0, curve: 'stepped' }, { time: 0.5, value: 80, curve: 'stepped' }, { time: 1, value: 0 }],
      translateY: [{ time: 0, value: 0 }, { time: 1, value: 60 }],
    })
    const { part } = convertSkeleton(raw, '3.8')
    const keys = keysOf(part, 'translate')
    expect(keys.map((k) => k[3])).toEqual(['linear', 'stepped', 'linear', 'stepped', undefined])
    expect(keys.map((k) => k[1])).toEqual([0, 0, 80, 80, 0])
    ;[0, 0.4999, 0.5, 0.9999, 1].forEach((t, i) => expect(keys[i]![0]).toBeCloseTo(t, 9))
    // 跳变前那 0.1 毫秒里 y 是停住的(每秒 60 像素 → 0.006 像素),别的时刻逐点相同
    const nearJump = (t: number) => (t > 0.4998 && t < 0.5) || (t > 0.9998 && t < 1)
    expect(worstLocal(raw, roundTrip(part), undefined, nearJump).translate).toBeLessThan(1e-3)
    expect(worstLocal(raw, roundTrip(part)).translate).toBeLessThan(0.01)
  })

  it('只有一条单轴时间轴:转成双轴,另一轴停在中性值上(位移 0、缩放 1),播放等价', () => {
    const raw = synth('4.1.24', {
      translateX: [{ time: 0, value: 0, curve: [0.3, 0, 0.7, 120] }, { time: 1, value: 0 }],
      scaleY: [{ time: 0, value: 1 }, { time: 1, value: 3 }],
    })
    const { part, issues } = convertSkeleton(raw, '3.8')
    expect(keysOf(part, 'scale')).toEqual([[0, 1, 1, 'linear'], [1, 1, 3, undefined]])
    expect(axesOf(part, 'translate')[0]!.frames.every((f) => f['y'] === 0)).toBe(true)
    expect(issues.filter((i) => i.level !== 'info')).toEqual([])
    const worst = worstLocal(raw, roundTrip(part))
    expect(worst.translate).toBeLessThan(1e-3)
    expect(worst.scale).toBeLessThan(1e-6)
  })

  it('贝塞尔的时间控制点出了这一段(时间上折返,真实数据里有):不劈,照原样整段转;两个分量形状不同就报 loss', () => {
    // x 的第一个时间控制点在 1.5,出了 [0, 1]
    const differs = synth('4.1.24', { translate: [{ time: 0, x: 0, y: 0, curve: [1.5, 0, 0.2, 100, 0.25, 0, 0.75, 40] }, { time: 1, x: 100, y: 40 }] })
    const lossy = convertSkeleton(differs, '3.8')
    const frames = axesOf(lossy.part, 'translate')[0]!.frames
    expect(frames.length).toBe(2)
    ;[1.5, 0, 0.2, 1].forEach((v, at) => expect((frames[0]!['beziers'] as number[][])[0]![at]).toBeCloseTo(v, 6))
    const mine = lossy.issues.filter((i) => i.path === 'spin.translate[1]')
    expect(mine.map((i) => i.level)).toEqual(['loss'])
    expect(mine[0]!.message).toContain('折返')

    // 两个分量是同一条(折返的)曲线:3.8 里照样是这条,不算损失
    const same = synth('4.1.24', { translate: [{ time: 0, x: 0, y: 0, curve: [1.5, 0, 0.2, 100, 1.5, 0, 0.2, 40] }, { time: 1, x: 100, y: 40 }] })
    expect(levelsAt(convertSkeleton(same, '3.8').issues, 'spin.translate[1]')).toEqual([])
  })

  it('没做的:slot 颜色的这种段(通道首尾取值相同、中间有起伏)在 3.8 里还是不动 —— 报 loss,不静默', () => {
    // alpha:ff → ff,中间控制点压到 0.2
    const raw = fromJson({
      skeleton: { hash: 'synth', spine: '4.1.24', images: './', audio: '' },
      bones: [{ name: 'root' }],
      slots: [{ name: 'glow', bone: 'root' }],
      skins: [{ name: 'default', attachments: {} }],
      animations: { spin: { slots: { glow: { rgba: [{ time: 0, color: 'ffffffff', curve: [0.3, 1, 0.7, 1, 0.3, 1, 0.7, 1, 0.3, 1, 0.7, 1, 0.3, 1, 0.7, 0.2] }, { time: 1, color: 'ffffffff' }] } } } },
    })
    const mine = convertSkeleton(raw, '3.8').issues.filter((i) => i.path === 'spin.slotColor1[0]')
    expect(mine.map((i) => i.level)).toEqual(['loss'])
    expect(mine[0]!.message).toContain('首尾取值相同')
  })
})

// ─── 约束的 mix 时间轴 ───────────────────────────────────────────────────────
//
// transform / path 约束的位移、缩放 mix:3.8 两个轴共用一个,4.x 每个轴一个。时间轴的帧上取值的字段名跟着版本走,
// 转换时要改成目标版本的。⚠️ 以前没改:写出器按目标版本的字段名取不到值,写进文件的是 NaN ——
// 运行时里受约束的骨骼整个算成 NaN(实测:3.8 → 4.1 的 boy_sit;4.1 → 3.8 本机 31 个骨架的 409 条 transform 时间轴)。

/** 一个 transform 约束(arm 跟着 root)加一条它的 mix 时间轴;定义和帧按各版本 JSON 的写法给 */
const constrained = (version: '3.8.99' | '4.1.24', definition: Json, frames: Json[]): SkeletonPart =>
  fromJson({
    skeleton: { hash: 'synth', spine: version, images: './', audio: '' },
    bones: [{ name: 'root' }, { name: 'arm', parent: 'root', length: 100 }],
    slots: [],
    transform: [{ name: 'follow', bones: ['arm'], target: 'root', ...definition }],
    skins: [{ name: 'default', attachments: {} }],
    animations: { spin: { transform: { follow: frames } } },
  })
const mixFrames = (part: SkeletonPart) => part.animations[0]!.timelines.find((t) => t.kind === 'transform')!.frames

describe('约束的 mix 时间轴:帧上的字段改成目标版本的', () => {
  it('⭐ 3.8 → 4.x:一个 mix 抄给两个轴,每个分量的曲线按它自己的取值换算;写成文件再读回来没有 NaN', () => {
    const raw = constrained('3.8.99', { rotateMix: 0.5, translateMix: 0.25 }, [
      { time: 0, rotateMix: 0, translateMix: 0.2, scaleMix: 0.4, shearMix: 0.6, curve: 0.25, c2: 0, c3: 0.75, c4: 1 },
      { time: 1, rotateMix: 1, translateMix: 0.8, scaleMix: 0.1, shearMix: 0 },
    ])
    const { part } = convertSkeleton(raw, '4.x')
    const pick = (f: Record<string, unknown>) => ['mixRotate', 'mixX', 'mixY', 'mixScaleX', 'mixScaleY', 'mixShearY'].map((k) => f[k])
    for (const converted of [part, roundTrip(part)]) {
      const frames = mixFrames(converted)
      const close = (actual: unknown[], expected: number[]) => expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, 6))
      close(pick(frames[0]!), [0, 0.2, 0.2, 0.4, 0.4, 0.6])
      close(pick(frames[1]!), [1, 0.8, 0.8, 0.1, 0.1, 0])
      // 3.8 的字段不留在帧上
      expect(frames[0]).not.toHaveProperty('mixTranslate')
      // 六个分量各一条绝对曲线:取值从各自的起点走到各自的终点
      const beziers = frames[0]!['beziers'] as number[][]
      expect(beziers.length).toBe(6)
      close(beziers[1]!, [0.25, 0.2, 0.75, 0.8]) // mixX:0.2 → 0.8
      close(beziers[3]!, [0.25, 0.4, 0.75, 0.1]) // mixScaleX:0.4 → 0.1
      close(beziers[5]!, [0.25, 0.6, 0.75, 0]) // mixShearY:0.6 → 0
    }
  })

  it('⭐ 4.x → 3.8:两个轴的 mix 并成一个;两个轴一样的无损,不一样的取 X 轴的并报 loss', () => {
    const same = constrained('4.1.24', { mixRotate: 0.5, mixX: 0.25 }, [
      { time: 0, mixRotate: 0, mixX: 0.2, mixY: 0.2, mixScaleX: 0.4, mixScaleY: 0.4, mixShearY: 0.6 },
      { time: 1, mixRotate: 1, mixX: 0.8, mixY: 0.8, mixScaleX: 0.1, mixScaleY: 0.1, mixShearY: 0 },
    ])
    const down = convertSkeleton(same, '3.8')
    for (const converted of [down.part, roundTrip(down.part)]) {
      const frames = mixFrames(converted)
      ;[0, 0.2, 0.4, 0.6].forEach((v, i) => expect(frames[0]![['mixRotate', 'mixTranslate', 'mixScale', 'mixShear'][i]!]).toBeCloseTo(v, 6))
      ;[1, 0.8, 0.1, 0].forEach((v, i) => expect(frames[1]![['mixRotate', 'mixTranslate', 'mixScale', 'mixShear'][i]!]).toBeCloseTo(v, 6))
      expect(frames[0]).not.toHaveProperty('mixX')
    }
    expect(down.issues.filter((i) => i.level !== 'info')).toEqual([])

    // 帧上两个轴不一样
    const splitFrames = constrained('4.1.24', { mixRotate: 0.5, mixX: 0.25 }, [
      { time: 0, mixRotate: 0, mixX: 0.2, mixY: 0.9, mixScaleX: 0, mixScaleY: 0, mixShearY: 0 },
      { time: 1, mixRotate: 1, mixX: 0.8, mixY: 0.8, mixScaleX: 0, mixScaleY: 0, mixShearY: 0 },
    ])
    const lossy = convertSkeleton(splitFrames, '3.8')
    expect(levelsAt(lossy.issues, 'spin.transform[0]')).toEqual(['loss'])
    expect(mixFrames(lossy.part)[0]!['mixTranslate']).toBeCloseTo(0.2, 6)

    // 约束定义里两个轴不一样(真实骨架里有:位移 mix −3 / 0,3.8 里那根骨骼差 467 像素)
    const splitDefinition = constrained('4.1.24', { mixRotate: 0, mixX: -3, mixY: 0 }, [{ time: 0, mixRotate: 0, mixX: -3, mixY: -3 }])
    const reported = convertSkeleton(splitDefinition, '3.8').issues.filter((i) => i.path === 'transform.follow')
    expect(reported.map((i) => i.level)).toEqual(['loss'])
    expect(reported[0]!.message).toContain('-3 / 0')
  })
})

/**
 * 真实骨架(本机才有):redwine 有 X、Y 成对的单轴时间轴,cucumber 是插键最多的之一(194 → 552 个键)。
 * 全盘 1338 个 4.x 骨架都这么比过(外加两个版本的运行时),见 docs/SPINE-BINARY.md 第 11 节。
 */
const REAL_AXES = [
  'E:/UnityProject/Cooking12/Cooking12/Assets/Export/Hospital/Maps/Map104/Spine/redwine.skel.bytes',
  'E:/UnityProject/Cooking12/Cooking12/Assets/Export/OrderGame/spine/cucumber.skel.bytes',
]

describe.skipIf(!REAL_AXES.every(existsSync))('位移 / 缩放 / 斜切:真实骨架(本机才有)', () => {
  it.each(REAL_AXES)('4.1 → 3.8:每根骨骼的位移 / 缩放 / 斜切和原文件差在容差里 %s', (file) => {
    const raw = readSkeletonPart(new Uint8Array(readFileSync(file)))
    const { part, issues } = convertSkeleton(raw, '3.8')
    expect(issues.some((i) => i.message.includes('分段拟合') || i.message.includes('合成了一条'))).toBe(true)
    expect(issues.filter((i) => i.level === 'loss' && /\.(translate|scale|shear)\[/.test(i.path))).toEqual([])
    // 同一根骨骼每族只剩一条时间轴(重复的时间轴除外 —— 原文件里就有的)
    const worst = worstLocal(raw, roundTrip(part))
    expect(worst.translate).toBeLessThan(0.26)
    expect(worst.scale).toBeLessThan(0.0011)
    expect(worst.shear).toBeLessThan(0.06)
  })
})

/**
 * 真实骨架(在本机的游戏工程里,存在才跑)。这几个都拿两个版本的 Spine 运行时比过:
 * 3.8 的两个转成 4.1 之后,4.1 运行时里每根骨骼的世界矩阵和原文件在 3.8 运行时里的一致(之前 bone6 / lock2 的朝向最多差 180°)。
 * 这里验的是同一件事在求值器里成立,免得以后改坏了没人知道。
 */
const REAL_38 = [
  'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Activity/StageReward/Spine/Stage_rewards.skel.bytes',
  'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Prefabs/Activity/PiggyBank/Spine/safe.skel.bytes',
]
const REAL_41 = [
  // 0.67 秒里一步转 595° 的贝塞尔
  'E:/UnityProject/Cooking11/Cooking11/Assets/AssetsExports/ActivityEvents/DigTreasure/spine/chanzi.skel.bytes',
  // 首尾取值相同、中间有起伏的段很多
  'E:/UnityProject/Cooking12/Cooking12/Assets/Export/Hospital/Roles/magician/magician.skel.bytes',
]
const readReal = (file: string) => readSkeletonPart(new Uint8Array(readFileSync(file)))

describe.skipIf(![...REAL_38, ...REAL_41].every(existsSync))('rotate 时间轴:真实骨架(本机才有)', () => {
  it.each(REAL_38)('3.8 → 4.1 → 3.8:每一步每根骨骼的朝向和原文件一致 %s', (file) => {
    const raw = readReal(file)
    const { part, issues } = convertSkeleton(raw, '4.x')
    expect(issues.some((i) => i.level === 'info' && i.message.includes('180°'))).toBe(true)
    expect(issues.filter((i) => i.level !== 'info')).toEqual([])
    const up = roundTrip(part)
    expect(up.failure).toBeNull()
    expect(worstTurn(raw, up, 240)).toBeLessThan(0.01)
    // 展开之后每一步都在 3.8 的 [−180°, 180°) 里,回去不用再插键
    const back = roundTrip(convertSkeleton(up, '3.8').part)
    expect(back.animations.map((a) => a.timelines.filter((t) => t.kind === 'rotate').map((t) => t.frames.length)))
      .toEqual(raw.animations.map((a) => a.timelines.filter((t) => t.kind === 'rotate').map((t) => t.frames.length)))
    expect(worstTurn(raw, back, 240)).toBeLessThan(0.01)
  })

  it.each(REAL_41)('4.1 → 3.8:插键之后每根骨骼的朝向和原文件一致(按精确曲线求值) %s', (file) => {
    const raw = readReal(file)
    const { part, issues } = convertSkeleton(raw, '3.8')
    expect(issues.some((i) => i.level === 'info' && i.message.includes('插了'))).toBe(true)
    // rotate 没有拆不开的
    expect(issues.filter((i) => i.level === 'loss' && i.path.includes('rotate['))).toEqual([])
    const down = roundTrip(part)
    expect(down.failure).toBeNull()
    expect(worstTurn(raw, down, 240)).toBeLessThan(0.05)
  })
})
