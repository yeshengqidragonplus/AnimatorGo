import type { PathRecord, SkeletonPart } from '../spine-format/binary/readSkeleton.ts'
import type { AnimationData } from '../spine-format/binary/readAnimations.ts'
import type { Attachment } from '../spine-format/binary/readSkins.ts'
import { lastPerProperty } from '../spine-format/duplicateTimelines.ts'
import { timelineValue, type Affine } from './pose.ts'

/**
 * path 约束的几何:骨骼沿一条路径(path attachment,一串首尾相接的三次贝塞尔)排开。约束怎么作用到骨骼上在 constraints.ts。
 *
 * 做了的(真实骨架里用到的,都对照过标准答案):开口 / 闭合的路径、匀速(constantSpeed)、位置按百分比 / 按长度、
 * 间距按骨骼长度 / 按百分比、方向取切线 / chain scale(骨骼指向下一个位置,并把自己拉到正好够着)。
 * **没做**:非匀速的路径、间距按固定值、方向取 chain —— 全盘 1.7 万个真实骨架里没有一个用到,没有样本可对照,
 * 遇到了不作用并让调用方报出来(`pathSupported` / `pathShapeSupported`)。
 *
 * 路径的顶点三个一组:进柄、锚点、出柄。第 i 段曲线从锚点 i(下标 3i+1)出发,经出柄(3i+2)、下一个锚点的进柄(3i+3),到锚点 i+1(3i+4);
 * 闭合的路径多一段:最后一个锚点经它的出柄、第一个锚点的进柄,回到第一个锚点。
 *
 * 「沿路径走多远」怎么折成曲线参数,文档没写,对照标准答案定的:每段曲线的长度按参数四等分的折线量;
 * 落到某一段之后,段内再按参数十等分的折线找位置(两级的总长对不上,段内的那截按比例换算过去)。
 */

export interface PathState {
  readonly position: number
  readonly spacing: number
  readonly mixRotate: number
  readonly mixX: number
  readonly mixY: number
}

const POSITION_PERCENT = 1
const SPACING_LENGTH = 0
const SPACING_PERCENT = 2
const ROTATE_TANGENT = 0
const ROTATE_CHAIN_SCALE = 2

/** 这个 path 约束用的模式是不是在做了的范围里(路径本身匀不匀速要看 attachment,见 pathShapeSupported) */
export function pathSupported(c: PathRecord): boolean {
  return (c.spacingMode === SPACING_LENGTH || c.spacingMode === SPACING_PERCENT) && (c.rotateMode === ROTATE_TANGENT || c.rotateMode === ROTATE_CHAIN_SCALE)
}

export function pathShapeSupported(a: Attachment): boolean {
  return a.type === 'path' && a.data['constantSpeed'] !== false
}

/** path 约束在 t 时刻的位置、间距和 mix(三条时间轴:path0 位置、path1 间距、path2 mix;3.8 的位移 mix 两个轴共用) */
export function pathStateAt(part: SkeletonPart, index: number, animation: AnimationData | null, time: number): PathState {
  const c = part.path[index]!
  let state: PathState = { position: c.position, spacing: c.spacing, mixRotate: c.mixRotate, mixX: c.mixX, mixY: c.mixY }
  if (animation === null) return state
  const is38 = part.header.major === '3.8'
  for (const t of lastPerProperty(animation.timelines).kept) {
    if (t.owner !== index || !t.kind.startsWith('path')) continue
    const v = (name: string, component: number) => timelineValue(t.frames, name, time, is38, component)
    if (t.kind === 'path0') state = { ...state, position: v('value', 0) ?? state.position }
    else if (t.kind === 'path1') state = { ...state, spacing: v('value', 0) ?? state.spacing }
    else if (t.kind === 'path2') {
      const rotate = v('mixRotate', 0)
      if (rotate === null) continue
      if (is38) {
        const translate = v('mixTranslate', 1) ?? state.mixX
        state = { ...state, mixRotate: rotate, mixX: translate, mixY: translate }
      } else state = { ...state, mixRotate: rotate, mixX: v('mixX', 1) ?? state.mixX, mixY: v('mixY', 2) ?? state.mixY }
    }
  }
  return state
}

interface Point { readonly x: number; readonly y: number }

