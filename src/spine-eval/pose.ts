import type { BoneRecord, SkeletonPart } from '../spine-format/binary/readSkeleton.ts'
import type { AnimationData, Timeline } from '../spine-format/binary/readAnimations.ts'
import { lastPerProperty } from '../spine-format/duplicateTimelines.ts'

/**
 * Spine 骨架的姿势求值:(骨架, 动画, 时间) → 每根骨骼的世界矩阵。
 *
 * 纯数学,不依赖任何渲染 API。Unity 出口用它把 deform 反解成 Blend Shape 增量,
 * 以后 VAT 出口也吃它。
 *
 * ## 范围
 *
 * - 骨骼时间轴:rotate / translate / scale / shear,以及 4.x 拆开的 X / Y 单分量版
 * - 曲线:线性、阶梯、贝塞尔。**3.8 的控制点是归一化的,4.x 是绝对的**,两套都认
 * - **3.8 的旋转走最短路径**(相邻两帧差超过 180° 时折回来),4.x 不折
 * - 继承模式:默认与 onlyTranslation。其余三种(noRotationOrReflection / noScale /
 *   noScaleOrReflection)按默认算 —— 导出器已经对这些骨骼报了 approximated
 * - **不做约束**:IK / transform / path 一律不应用。调用方要知道这一点
 *
 * ## 时间轴语义(见 docs/FORMAT.md)
 *
 * 关键帧值是**相对绑定姿势的偏移**:rotate / translate / shear 是加,scale 是乘。
 * 第一帧之前用绑定姿势的值,最后一帧之后保持最后一帧。
 */

/** 二维仿射:world = [a b; c d] · local + (x, y)。与 Spine 的骨骼世界矩阵同构 */
export interface Affine {
  readonly a: number
  readonly b: number
  readonly c: number
  readonly d: number
  readonly x: number
  readonly y: number
}

export const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, x: 0, y: 0 }

export function applyPoint(m: Affine, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.b * y + m.x, y: m.c * x + m.d * y + m.y }
}

/** 只用线性部分 —— 变换的是位移向量,不带平移 */
export function applyVector(m: Affine, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.b * y, y: m.c * x + m.d * y }
}

/** p ∘ q:先 q 再 p */
export function multiply(p: Affine, q: Affine): Affine {
  return {
    a: p.a * q.a + p.b * q.c,
    b: p.a * q.b + p.b * q.d,
    c: p.c * q.a + p.d * q.c,
    d: p.c * q.b + p.d * q.d,
    x: p.a * q.x + p.b * q.y + p.x,
    y: p.c * q.x + p.d * q.y + p.y,
  }
}

export function determinant(m: Affine): number {
  return m.a * m.d - m.b * m.c
}

/** 逆变换;退化(行列式≈0)返回 null */
export function invert(m: Affine): Affine | null {
  const det = determinant(m)
  if (Math.abs(det) < 1e-12) return null
  const a = m.d / det
  const b = -m.b / det
  const c = -m.c / det
  const d = m.a / det
  return { a, b, c, d, x: -(a * m.x + b * m.y), y: -(c * m.x + d * m.y) }
}

/** 一根骨骼的局部值(绑定姿势 + 时间轴偏移之后) */
export interface BoneLocal {
  readonly x: number
  readonly y: number
  readonly rotation: number
  readonly scaleX: number
  readonly scaleY: number
  readonly shearX: number
  readonly shearY: number
}

const DEG = Math.PI / 180

/** Spine 的继承模式(BoneData.transformMode) */
const MODE_NORMAL = 0
const MODE_ONLY_TRANSLATION = 1

export interface PoseOptions {
  /**
   * 按 Unity 的 Transform 层级来算:忽略 shear、所有骨骼按默认继承。
   *
   * Unity 的节点只有 TRS,表达不了 shear 和非默认继承;导出的 prefab 就是这么摆的。
   * 要算「Unity 那边实际会得到的姿势」时开这个,算「Spine 真正的姿势」时关。
   */
  readonly unityCompatible?: boolean
}

