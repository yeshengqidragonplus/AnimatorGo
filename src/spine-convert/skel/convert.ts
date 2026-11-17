import type { SkeletonPart, SpineMajor } from '../../spine-format/binary/readSkeleton.ts'
import type { AnimationData, Timeline } from '../../spine-format/binary/readAnimations.ts'
import { IssueCollector, type ConversionIssue } from '../types.ts'
import { curveValuesOf, toAbsoluteBezier, toNormalizedBezier } from '../../spine-format/bezier.ts'
import { sequenceFrameAt, sequenceRegionName } from '../../spine-eval/sequence.ts'
import { rotationTurns38 } from '../../spine-eval/pose.ts'
import { describeTimeline, DUPLICATE_TIMELINE_MESSAGE, lastPerProperty } from '../../spine-format/duplicateTimelines.ts'
import { fitSharedCurves, isFolded, mix, subCubic, type Track } from './sharedCurve.ts'

/**
 * `.skel` 的版本转换。
 *
 * 读取器已经把一部分差异**归一化**成 4.x 的形状了(transform / path 约束的 mix
 * 拆分、骨骼时间轴类型),所以这里只需要处理剩下真正需要变形的部分:
 *
 * | 项目 | 升级 3.8 → 4.x | 降级 4.x → 3.8 |
 * |---|---|---|
 * | 文件头 hash | 字符串 → 8 字节(置零) | 8 字节 → 空字符串(不能是 null,3.8 的运行时读不了) |
 * | slot 颜色时间轴 | 打包 int → 分通道字节 | 反之 |
 * | 贝塞尔曲线 | 一条**归一化** → 每分量一条**绝对** | 反之,N 条取一条,可能有损 |
 * | bezierCount | 需要算出来 | 丢弃 |
 * | **rotate 时间轴** | **差到 180° 以上的键展开成连续的角度** | **3.8 表达不了的段中间插键** |
 * | 位移 / 缩放 / 斜切的曲线 | 同上「贝塞尔曲线」 | **两个分量各自的曲线拟合成共用的一条,贴不上的地方插键**(sharedCurve.ts) |
 * | 单轴时间轴 | —— | **3.8 没有:X、Y 两条合成一条双轴的**(各转成一条的话后一条把前一条盖掉) |
 * | sequence | 无 → null | **有则丢失** |
 *
 * ⚠️ 贝塞尔那一行不是「复制」那么简单 —— **两版的控制点坐标系不同**,
 * 3.8 是归一化的百分比,4.x 是绝对的时间与取值。照抄过去动画照播,
 * 但所有缓动都会变形。见 [bezier.ts](../../spine-format/bezier.ts)。
 *
 * ⚠️ rotate 那一行是**运行时的求值规则**不同,不是文件写法不同:3.8 相邻两帧之间走最短路径,4.x 写多少转多少。
 * 值照抄的话文件合法、动画照播,只是个别骨骼多转一圈 / 反着转。见下面「旋转」一节和 docs/CONSTRAINTS.md 第 5 节。
 * 带这种键的时间轴往返不再逐值相同(播放等价)。
 *
 * 见 [docs/SPINE-BINARY.md](../../../docs/SPINE-BINARY.md)。
 */

export interface SkelConversionResult {
  readonly part: SkeletonPart
  readonly issues: readonly ConversionIssue[]
}

/** 各时间轴的值分量数 —— 决定 4.x 要写几条贝塞尔 */
function componentsOf(kind: string): number {
  if (kind.startsWith('slotColor')) {
    return { slotColor1: 4, slotColor2: 3, slotColor3: 7, slotColor4: 6, slotColor5: 1 }[kind] ?? 1
  }
  switch (kind) {
    case 'color': return 4
    case 'twoColor': return 7
    case 'translate': case 'scale': case 'shear': return 2
    case 'ik': return 2
    case 'transform': return 6
    case 'path2': return 3
    case 'deform': return 1
    default: return 1
  }
}

/** 4.x 时间轴头里的贝塞尔总数 = 各帧曲线所占的分量数之和 */
function countBeziers(frames: readonly Record<string, unknown>[], components: number): number {
  let total = 0
  for (let i = 0; i < frames.length - 1; i++) {
    if (frames[i]!['curve'] === 'bezier') total += components
  }
  return total
}

// ─── 颜色编码 ────────────────────────────────────────────────────────────────

