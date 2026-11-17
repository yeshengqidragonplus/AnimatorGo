import { describe, expect, it } from 'vitest'
import { fitSharedCurves, isFolded, subCubic, type Track } from './sharedCurve.ts'

/**
 * 「每个分量各一条曲线」拟合成 3.8「所有分量共用一条曲线」的关键帧(sharedCurve.ts)。
 * 这里只验拟合本身的几条性质;接进版本转换之后的行为(照两个版本的规则求值逐点比)在 convert.test.ts。
 */

/** 一条从 (0, 0) 到 (1, to) 的贝塞尔轨迹,控制点给的是归一化的四个数 */
const eased = (to: number, [cx1, cy1, cx2, cy2]: readonly [number, number, number, number]): Track => ({
  times: [0, 1],
  values: [0, to],
  curves: [[cx1, cy1 * to, cx2, cy2 * to]],
})

describe('拟合成共用曲线', () => {
  it('各分量归一化之后是同一条曲线:不加键,共用的就是它', () => {
    const fit = fitSharedCurves([eased(100, [0.25, 0, 0.75, 1]), eased(-40, [0.25, 0, 0.75, 1])], 0, [0.25, 0.25])
    expect(fit.inserted).toBe(0)
    expect(fit.keys.map((k) => [k.time, k.values, k.curve])).toEqual([[0, [0, 0], 'bezier'], [1, [100, -40], undefined]])
    ;[0.25, 0, 0.75, 1].forEach((v, at) => expect(fit.keys[0]!.bezier![at]).toBeCloseTo(v, 6))
    expect(fit.worst).toBeLessThan(1e-3)
  })

  it('形状不同:劈到每一截都在容差里;容差越紧键越多', () => {
    const tracks = [eased(100, [0.8, 0, 0.9, 1]), eased(80, [0.1, 0, 0.2, 1])]
    const loose = fitSharedCurves(tracks, 0, [1, 1])
    const tight = fitSharedCurves(tracks, 0, [0.05, 0.05])
    for (const fit of [loose, tight]) {
      expect(fit.worst).toBeLessThanOrEqual(1)
      expect(fit.failed).toBe(0)
      expect(fit.keys.length).toBe(fit.inserted + 2)
      // 时刻递增,首尾是原来的键
      fit.keys.slice(1).forEach((k, i) => expect(k.time).toBeGreaterThan(fit.keys[i]!.time))
      expect(fit.keys[0]!.values).toEqual([0, 0])
      expect(fit.keys[fit.keys.length - 1]!.values).toEqual([100, 80])
    }
    expect(loose.inserted).toBeGreaterThan(0)
    expect(tight.inserted).toBeGreaterThan(loose.inserted)
  })

  it('变化小到看不出的分量不触发插键(容差是按取值量的,不是按曲线形状量的)', () => {
    // 第二个分量只变了 0.00003:形状再不一样,差也到不了容差 —— 以前按「归一化之后形状不同」判,这种会误报
    const fit = fitSharedCurves([eased(344, [0.25, 0, 0.75, 1]), eased(0.00003, [0.9, 0, 0.1, 1])], 0, [0.25, 0.25])
    expect(fit.inserted).toBe(0)
    expect(fit.worst).toBeLessThan(0.01)
  })

  it('各分量的键不在同一个时刻:时刻取并集,每个分量在别人的键上取自己那一刻的值;第一个键之前是中性值', () => {
    const x: Track = { times: [0, 1], values: [0, 100], curves: ['linear'] }
    const y: Track = { times: [0.5, 1], values: [2, 3], curves: ['linear'] }
    const fit = fitSharedCurves([x, y], 1, [0.25, 0.001])
    // y 在 0.5 之前停在中性值 1 上,到 0.5 跳到 2:跳变前补一个阶梯键
    expect(fit.keys.map((k) => k.curve)).toEqual(['linear', 'stepped', 'linear', undefined])
    expect(fit.keys.map((k) => k.values[1])).toEqual([1, 1, 2, 3])
    expect(fit.keys[1]!.time).toBeCloseTo(0.4999, 9)
    expect(fit.keys[1]!.values[0]).toBeCloseTo(49.99, 9)
    expect(fit.keys[2]!.values[0]).toBeCloseTo(50, 9)
  })

  it('在时间上折返的贝塞尔不劈:形状不同的记进 folded', () => {
    expect(isFolded(0, 1, 0.2, 0.8)).toBe(false)
    expect(isFolded(0, 1, 1.5, 0.8)).toBe(true)
    expect(isFolded(2, 3, 2.9, 1.5)).toBe(true)
    // 控制点出了段但时间还是单调的(真实数据:hammer,0 → 0.4667 秒,控制点 0.113 / −0.009)不算
    expect(isFolded(0, 0.4667, 0.113, -0.009)).toBe(false)
    // 控制点在段内但前后颠倒到折返(真实数据:chef_youngwoman,0 → 0.1333 秒,控制点 0.222 / 0.089)
    expect(isFolded(0, 0.1333, 0.222, 0.089)).toBe(true)
    const fit = fitSharedCurves([eased(100, [1.5, 0, 0.2, 1]), eased(40, [0.25, 0, 0.75, 1])], 0, [0.25, 0.25])
    expect(fit.inserted).toBe(0)
    expect(fit.folded).toBe(1)
    expect(fit.failed).toBe(0)
  })

  it('subCubic 取的是同一条曲线的一截:两截接起来、各自再取点,都落在原来的曲线上', () => {
    const p = [0, 30, -20, 100] as const
    const at = (c: readonly number[], s: number) => (1 - s) ** 3 * c[0]! + 3 * (1 - s) ** 2 * s * c[1]! + 3 * (1 - s) * s * s * c[2]! + s ** 3 * c[3]!
    const left = subCubic(p, 0, 0.3)
    const right = subCubic(p, 0.3, 1)
    expect(left[3]).toBeCloseTo(right[0], 12)
    for (const s of [0, 0.25, 0.5, 1]) {
      expect(at(left, s)).toBeCloseTo(at(p, 0.3 * s), 9)
      expect(at(right, s)).toBeCloseTo(at(p, 0.3 + 0.7 * s), 9)
    }
  })
})