/** 一根骨骼的世界矩阵:局部值接到父骨骼的世界矩阵上(根骨骼传 null) */
export function boneWorld(bone: BoneRecord, l: BoneLocal, parent: Affine | null, options: PoseOptions = {}): Affine {
  const unity = options.unityCompatible === true
  const shearX = unity ? 0 : l.shearX
  const shearY = unity ? 0 : l.shearY
  const rotationY = l.rotation + 90 + shearY
  const la = Math.cos(DEG * (l.rotation + shearX)) * l.scaleX
  const lb = Math.cos(DEG * rotationY) * l.scaleY
  const lc = Math.sin(DEG * (l.rotation + shearX)) * l.scaleX
  const ld = Math.sin(DEG * rotationY) * l.scaleY
  if (parent === null) return { a: la, b: lb, c: lc, d: ld, x: l.x, y: l.y }

  const mode = unity ? MODE_NORMAL : bone.transformMode
  const x = parent.a * l.x + parent.b * l.y + parent.x
  const y = parent.c * l.x + parent.d * l.y + parent.y
  // 只继承位置:自己的旋转 / 缩放 / 斜切直接就是世界值
  if (mode === MODE_ONLY_TRANSLATION) return { a: la, b: lb, c: lc, d: ld, x, y }
  return {
    a: parent.a * la + parent.b * lc,
    b: parent.a * lb + parent.b * ld,
    c: parent.c * la + parent.d * lc,
    d: parent.c * lb + parent.d * ld,
    x,
    y,
  }
}

/**
 * 由每根骨骼的局部值算世界矩阵。`bones` 必须父在子之前(Spine 的文件顺序保证这点)。
 */
export function worldTransforms(
  bones: readonly BoneRecord[],
  locals: readonly BoneLocal[],
  options: PoseOptions = {},
): Affine[] {
  const out: Affine[] = []
  bones.forEach((bone, i) => {
    out.push(boneWorld(bone, locals[i]!, bone.parent < 0 ? null : out[bone.parent] ?? null, options))
  })
  return out
}

export function setupLocals(bones: readonly BoneRecord[]): BoneLocal[] {
  return bones.map((b) => ({
    x: b.x,
    y: b.y,
    rotation: b.rotation,
    scaleX: b.scaleX,
    scaleY: b.scaleY,
    shearX: b.shearX,
    shearY: b.shearY,
  }))
}

export function setupPose(part: SkeletonPart, options: PoseOptions = {}): Affine[] {
  return worldTransforms(part.bones, setupLocals(part.bones), options)
}

// ─── 曲线 ────────────────────────────────────────────────────────────────────

type Frame = Record<string, unknown>

/** 一维三次贝塞尔 */
function cubic(s: number, p0: number, p1: number, p2: number, p3: number): number {
  const u = 1 - s
  return u * u * u * p0 + 3 * u * u * s * p1 + 3 * u * s * s * p2 + s * s * s * p3
}