/** 路径上的一个位置:点和切线方向(弧度) */
export interface PathPosition extends Point {
  readonly angle: number
}

type Curve = readonly [Point, Point, Point, Point]

const bezier = (c: Curve, t: number): Point => {
  const u = 1 - t
  const w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t
  return { x: w0 * c[0].x + w1 * c[1].x + w2 * c[2].x + w3 * c[3].x, y: w0 * c[0].y + w1 * c[1].y + w2 * c[2].y + w3 * c[3].y }
}

/** 曲线在参数 t 处的切线方向;t 贴着起点时取「起点 → 第一个控制点」 */
function tangentAt(c: Curve, t: number): number {
  if (t < 1e-5) return Math.atan2(c[1].y - c[0].y, c[1].x - c[0].x)
  const u = 1 - t
  // 导数 ∝ 后三个点的二次曲线 − 前三个点的二次曲线
  const ax = u * u * c[0].x + 2 * u * t * c[1].x + t * t * c[2].x
  const ay = u * u * c[0].y + 2 * u * t * c[1].y + t * t * c[2].y
  const bx = u * u * c[1].x + 2 * u * t * c[2].x + t * t * c[3].x
  const by = u * u * c[1].y + 2 * u * t * c[2].y + t * t * c[3].y
  return Math.atan2(by - ay, bx - ax)
}

/** 按参数 n 等分的折线,累计长度(下标 k 是到参数 (k+1)/n 为止) */
function chordLengths(c: Curve, n: number): number[] {
  const out: number[] = []
  let total = 0
  let previous = c[0]
  for (let k = 1; k <= n; k++) {
    const p = k === n ? c[3] : bezier(c, k / n)
    total += Math.hypot(p.x - previous.x, p.y - previous.y)
    out.push(total)
    previous = p
  }
  return out
}

const COARSE = 4
const FINE = 10

/** 量好的路径:每段曲线,和到每段末尾为止的累计长度 */
export interface MeasuredPath {
  readonly curves: readonly Curve[]
  readonly ends: readonly number[]
  readonly length: number
  readonly closed: boolean
  readonly origin: Point
}

export function measurePath(points: readonly Point[], closed: boolean): MeasuredPath {
  const curves: Curve[] = []
  for (let i = 1; i + 3 < points.length; i += 3) curves.push([points[i]!, points[i + 1]!, points[i + 2]!, points[i + 3]!])
  if (closed && points.length >= 3) curves.push([points[points.length - 2]!, points[points.length - 1]!, points[0]!, points[1]!])
  const ends: number[] = []
  let length = 0
  for (const c of curves) {
    length += chordLengths(c, COARSE)[COARSE - 1]!
    ends.push(length)
  }
  return { curves, ends, length, closed, origin: points[1] ?? { x: 0, y: 0 } }
}

/**
 * 匀速的路径上,沿路径长度 `lengths` 各处的位置和切线。开口的路径,超出两头的沿端点的切线方向直着延伸出去;
 * 闭合的路径绕圈(长度对总长取余)。
 *
 * ⚠️ 「落在哪一段曲线、段内哪一小段」是**只往前找**的:从上一个位置所在的那段接着往后数,不回头(闭合的路径每个位置从第一段曲线
 * 重新数,但同一段曲线里的小段仍然不回头)。位置一个比一个靠后时这没有区别;间距是负数、位置往回走的时候,
 * 后面的位置会被算到停住的那一段的延长线上(参数小于 0 的贴在那段的起点)。这是 Spine 的实际行为,照做 ——
 * 对照标准答案定的(7037_01_18:间距从 −134 动画到 0,不照做末端差 15 像素)。
 */