/** 0xRRGGBBAA → [r, g, b, a] */
function unpackRgba(color: number): number[] {
  return [(color >>> 24) & 0xff, (color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff]
}

/** 0x00RRGGBB → [r, g, b] */
function unpackRgb(color: number): number[] {
  return [(color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff]
}

function packRgba(bytes: readonly number[]): number {
  return (((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0) | 0
}

function packRgb(bytes: readonly number[]): number {
  return (bytes[0]! << 16) | (bytes[1]! << 8) | bytes[2]!
}

// ─── 曲线 ────────────────────────────────────────────────────────────────────

/**
 * 升级:3.8 的单条**归一化**曲线 → 4.x 每分量一条**绝对**曲线。
 *
 * ⚠️ 不只是复制。3.8 的控制点是「占该段时间/取值的百分比」,4.x 是绝对的时间和取值 ——
 * 直接抄过去动画照播,但**所有缓动都会变形**。见 [bezier.ts](../../spine-format/bezier.ts)。
 *
 * 各分量的取值范围不同,所以换算出来的 N 条曲线一般**互不相同**。
 */
function expandCurves(
  kind: string,
  frames: readonly Record<string, unknown>[],
  components: number,
  /** 帧上取值的字段名是哪个版本的。约束的 mix 时间轴先把帧改成 4.x 的形状再换算,传 false */
  is38Names = true,
): Record<string, unknown>[] {
  return frames.map((frame, i) => {
    if (frame['curve'] !== 'bezier') return frame
    const single = (frame['beziers'] as number[][])[0]!
    const next = frames[i + 1]

    // 取值空间一致(deform)或没有数值可插值时不换算,原样复制
    const from = next === undefined ? null : curveValuesOf(kind, frame, is38Names)
    const to = next === undefined ? null : curveValuesOf(kind, next, is38Names)
    if (from === null || to === null) {
      return { ...frame, beziers: Array.from({ length: components }, () => [...single]) }
    }

    const t0 = frame['time'] as number
    const t1 = next!['time'] as number
    return {
      ...frame,
      beziers: Array.from({ length: components }, (_, c) =>
        toAbsoluteBezier(single, t0, from[c] ?? 0, t1, to[c] ?? 0),
      ),
    }
  })
}

/**
 * 降级:4.x 每分量一条**绝对**曲线 → 3.8 单条**归一化**曲线。
 *
 * 先各自归一化再比较 —— 各分量取值范围不同,绝对值几乎必然不等,
 * 直接比会把「形状其实一样」的情况也报成有损。
 *
 * 代表分量取**取值变化最大**的那个:首尾取值相同的分量归一化没有意义,
 * 拿它当代表会把曲线丢成一条直线。
 *
 * ⚠️ **首尾取值相同、中间有起伏的段 3.8 表达不了**:3.8 的曲线是「百分比 × 首尾差值」,差值为 0 怎么画都不动;
 * 4.x 的控制点是绝对取值,两个一样的键之间可以鼓出去再回来(真实骨架里不少:magician 的 hand_L4 在 0° → 0° 之间摆到 44°)。
 * rotate 的这种段进来之前已经插键拆开了(`splitRotations`);位移 / 缩放 / 斜切根本不走这里,走 `downgradeAxes`
 * (把两个分量各自的曲线拟合成共用曲线的关键帧,形状不同、中间有起伏都在容差里贴上)。
 * 剩下走这里的是 slot 颜色、约束的 mix、deform:它们的这种段还是变成不动,报 `flattened`;分量形状不同的只留一条,报 `report`。
 *
 * `report` / `flattened` 每条时间轴只调一次 —— 逐帧报会刷屏,而用户关心的是
 * 「哪条时间轴受影响」,不是「第几帧」。
 */
function collapseCurves(
  kind: string,
  frames: readonly Record<string, unknown>[],
  report: () => void,
  flattened: () => void,
): Record<string, unknown>[] {
  return frames.map((frame, i) => {
    if (frame['curve'] !== 'bezier') return frame
    const beziers = frame['beziers'] as number[][]
    const next = frames[i + 1]

    const from = next === undefined ? null : curveValuesOf(kind, frame, false)
    const to = next === undefined ? null : curveValuesOf(kind, next, false)
    if (from === null || to === null) {
      if (beziers.some((b) => b.some((n, at) => n !== beziers[0]![at]))) report()
      return { ...frame, beziers: [[...beziers[0]!]] }
    }

    const t0 = frame['time'] as number
    const t1 = next!['time'] as number
    const normalized = beziers.map((b, c) => toNormalizedBezier(b, t0, from[c] ?? 0, t1, to[c] ?? 0))
    if (beziers.some((b, c) => isBump(from[c] ?? 0, to[c] ?? 0, b))) flattened()

    let best = 0
    let bestSpan = -1
    beziers.forEach((_, c) => {
      const span = Math.abs((to[c] ?? 0) - (from[c] ?? 0))
      if (span > bestSpan) {
        bestSpan = span
        best = c
      }
    })

    const chosen = normalized[best]!
    // 取值不变的分量归一化后是全 0,不算「形状不同」
    const differs = normalized.some(
      (n, c) => Math.abs((to[c] ?? 0) - (from[c] ?? 0)) > 1e-9 && n.some((v, at) => Math.abs(v - chosen[at]!) > 1e-6),
    )
    if (differs) report()
    return { ...frame, beziers: [[...chosen]] }
  })
}

/** 造一个「同一条时间轴只报一次」的回调 */
function onceReporter(issues: IssueCollector, where: string, message: string): () => void {
  let reported = false
  return () => {
    if (reported) return
    reported = true
    issues.loss(where, message)
  }
}

const CURVE_COLLAPSE_MESSAGE =
  '各分量的贝塞尔曲线形状不同,3.8 每条时间轴只能存一条,已取取值变化最大的那个分量'

const CURVE_FLAT_MESSAGE =
  '首尾取值相同的贝塞尔段在 4.x 里中间有起伏,3.8 的曲线是「百分比 × 首尾差值」表达不了 —— 这一段在 3.8 里不动'

/** 控制点离首尾取值不到这么多的当它是平的(度 / 像素 / 0..1 的 mix 和颜色) */
const CURVE_FLAT_EPS = 1e-3

/** 首尾取值相同(3.8 里差值为 0)、控制点却不在这个值上:中间有起伏的贝塞尔段。`bezier` 是 4.x 的绝对控制点 */
function isBump(from: number, to: number, bezier: readonly number[]): boolean {
  return Math.abs(to - from) <= 1e-9 && Math.max(Math.abs(bezier[1]! - from), Math.abs(bezier[3]! - from)) > CURVE_FLAT_EPS
}

// ─── 约束的 mix 时间轴 ───────────────────────────────────────────────────────
//
// transform / path 约束的位移、缩放 mix:3.8 两个轴共用一个,4.x 每个轴一个。约束**定义**读进来时已经归一化成 4.x 的形状;
// **时间轴的帧**没有 —— 帧上取值的字段名跟着版本走。转换时要改成目标版本的字段:不改的话写出器按目标版本的字段名
// 取不到值,写进文件的是 NaN(实测,两个方向都是;4.x 的 409 条 transform 时间轴降级后 mix 全坏)。

/** 两个版本的字段名;`from38[c]` = 4.x 的第 c 个分量对应 3.8 的第几个 */
const MIX_TIMELINES: Record<string, { v38: readonly string[]; v4: readonly string[]; from38: readonly number[] }> = {
  transform: { v38: ['mixRotate', 'mixTranslate', 'mixScale', 'mixShear'], v4: ['mixRotate', 'mixX', 'mixY', 'mixScaleX', 'mixScaleY', 'mixShearY'], from38: [0, 1, 1, 2, 2, 3] },
  path2: { v38: ['mixRotate', 'mixTranslate'], v4: ['mixRotate', 'mixX', 'mixY'], from38: [0, 1, 1] },
}

/** 升级:3.8 的一个 mix 抄给 4.x 的两个轴 */
function upgradeMixFrames(kind: string, frames: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const { v38, v4, from38 } = MIX_TIMELINES[kind]!
  return frames.map((frame) => {
    const out: Record<string, unknown> = { ...frame }
    for (const name of v38) delete out[name]
    v4.forEach((name, c) => { out[name] = frame[v38[from38[c]!]!] })
    return out
  })
}

/** 降级:4.x 两个轴的 mix 并成 3.8 的一个(取 X 轴的)。`split` = 有的帧两个轴不一样,3.8 表达不了 */
function downgradeMixFrames(kind: string, frames: readonly Record<string, unknown>[]): { frames: Record<string, unknown>[]; split: boolean } {
  const { v38, v4, from38 } = MIX_TIMELINES[kind]!
  let split = false
  const out = frames.map((frame) => {
    const converted: Record<string, unknown> = { ...frame }
    for (const name of v4) delete converted[name]
    v38.forEach((name, k) => {
      const sources = v4.filter((_, c) => from38[c] === k)
      converted[name] = frame[sources[0]!]
      if (sources.some((source) => frame[source] !== frame[sources[0]!])) split = true
    })
    return converted
  })
  return { frames: out, split }
}

// ─── 旋转 ────────────────────────────────────────────────────────────────────
//
// ⚠️ 两个版本的运行时对 rotate 时间轴的求值不一样(拿两边的运行时实测的,见 docs/CONSTRAINTS.md 第 5 节):
//
//   3.8  相邻两帧之间走最短路径 —— 差值折到 [−180°, 180°) 再插值,曲线作用在折过的差值上
//   4.x  不折,关键帧写多少转多少
//
// 值照抄的话文件合法、动画照播,但差到 180° 以上的两帧在另一个版本里多转一圈 / 反着转。
// 所以这是版本之间真正变了的东西,两个方向都要改写;只动有这种键的时间轴,别的原样透传。

const ROTATE_UNWRAP_MESSAGE =
  '相邻两帧差到 180° 以上:3.8 走最短路径、4.x 写多少转多少,关键帧已改写成连续的角度(播放等价,数值不再和原文件逐值相同)'

/**
 * 升级:3.8 的 rotate 时间轴展开成连续的角度 —— 每一步 = 3.8 运行时实际转过的角度。没有要改的返回 null。
 *
 * 做法是给关键帧的值加整圈(±360° 的倍数),朝向不变;换算贝塞尔要在这之后(绝对控制点按展开后的取值算)。
 * 阶梯键到下一帧是跳变、不插值,不用展开:下一帧照原值写,再往后的键接着它算 —— 整圈的偏移在这里归零,改动不往后拖。
 * 引擎导出那边同一件事在 prepare.ts 的 `unwrapRotations`(跨阶梯也展开,给只会直接插值的引擎用)。
 */
function unwrapRotate38(frames: readonly Record<string, unknown>[]): Record<string, unknown>[] | null {
  let changed = false
  let offset = 0
  const out = frames.map((f, i) => {
    if (i === 0) return f
    const previous = frames[i - 1]!
    if (previous['curve'] === 'stepped') offset = 0
    else offset -= 360 * rotationTurns38(Number(previous['value']), Number(f['value']))
    if (offset === 0) return f
    changed = true
    return { ...f, value: Number(f['value']) + offset }
  })
  return changed ? out : null
}

/** 降级插键时每一步最多转这么多度 —— 比 180° 留出余量:float32 的舍入,以及正好 180° 的一步 3.8 是按 −180° 转的 */
const ROTATE_SPLIT_LIMIT = 175
/** 一段贝塞尔最多拆成这么多截;还压不进去的(取值不是有限数之类)报 loss */
const ROTATE_SPLIT_MAX = 256

/**
 * 降级:4.x 的 rotate 时间轴里 3.8 表达不了的段,中间插键拆开。两种:
 *
 * - **相邻两帧差到 180° 以上**(3.8 一定走近路):把每一步压到 180° 以内
 * - **首尾取值相同、中间有起伏的贝塞尔段**(3.8 的曲线是「百分比 × 首尾差值」,差值为 0 就不动):拆到每一截的首尾不一样
 *
 * 怎么拆:
 *
 * - 线性段:按时间均分,插在直线上 —— 和原来逐点相同
 * - 贝塞尔段:把这条三次曲线按参数均分成几截(`subCubic`),每截还是一条三次曲线,首尾就是插进去的键 —— 曲线本身不变。
 *   先按「刚好够」的截数试,缓动把大半的角度挤在中间一截时不够,往上加
 * - 阶梯段:跳变,不插值,不用动
 *
 * 出来的还是 4.x 的形状(绝对控制点),后面照常走 `collapseCurves` 归一化。`wide` / `bumps` 是两种情况各插了几个键;
 * `failed` 是拆不开、只好照抄的段数(调用方报 loss)。
 *
 * ⚠️ 运行时的贝塞尔是折线近似(每条曲线 10 截)。一条曲线拆成 n 条之后是 10n 截,比原来贴得更紧 —— 所以拆过的段在
 * 3.8 运行时里和 4.x 运行时里**不是逐点相同**,差的就是 4.x 那 10 截折线离真曲线的距离(转得越多、缓动越猛差得越多)。
 * 按精确曲线求值两边一致;和本项目导出到引擎用精确曲线是同一个取舍。
 */
function splitRotations(frames: readonly Record<string, unknown>[]): { frames: Record<string, unknown>[]; wide: number; bumps: number; failed: number } {
  const out: Record<string, unknown>[] = []
  let wide = 0
  let bumps = 0
  let failed = 0
  frames.forEach((frame, i) => {
    const next = frames[i + 1]
    if (next === undefined || frame['curve'] === 'stepped') {
      out.push(frame)
      return
    }
    const t0 = Number(frame['time'])
    const t1 = Number(next['time'])
    const v0 = Number(frame['value'])
    const v1 = Number(next['value'])
    const bezier = frame['curve'] === 'bezier' ? ((frame['beziers'] as number[][] | undefined)?.[0] ?? null) : null
    // 3.8 的运行时会把这一步折掉 = 差到 180° 以上
    const folds = rotationTurns38(v0, v1) !== 0
    const bump = !folds && bezier !== null && isBump(v0, v1, bezier)
    if ((!folds && !bump) || !(t1 > t0)) {
      out.push(frame)
      return
    }
    // 在时间上折返的贝塞尔(时间控制点出了这一段、出到时间不再单调,见 sharedCurve.ts 的 isFolded)拆不了
    if (bezier !== null && isFolded(t0, t1, bezier[0]!, bezier[2]!)) {
      failed++
      out.push(frame)
      return
    }
    const least = Math.max(2, Math.ceil(Math.abs(v1 - v0) / ROTATE_SPLIT_LIMIT))
    // 没有曲线数据的当线性(直线也是一条三次曲线:控制点在三等分处)
    const times: [number, number, number, number] = bezier === null ? [t0, mix(t0, t1, 1 / 3), mix(t0, t1, 2 / 3), t1] : [t0, bezier[0]!, bezier[2]!, t1]
    const values: [number, number, number, number] = bezier === null ? [v0, mix(v0, v1, 1 / 3), mix(v0, v1, 2 / 3), v1] : [v0, bezier[1]!, bezier[3]!, v1]

    let pieces: Record<string, unknown>[] | null = null
    for (let count = least; count <= ROTATE_SPLIT_MAX && pieces === null; count++) {
      const candidate: Record<string, unknown>[] = []
      let fits = true
      for (let k = 0; k < count && fits; k++) {
        const x = subCubic(times, k / count, (k + 1) / count)
        const y = subCubic(values, k / count, (k + 1) / count)
        // 首尾用原来的键(一位不差),中间的键是曲线上的点
        const from = k === 0 ? v0 : y[0]
        const to = k === count - 1 ? v1 : y[3]
        const start = k === 0 ? t0 : x[0]
        const end = k === count - 1 ? t1 : x[3]
        const step = to - from
        fits = Number.isFinite(step) && Math.abs(step) <= ROTATE_SPLIT_LIMIT
          // 文件里的时刻是 float32:两个键不能落到同一个时刻上
          && Math.fround(end) > Math.fround(start)
          // 拆出来的这一截自己又是「首尾相同、中间有起伏」的话还是表达不了 —— 换个截数
          && (bezier === null || !isBump(from, to, [0, y[1], 0, y[2]]))
        if (!fits) break
        candidate.push({
          ...(k === 0 ? frame : { time: start, value: from }),
          ...(bezier === null ? { curve: 'linear' } : { curve: 'bezier', beziers: [[x[1], y[1], x[2], y[2]]] }),
        })
      }
      if (fits) pieces = candidate
      // 线性段按「刚好够」的截数一定压得进去;压不进去就是时刻挤不开,再多截也没用
      if (bezier === null) break
    }
    if (pieces === null) {
      failed++
      out.push(frame)
      return
    }
    if (folds) wide += pieces.length - 1
    else bumps += pieces.length - 1
    out.push(...pieces)
  })
  return { frames: out, wide, bumps, failed }
}

// ─── 时间轴 ──────────────────────────────────────────────────────────────────

function upgradeTimeline(t: Timeline, issues: IssueCollector): Timeline {
  // slot 颜色:打包 int → 分通道字节
  if (t.kind === 'color' || t.kind === 'twoColor') {
    const kind = t.kind === 'color' ? 'slotColor1' : 'slotColor3'
    const components = componentsOf(kind)
    // 先按 3.8 的形状换算曲线,再改帧的形状 —— 换算要读原来的 colors
    const frames = expandCurves(t.kind, t.frames, components).map((f) => {
      const colors = f['colors'] as number[]
      const bytes =
        t.kind === 'color'
          ? unpackRgba(colors[0]!)
          : [...unpackRgba(colors[0]!), ...unpackRgb(colors[1]!)]
      const { colors: _drop, ...rest } = f
      return { ...rest, color: bytes }
    })
    return { kind, owner: t.owner, frames, bezierCount: countBeziers(frames, components) }
  }

  if (t.kind === 'attachment' || t.kind === 'drawOrder' || t.kind === 'event') {
    return { ...t, bezierCount: -1 }
  }

  // 约束的 mix:先把帧改成 4.x 的形状(一个 mix 抄给两个轴),再按 4.x 的字段换算每个分量的曲线
  if (t.kind in MIX_TIMELINES) {
    const components = MIX_TIMELINES[t.kind]!.v4.length
    const frames = expandCurves(t.kind, upgradeMixFrames(t.kind, t.frames), components, false)
    return { kind: t.kind, owner: t.owner, frames, bezierCount: countBeziers(frames, components) }
  }

  // deform 的帧套了一层(skin/attachment 包装)
  if (t.kind === 'deform') {
    const wrapper = t.frames[0] as Record<string, unknown>
    const inner = expandCurves(t.kind, wrapper['frames'] as Record<string, unknown>[], 1)
    return {
      kind: t.kind,
      owner: t.owner,
      frames: [{ ...wrapper, frames: inner }],
      bezierCount: countBeziers(inner, 1),
    }
  }

  const components = componentsOf(t.kind)
  let source = t.frames
  if (t.kind === 'rotate') {
    // 先展开、再换算曲线:贝塞尔的绝对控制点要按展开后的取值算(3.8 的曲线作用在折过的差值上)
    const unwrapped = unwrapRotate38(t.frames)
    if (unwrapped !== null) {
      source = unwrapped
      issues.add('info', `rotate[${t.owner}]`, ROTATE_UNWRAP_MESSAGE)
    }
  }
  const frames = expandCurves(t.kind, source, components)
  return { kind: t.kind, owner: t.owner, frames, bezierCount: countBeziers(frames, components) }
}

// ─── 位移 / 缩放 / 斜切 ──────────────────────────────────────────────────────
//
// 这三族时间轴有 x、y 两个分量。4.x 每个分量一条曲线,还可以拆成两条单轴时间轴(translateX / translateY …);
// 3.8 只有双轴的、两个分量共用一条曲线。降级时把两个分量各自的轨迹拟合成共用曲线的关键帧(sharedCurve.ts),贴不上的地方插键。

type AxisFamily = 'translate' | 'scale' | 'shear'

/** 每族的中性值(时间轴的值是相对 setup 的偏移;缩放是倍数)、拟合的容差和它的单位 */
const AXIS_FAMILIES: Record<AxisFamily, { neutral: number; tolerance: number; unit: string }> = {
  translate: { neutral: 0, tolerance: 0.25, unit: ' 像素' },
  scale: { neutral: 1, tolerance: 0.001, unit: '(缩放倍数)' },
  shear: { neutral: 0, tolerance: 0.05, unit: '°' },
}

/** 4.x 的单轴时间轴属于哪一族、哪个分量 */
const SINGLE_AXIS: Record<string, { family: AxisFamily; axis: 0 | 1 }> = {
  translateX: { family: 'translate', axis: 0 },
  translateY: { family: 'translate', axis: 1 },
  scaleX: { family: 'scale', axis: 0 },
  scaleY: { family: 'scale', axis: 1 },
  shearX: { family: 'shear', axis: 0 },
  shearY: { family: 'shear', axis: 1 },
}

const NO_KEYS: Track = { times: [], values: [], curves: [] }

/** 时间轴的一个分量(4.x 的帧:`field` 是取值的字段名,`component` 是它的贝塞尔在 beziers 里的下标) */
function trackOf(frames: readonly Record<string, unknown>[], field: string, component: number): Track {
  return {
    times: frames.map((f) => Number(f['time'])),
    values: frames.map((f) => Number(f[field])),
    curves: frames.slice(0, -1).map((f) => {
      if (f['curve'] === 'stepped') return 'stepped'
      const beziers = f['curve'] === 'bezier' ? (f['beziers'] as number[][] | undefined) : undefined
      return beziers?.[Math.min(component, beziers.length - 1)] ?? 'linear'
    }),
  }
}

/**
 * 降级:一根骨骼的位移 / 缩放 / 斜切 → 3.8 的一条双轴时间轴。来源是一条双轴的(`both`),或者一两条单轴的(`x` / `y`,
 * 缺的那个分量停在中性值上)。
 */
function downgradeAxes(
  family: AxisFamily,
  owner: number,
  source: { readonly both?: Timeline; readonly x?: Timeline; readonly y?: Timeline },
  issues: IssueCollector,
): Timeline {
  const { neutral, tolerance, unit } = AXIS_FAMILIES[family]
  const where = `${family}[${owner}]`
  const tracks =
    source.both !== undefined
      ? [trackOf(source.both.frames, 'x', 0), trackOf(source.both.frames, 'y', 1)]
      : [source.x === undefined ? NO_KEYS : trackOf(source.x.frames, 'value', 0), source.y === undefined ? NO_KEYS : trackOf(source.y.frames, 'value', 0)]

  if (source.both === undefined) {
    if (source.x !== undefined && source.y !== undefined) {
      issues.add('info', where, '3.8 没有单轴时间轴:X、Y 两条合成了一条双轴的,键的时刻取两条的并集(各转成一条的话,3.8 里后一条会把前一条整个盖掉)')
    } else {
      issues.add('info', `${(source.x ?? source.y)!.kind}[${owner}]`, `3.8 没有单轴时间轴,已转成双轴并把另一轴填为中性值 ${neutral}(播放等价)`)
    }
  }

  const fit = fitSharedCurves(tracks, neutral, [tolerance, tolerance])
  // ⚠️ 提示语里不带每条时间轴各自的数字(插了几个键、差多少):命令行按「同一句话」把受影响的时间轴归成一组,带了数字就一条一组、刷屏
  if (fit.inserted > 0) {
    // 只有一个分量在动的(单轴、或者另一个分量是平的)插键之后是精确的;两个分量形状不同的是在容差里拟合
    const exact = fit.worst <= 1e-6
    issues.add(
      exact ? 'info' : 'approximated',
      where,
      'x、y 两个分量的曲线 3.8 共用一条表达不了(形状不同,或者首尾取值相同、中间有起伏):已插键分段拟合,'
        + (exact ? '播放等价' : `每个分量和原来的曲线差在 ${tolerance}${unit}以内`),
    )
  }
  if (fit.failed > 0) {
    issues.loss(where, `有 ${fit.failed} 段 x、y 两个分量的曲线差得太远,插键到头还是贴不上 —— 最多差 ${(fit.worst * tolerance).toPrecision(2)}${unit}`)
  }
  if (fit.folded > 0) {
    issues.loss(where, '有贝塞尔段在时间上折返(时间控制点出了这一段),没法插键拟合 —— 这几段 x、y 两个分量的曲线不一样,3.8 里只有取值变化大的那个分量是对的')
  }

  const frames = fit.keys.map((key) => ({
    time: key.time,
    x: key.values[0]!,
    y: key.values[1]!,
    ...(key.curve === undefined ? {} : key.curve === 'bezier' ? { curve: 'bezier', beziers: [[...key.bezier!]] } : { curve: key.curve }),
  }))
  return { kind: family, owner, frames, bezierCount: -1 }
}

/**
 * 降级一条动画的全部时间轴。位移 / 缩放 / 斜切按「骨骼 + 族」处理(X、Y 两条单轴的要合成一条),别的一条一条转。
 */
function downgradeTimelines(timelines: readonly Timeline[], issues: IssueCollector): Timeline[] {
  const familyOf = (t: Timeline): AxisFamily | undefined => SINGLE_AXIS[t.kind]?.family ?? (t.kind in AXIS_FAMILIES ? (t.kind as AxisFamily) : undefined)
  // 同一根骨骼同一族的时间轴(下标)
  const groups = new Map<string, number[]>()
  timelines.forEach((t, i) => {
    const family = familyOf(t)
    if (family === undefined) return
    const key = `${t.owner}:${family}`
    groups.set(key, [...(groups.get(key) ?? []), i])
  })

  const out: Timeline[] = []
  const merged = new Set<number>()
  timelines.forEach((t, i) => {
    if (merged.has(i)) return
    const family = familyOf(t)
    if (family === undefined) {
      const converted = downgradeTimeline(t, issues)
      if (converted !== null) out.push(converted)
      return
    }
    const single = SINGLE_AXIS[t.kind]
    if (single === undefined) {
      out.push(downgradeAxes(family, t.owner, { both: t }, issues))
      return
    }
    const members = groups.get(`${t.owner}:${family}`)!
    const partner = members.find((m) => m !== i && SINGLE_AXIS[timelines[m]!.kind]?.axis === 1 - single.axis)
    if (members.length === 2 && partner !== undefined) {
      // 正好一条 X、一条 Y:合成一条,放在先出现的那条的位置上
      merged.add(partner)
      out.push(downgradeAxes(family, t.owner, single.axis === 0 ? { x: t, y: timelines[partner]! } : { x: timelines[partner]!, y: t }, issues))
      return
    }
    if (members.length > 1) {
      // 同一族里还有别的(重复的单轴,或者单轴和双轴混着):4.x 里各管各的分量,3.8 里每条都是双轴的,后面的把前面的整个盖掉
      issues.loss(`${t.kind}[${t.owner}]`, `这根骨骼的${family}有 ${members.length} 条时间轴(单轴和双轴混着,或者同一个轴有重复的),合不成一条 —— 3.8 里后面的会把前面的整个盖掉`)
    }
    out.push(downgradeAxes(family, t.owner, single.axis === 0 ? { x: t } : { y: t }, issues))
  })
  return out
}

function downgradeTimeline(t: Timeline, issues: IssueCollector): Timeline | null {
  const where = `${t.kind}[${t.owner}]`
  const collapsed = onceReporter(issues, where, CURVE_COLLAPSE_MESSAGE)
  const flattened = onceReporter(issues, where, CURVE_FLAT_MESSAGE)

  // slot 颜色:分通道字节 → 打包 int
  if (t.kind.startsWith('slotColor')) {
    const type = Number(t.kind.replace('slotColor', ''))
    if (type === 2 || type === 4 || type === 5) {
      issues.add(
        'approximated',
        where,
        '3.8 没有只改部分通道的颜色时间轴,已补齐为完整 RGBA',
      )
    }
    const twoColor = type === 3 || type === 4
    const frames = collapseCurves(t.kind, t.frames, collapsed, flattened).map((f) => {
      const c = f['color'] as number[]
      // 缺的通道补 255(不透明白),这是 3.8 里的中性值
      const rgba = [c[0] ?? 255, c[1] ?? 255, c[2] ?? 255, type === 5 ? c[0]! : (c[3] ?? 255)]
      const colors = twoColor ? [packRgba(rgba), packRgb(c.slice(4))] : [packRgba(rgba)]
      const { color: _drop, ...rest } = f
      return { ...rest, colors }
    })
    return { kind: twoColor ? 'twoColor' : 'color', owner: t.owner, frames, bezierCount: -1 }
  }

  if (t.kind === 'attachment' || t.kind === 'drawOrder' || t.kind === 'event') {
    return { ...t, bezierCount: -1 }
  }

  // 约束的 mix:先合并曲线(按 4.x 的字段取值),再把帧改成 3.8 的形状
  if (t.kind in MIX_TIMELINES) {
    const mixes = downgradeMixFrames(t.kind, collapseCurves(t.kind, t.frames, collapsed, flattened))
    if (mixes.split) issues.loss(where, 'X、Y 两个轴的 mix 不一样(4.x 每个轴一个),3.8 两个轴共用一个 —— 取了 X 轴的,另一个轴在 3.8 里不对')
    return { kind: t.kind, owner: t.owner, frames: mixes.frames, bezierCount: -1 }
  }

  if (t.kind === 'sequence') {
    const wrapper = t.frames[0] as Record<string, unknown>
    issues.loss(`sequence[${t.owner}].${String(wrapper['attachment'])}`, '3.8 没有序列帧时间轴,已丢弃 —— 该部件停在 setup 那一帧')
    return null
  }

  if (t.kind === 'deform') {
    const wrapper = t.frames[0] as Record<string, unknown>
    const inner = collapseCurves(t.kind, wrapper['frames'] as Record<string, unknown>[], collapsed, flattened)
    return { kind: t.kind, owner: t.owner, frames: [{ ...wrapper, frames: inner }], bezierCount: -1 }
  }

  let source = t.frames
  if (t.kind === 'rotate') {
    // 先插键、再归一化曲线:插出来的每一截各有各的首尾取值
    const split = splitRotations(t.frames)
    source = split.frames
    if (split.wide > 0) {
      issues.add('info', where, `相邻两帧差到 180° 以上:4.x 写多少转多少、3.8 一定走最短路径,已在中间插了 ${split.wide} 个键把每一步压到 180° 以内(播放等价)`)
    }
    if (split.bumps > 0) {
      issues.add('info', where, `首尾取值相同、中间有起伏的贝塞尔段:3.8 的曲线是「百分比 × 首尾差值」,差值为 0 就不动了,已在中间插了 ${split.bumps} 个键拆开(播放等价)`)
    }
    if (split.failed > 0) {
      issues.loss(where, `有 ${split.failed} 段 3.8 表达不了、插键也拆不开(两帧挨得太近、贝塞尔在时间上折返,或取值不是有限数),照抄了 —— 3.8 里这几段转的方向 / 圈数和 4.x 不一样,或者不动`)
    }
  }
  const frames = collapseCurves(t.kind, source, collapsed, flattened)
  return { kind: t.kind, owner: t.owner, frames, bezierCount: -1 }
}

function convertAnimation(
  anim: AnimationData,
  toMajor: SpineMajor,
  issues: IssueCollector,
): AnimationData {
  return issues.scoped(anim.name, () => {
    const timelines = toMajor === '4.x' ? anim.timelines.map((t) => upgradeTimeline(t, issues)) : downgradeTimelines(anim.timelines, issues)
    // 时间轴重新生成过(降级会丢 sequence),原文件头里的总数不再对应 —— 丢掉,写 4.x 时现算
    const { timelineCount: _stale, ...rest } = anim
    return { ...rest, timelines }
  })
}

// ─── 入口 ────────────────────────────────────────────────────────────────────

/** 目标版本号写进文件头。Spine 只看前两段,补丁号取各版本的常见值。 */
const VERSION_STRING: Record<SpineMajor, string> = { '3.8': '3.8.95', '4.x': '4.1.23' }

export function convertSkeleton(
  part: SkeletonPart,
  toMajor: SpineMajor,
  targetVersion?: string,
): SkelConversionResult {
  const issues = new IssueCollector()

  if (part.header.major === toMajor) {
    return { part, issues: issues.all }
  }

  // hash 是内容校验和,跨版本无法沿用 —— 置零。Spine 运行时只拿它做缓存比对,
  // 置零不影响播放,但要说明,免得有人以为是数据损坏。
  issues.add('info', 'header.hash', '版本变更后原 hash 失效,已置零(仅用于缓存比对,不影响播放)')

  if (toMajor === '4.x') {
    issues.add('info', 'header', '升级方向:3.8 的每条曲线换算到各分量上、差到 180° 以上的旋转键展开成连续的角度,播放无损')
  } else {
    issues.add('info', 'header', '降级方向:4.x 独有的特性无法完整表达,详见其余条目')

    const withSequence = part.skins.flatMap((s) =>
      s.slots.flatMap((e) => e.attachments.filter((a) => a.sequence !== null)),
    )
    for (const a of withSequence) {
      issues.loss(`skin.${a.key}`, 'sequence 是 4.1 新增特性,3.8 没有对应物 —— 改成只用 setup 那一帧的图')
    }

    // 约束定义里位移 / 缩放的 mix:4.x 每个轴一个,3.8 两个轴共用一个(写出时取 X 轴的)。两个轴不一样的 3.8 放不下,
    // 受约束的骨骼位置 / 缩放就不对(实测:Middle_aged_female 的 KB,位移 mix −3 / 0,3.8 里差 467 像素)
    for (const c of part.transform) {
      if (c.mixX !== c.mixY || c.mixScaleX !== c.mixScaleY) {
        issues.loss(`transform.${c.name}`, `X、Y 两个轴的 mix 不一样(位移 ${c.mixX} / ${c.mixY},缩放 ${c.mixScaleX} / ${c.mixScaleY}),3.8 两个轴共用一个 —— 取了 X 轴的,受约束的骨骼在 3.8 里位置 / 缩放不对`)
      }
    }
    for (const c of part.path) {
      if (c.mixX !== c.mixY) issues.loss(`path.${c.name}`, `X、Y 两个轴的位移 mix 不一样(${c.mixX} / ${c.mixY}),3.8 两个轴共用一个 —— 取了 X 轴的,受约束的骨骼在 3.8 里位置不对`)
    }
  }

  const header = {
    ...part.header,
    major: toMajor,
    version: targetVersion ?? VERSION_STRING[toMajor],
    // ⚠️ 3.8 这边写空字符串,不能写 null:3.8 的运行时(spine-csharp)读到 null 的 hash 直接抛 NullReferenceException,
    // 整个骨架加载不了(实测:MX2_cat 4.1 → 3.8 的产物就是这样;换成空字符串或任意字符串都能读)
    hash: toMajor === '4.x' ? '0000000000000000' : '',
  }

  const animations = part.animations.map((a) => convertAnimation(a, toMajor, issues))

  // 降级时清掉 sequence(升级方向 3.8 本来就是 null)。
  // ⚠️ 光清字段不够:4.1 的 path 是**基名**(`left-wing`),图集里只有 `left-wing01`…`left-wing09`,
  // 3.8 运行时会因为找不到区域直接加载失败。所以 path 改成 setup 那一帧的区域名,3.8 里显示一张静态图。
  const strings = [...part.strings]
  const stringRef = (value: string): number => {
    const found = strings.indexOf(value)
    if (found >= 0) return found + 1 // 下标 0 表示 null,表项从 1 数起
    strings.push(value)
    return strings.length
  }
  const skins =
    toMajor === '3.8'
      ? part.skins.map((s) => ({
          ...s,
          slots: s.slots.map((e) => ({
            ...e,
            attachments: e.attachments.map((a) => {
              if (a.sequence === null) return a
              const base = (a.data['path'] as string | null | undefined) ?? a.name
              const path = sequenceRegionName(base, a.sequence, sequenceFrameAt(undefined, a.sequence, 0))
              return { ...a, sequence: null, data: { ...a.data, path, pathIndex: stringRef(path) } }
            }),
          })),
        }))
      : part.skins

  return { part: { ...part, header, strings, skins, animations }, issues: issues.all }
}

/**
 * 写成 JSON 才会丢的东西:同一属性的重复时间轴(JSON 一个键只能有一个值,`toJson` 留最后一条)。
 *
 * 和版本无关 —— 同版本的 `skel → json` 也会丢,所以不放进 `convertSkeleton`,由写 JSON 的地方另外调。
 * 前后两条内容相同的不报(丢了也无损,全盘约 4500 处都是这种)。
 */
export function jsonIssues(part: SkeletonPart): ConversionIssue[] {
  const issues = new IssueCollector()
  for (const anim of part.animations) {
    for (const d of lastPerProperty(anim.timelines).dropped) {
      if (!d.identical) issues.add('approximated', `${anim.name}.${describeTimeline(part, d.timeline)}`, DUPLICATE_TIMELINE_MESSAGE)
    }
  }
  return [...issues.all]
}