/** 解 x(s) = target 的参数 s。x 单调,二分即可 */
function solveParam(target: number, x0: number, cx1: number, cx2: number, x3: number): number {
  let lo = 0
  let hi = 1
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2
    if (cubic(mid, x0, cx1, cx2, x3) < target) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/**
 * 贝塞尔的折线近似:> 0 时每段曲线按参数均分成这么多段直线来求值。只给对照标准答案用 ——
 * Spine 运行时就是这么算曲线的(10 段),和精确的贝塞尔差到千分之几;导出给引擎的是精确的贝塞尔,平时不开。
 */
let curveSegments = 0

/** 在 run 里面曲线按 segments 段折线求值(见 curveSegments),出来恢复 */
export function withCurveSegments<T>(segments: number, run: () => T): T {
  const before = curveSegments
  curveSegments = segments
  try {
    return run()
  } finally {
    curveSegments = before
  }
}

/** 折线上横坐标 target 处的纵坐标:(x0, y0) → 控制点 → (x3, y3) 的三次曲线按参数均分 */
function polyline(target: number, x0: number, cx1: number, cx2: number, x3: number, y0: number, cy1: number, cy2: number, y3: number): number {
  let px = x0
  let py = y0
  for (let j = 1; j <= curveSegments; j++) {
    const s = j / curveSegments
    const x = j === curveSegments ? x3 : cubic(s, x0, cx1, cx2, x3)
    const y = j === curveSegments ? y3 : cubic(s, y0, cy1, cy2, y3)
    if (target <= x || j === curveSegments) return x === px ? y : py + ((y - py) * (target - px)) / (x - px)
    px = x
    py = y
  }
  return y3
}

/**
 * 帧 i → i+1 之间,时间 t 处某个分量的值。
 *
 * `component` 是该值在时间轴里的分量下标(translate 的 y 是 1)。
 * 3.8 所有分量共用一条归一化曲线;4.x 每个分量一条绝对曲线。
 */
export function valueBetween(
  frames: readonly Frame[],
  i: number,
  name: string,
  t: number,
  is38: boolean,
  component = 0,
): number {
  const f0 = frames[i]!
  const f1 = frames[i + 1]!
  const t0 = Number(f0['time'])
  const t1 = Number(f1['time'])
  const v0 = Number(f0[name])
  const v1 = Number(f1[name])
  if (t1 <= t0) return v1

  const curve = f0['curve']
  if (curve === 'stepped') return v0
  if (curve !== 'bezier') return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0)

  const all = f0['beziers'] as number[][]
  const b = all[Math.min(component, all.length - 1)]!
  if (is38) {
    // 归一化:x、y 都在 0..1
    const p = (t - t0) / (t1 - t0)
    if (curveSegments > 0) return v0 + (v1 - v0) * polyline(p, 0, b[0]!, b[2]!, 1, 0, b[1]!, b[3]!, 1)
    const s = solveParam(p, 0, b[0]!, b[2]!, 1)
    const y = cubic(s, 0, b[1]!, b[3]!, 1)
    return v0 + (v1 - v0) * y
  }
  // 绝对:控制点直接是 (时间, 取值)
  if (curveSegments > 0) return polyline(t, t0, b[0]!, b[2]!, t1, v0, b[1]!, b[3]!, v1)
  const s = solveParam(t, t0, b[0]!, b[2]!, t1)
  return cubic(s, v0, b[1]!, b[3]!, v1)
}

/**
 * 时间轴在 t 处的取值。第一帧之前返回 null(调用方用绑定姿势),最后一帧之后保持。
 */
export function timelineValue(
  frames: readonly Frame[],
  name: string,
  t: number,
  is38: boolean,
  component = 0,
): number | null {
  if (frames.length === 0) return null
  if (t < Number(frames[0]!['time'])) return null
  for (let i = 0; i < frames.length - 1; i++) {
    if (t < Number(frames[i + 1]!['time'])) return valueBetween(frames, i, name, t, is38, component)
  }
  return Number(frames[frames.length - 1]![name])
}

/**
 * 3.8 的旋转时间轴在 t 处的取值:相邻两帧之间**走最短路径** —— 差值折到 ±180° 以内再插值(曲线作用在折过的差值上)。
 * 两帧写的是 177° 和 −178° 的话是转 5°,不是倒转 355°。对照运行时的输出定的(female_lead 的 though_hair_2);
 * 4.x 不折,关键帧的值可以超过 ±180°,写多少转多少。
 */
export function rotation38(frames: readonly Frame[], t: number): number | null {
  if (frames.length === 0) return null
  if (t < Number(frames[0]!['time'])) return null
  for (let i = 0; i < frames.length - 1; i++) {
    if (t >= Number(frames[i + 1]!['time'])) continue
    const v0 = Number(frames[i]!['value'])
    const v1 = Number(frames[i + 1]!['value'])
    const span = v1 - v0
    const step = rotationStep38(v0, v1)
    const plain = valueBetween(frames, i, 'value', t, true)
    if (step === span) return plain
    return v0 + step * ((plain - v0) / span)
  }
  return Number(frames[frames.length - 1]!['value'])
}