export function positionsOnPath(path: MeasuredPath, lengths: readonly number[]): PathPosition[] {
  const { curves, ends } = path
  if (curves.length === 0) return lengths.map(() => ({ x: path.origin.x, y: path.origin.y, angle: 0 }))
  const first = curves[0]!
  const last = curves[curves.length - 1]!
  const positions: PathPosition[] = []
  let index = 0
  let measured = -1
  let piece = 0
  let fine: number[] = []
  for (const raw of lengths) {
    let p = raw
    if (path.closed) {
      p %= path.length
      if (p < 0) p += path.length
      index = 0
    } else if (p < 0) {
      const angle = Math.atan2(first[1].y - first[0].y, first[1].x - first[0].x)
      positions.push({ x: first[0].x + p * Math.cos(angle), y: first[0].y + p * Math.sin(angle), angle })
      continue
    } else if (p > path.length) {
      const angle = Math.atan2(last[3].y - last[2].y, last[3].x - last[2].x)
      const beyond = p - path.length
      positions.push({ x: last[3].x + beyond * Math.cos(angle), y: last[3].y + beyond * Math.sin(angle), angle })
      continue
    }
    while (index < curves.length - 1 && p > ends[index]!) index++
    const start = index === 0 ? 0 : ends[index - 1]!
    const curve = curves[index]!
    if (index !== measured) {
      measured = index
      fine = chordLengths(curve, FINE)
      piece = 0
    }
    // 段内:十等分的折线上找这截长度落在哪一小段
    const within = ((p - start) / (ends[index]! - start)) * fine[FINE - 1]!
    while (piece < FINE - 1 && within > fine[piece]!) piece++
    const before = piece === 0 ? 0 : fine[piece - 1]!
    const t = (piece + (within - before) / (fine[piece]! - before)) / FINE
    if (!(t >= 1e-5)) {
      positions.push({ x: curve[0].x, y: curve[0].y, angle: Math.atan2(curve[1].y - curve[0].y, curve[1].x - curve[0].x) })
      continue
    }
    const at = bezier(curve, t)
    positions.push({ x: at.x, y: at.y, angle: tangentAt(curve, t) })
  }
  return positions
}

/**
 * 骨骼在路径上的排法:每个位置沿路径的累计长度,和(chain scale 用的)每根骨骼在世界里的长度。
 * 方向取切线时一根骨骼一个位置;chain scale 多一个 —— 最后一根骨骼的「下一个位置」。第一个位置在 `position`,后面依次加间距:
 * - 间距按骨骼长度:上一根骨骼在世界里的长度,加上 spacing(跟着骨骼的世界缩放)。⚠️ 长度为 0 的骨骼:3.8 不占地方,4.x 占 spacing
 *   (对照两个版本的标准答案:4.x 的 BG 一串长度为 0 的骨骼靠 spacing 排开)
 * - 间距按百分比:spacing 是路径总长的比例。3.8 的 chain scale 里长度为 0 的骨骼不占地方
 * 位置按百分比时 `position` 也是总长的比例。`setupPathLength` 是 attachment 里存的 setup 姿势下的路径总长。
 */
export function pathLayout(part: SkeletonPart, c: PathRecord, state: PathState, world: readonly Affine[], pathLength: number, setupPathLength: number): { lengths: number[]; boneLengths: number[] } {
  const scale = c.rotateMode === ROTATE_CHAIN_SCALE
  const percentSpacing = c.spacingMode === SPACING_PERCENT
  const legacy = part.header.major === '3.8'
  const count = c.rotateMode === ROTATE_TANGENT ? c.bones.length : c.bones.length + 1
  const boneLengths: number[] = []
  const lengths: number[] = []
  // 位置按长度:写的是 setup 姿势下的长度,路径被缩放了就跟着缩放(对照标准答案:map19_FerrisWheel 整个轮子放大 7%,位置跟着多走 7%)
  let at = c.positionMode === POSITION_PERCENT ? state.position * pathLength : setupPathLength > 0 ? (state.position * pathLength) / setupPathLength : state.position
  lengths.push(at)
  for (let i = 0; i + 1 < count; i++) {
    const index = c.bones[i]!
    const setupLength = part.bones[index]!.length
    const w = world[index]!
    const worldLength = setupLength * Math.hypot(w.a, w.c)
    let space: number
    if (percentSpacing) space = legacy && scale && setupLength < 1e-5 ? 0 : state.spacing * pathLength
    else if (setupLength < 1e-5) space = legacy ? 0 : state.spacing
    else space = ((setupLength + state.spacing) * worldLength) / setupLength
    boneLengths.push(setupLength < 1e-5 ? 0 : worldLength)
    at += space
    lengths.push(at)
  }
  return { lengths, boneLengths }
}

export const isChainScale = (c: PathRecord): boolean => c.rotateMode === ROTATE_CHAIN_SCALE