/**
 * 3.8 的旋转时间轴从关键帧 from 到下一帧 to 实际转过的角度:差值折到 [−180, 180)。正好差 180° 的按 −180° 转(顺时针)——
 * Spine 3.8 运行时就是这个取舍,两帧写 0° 和 180° 是顺时针转过去的。不用折的原样返回 `to − from`(一位不差,调用方靠这个判断折没折)。
 *
 * ⚠️ **折不折按 float32 的差值定** —— 运行时是 float 运算,正好卡在 ±180° 上的两帧按双精度判会判反(拿运行时实测的):
 * `−0.1 → 179.9` 双精度差 179.9999954(不到 180,不折),float32 差正好 180,运行时是顺时针转的;
 * `0.7 → −179.3` 双精度差 −180.000003(该折),float32 差正好 −180,运行时不折。
 */
export function rotationStep38(from: number, to: number): number {
  const turns = rotationTurns38(from, to)
  return turns === 0 ? to - from : to - from - 360 * turns
}

/** 3.8 的运行时从 from 转到 to 时折掉几整圈(整数;0 = 不折):实际转过的角度 = `to − from − 360 × 圈数`。按 float32 判,见 rotationStep38 */
export function rotationTurns38(from: number, to: number): number {
  return Math.floor((Math.fround(Math.fround(to) - Math.fround(from)) + 180) / 360)
}

/** 角度差折到 [−180, 180](约束里混合角度用;正好 ±180° 的不动) */
export function shortestDegrees(d: number): number {
  let r = d % 360
  if (r > 180) r -= 360
  else if (r < -180) r += 360
  return r
}

// ─── 姿势 ────────────────────────────────────────────────────────────────────

const BONE_TIMELINES = new Set([
  'rotate',
  'translate',
  'translateX',
  'translateY',
  'scale',
  'scaleX',
  'scaleY',
  'shear',
  'shearX',
  'shearY',
])

export function isBoneTimeline(t: Timeline): boolean {
  return BONE_TIMELINES.has(t.kind)
}

/** 动画在时间 t 时每根骨骼的局部值(绑定姿势叠上时间轴) */
export function localsAt(part: SkeletonPart, animation: AnimationData, time: number): BoneLocal[] {
  const is38 = part.header.major === '3.8'
  const locals = setupLocals(part.bones).map((l) => ({ ...l }))

  // 同一属性的重复时间轴只算最后一条 —— Spine 是后一条整条覆盖,下面的 += 叠两次就错了(全盘 1 处,4.1 的 rotate)
  for (const t of lastPerProperty(animation.timelines).kept) {
    if (!BONE_TIMELINES.has(t.kind)) continue
    const l = locals[t.owner]
    if (l === undefined) continue
    const v = (name: string, component = 0) => timelineValue(t.frames, name, time, is38, component)

    switch (t.kind) {
      case 'rotate': {
        const r = is38 ? rotation38(t.frames, time) : v('value')
        if (r !== null) l.rotation += r
        break
      }
      case 'translate': {
        const x = v('x', 0)
        const y = v('y', 1)
        if (x !== null) l.x += x
        if (y !== null) l.y += y
        break
      }
      case 'translateX': {
        const x = v('value')
        if (x !== null) l.x += x
        break
      }
      case 'translateY': {
        const y = v('value')
        if (y !== null) l.y += y
        break
      }
      case 'scale': {
        const x = v('x', 0)
        const y = v('y', 1)
        if (x !== null) l.scaleX *= x
        if (y !== null) l.scaleY *= y
        break
      }
      case 'scaleX': {
        const x = v('value')
        if (x !== null) l.scaleX *= x
        break
      }
      case 'scaleY': {
        const y = v('value')
        if (y !== null) l.scaleY *= y
        break
      }
      case 'shear': {
        const x = v('x', 0)
        const y = v('y', 1)
        if (x !== null) l.shearX += x
        if (y !== null) l.shearY += y
        break
      }
      case 'shearX': {
        const x = v('value')
        if (x !== null) l.shearX += x
        break
      }
      case 'shearY': {
        const y = v('value')
        if (y !== null) l.shearY += y
        break
      }
    }
  }
  return locals
}

/** 动画在时间 t 时每根骨骼的世界矩阵(骨架单位,像素) */
export function poseAt(
  part: SkeletonPart,
  animation: AnimationData,
  time: number,
  options: PoseOptions = {},
): Affine[] {
  return worldTransforms(part.bones, localsAt(part, animation, time), options)
}
