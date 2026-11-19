import type { BoneRecord, IkRecord, PathRecord, SkeletonPart, TransformRecord } from '../spine-format/binary/readSkeleton.ts'
import type { Attachment, Vertices } from '../spine-format/binary/readSkins.ts'
import type { AnimationData, Timeline } from '../spine-format/binary/readAnimations.ts'
import { lastPerProperty } from '../spine-format/duplicateTimelines.ts'
import { isChainScale, measurePath, pathLayout, pathShapeSupported, pathStateAt, pathSupported, positionsOnPath, type PathState } from './pathConstraint.ts'
import { slotAttachmentsAt } from './slots.ts'
import { attachmentVertices } from './vertices.ts'
import {
  applyPoint, boneWorld, IDENTITY, inheritMode, invert, localsAt, MODE_NO_ROTATION_OR_REFLECTION, MODE_NO_SCALE, MODE_NO_SCALE_OR_REFLECTION,
  MODE_ONLY_TRANSLATION, setupLocals, shortestDegrees, timelineValue, type Affine, type BoneLocal, type PoseOptions,
} from './pose.ts'

/**
 * Spine 约束的求值:IK(一根 / 两根骨骼)、transform 约束和 path 约束。输入是「绑定姿势 + 骨骼时间轴」的局部值(pose.ts 的 localsAt),
 * 输出是约束作用之后每根骨骼的**局部值**(Spine 叫 applied transform)和世界矩阵。三个引擎都没有行为一致的约束,
 * 导出前用它把受约束骨骼的姿势按 30 fps 烘成关键帧(spine-convert/bakeConstraints.ts)。
 *
 * ## 这份实现是怎么来的
 *
 * 自己推导、自己写的,没有参考 Spine Runtime 的源码(docs/DECISIONS.md)。依据是 Spine 文档对每种约束**含义**的描述加上几何:
 * IK 是「让骨骼(链)的末端落在目标上」,transform 约束是「把目标骨骼的世界旋转 / 位移 / 缩放 / 斜切按比例拷给受约束的骨骼」。
 * 文档没说死的地方(软化曲线、混合时角度怎么取最短路径、偏移量在镜像时的符号)由标准答案定:
 * `tools/spine-oracle/` 把用户工程里的 Spine 运行时当黑盒,导出真实骨架各时刻的骨骼世界矩阵,`constraints.oracle.test.ts` 逐根骨骼比。
 * 真实骨架凑不出对照组的(非默认继承的骨骼 × 各种父骨骼 × 各种约束、世界空间的约束留下的局部值)靠合成探针:
 * 自己造骨架让运行时算一遍(`tools/spine-oracle/probes.mjs`),`constraints.probe.test.ts` 比。规则汇总在 docs/CONSTRAINTS.md 第 2 节。
 *
 * ## 求值顺序
 *
 * 三类约束共用一个 `order`,从小到大依次作用,细节见 applyConstraints。transform / path 约束直接改世界矩阵,世界矩阵以它当场算出来的为准;
 * 同时给骨骼留一份局部值(给排在后面的约束、4.x 的重算用)—— 那份局部值照运行时的拆法来,不是精确的反解,见 appliedFromWorld。
 *
 * ## 继承模式
 *
 * 默认按 Spine 的规则算五种继承模式(pose.ts 的 boneWorld + exactInherit),结果和运行时一致。烘焙传 `plainInherit`:
 * 三种「不继承旋转 / 缩放」的模式按完整继承算 —— 引擎的节点表达不了,产物里那些骨骼就是那么摆的(SolveOptions)。
 *
 * ## 没做的
 *
 * - path 约束只做了真实骨架里用到的那几种模式,见 pathConstraint.ts
 * - 两根骨骼的 IK,**上面那根**是非默认继承的(真实骨架里没有):它的父骨骼带不等比缩放 / 镜像 / 斜切时和运行时对不上(合成探针)
 * - transform 约束混斜切时,受约束的骨骼和目标一个带镜像一个不带:两轴夹角正好差 180°,往哪边转由 float32 的舍入定,对不上是抛硬币
 * - 皮肤专属(`skinRequired`)的骨骼 / 约束按传进来的皮肤决定用不用(activeUnder);导出时只能按初始皮肤烘一份
 */

const DEG = Math.PI / 180

const wrapDegrees = shortestDegrees
const wrapRadians = (r: number): number => wrapDegrees(r / DEG) * DEG

// ─── 约束在某一时刻的参数 ────────────────────────────────────────────────────

export interface IkState {
  readonly mix: number
  readonly softness: number
  readonly bendDirection: number
  readonly compress: boolean
  readonly stretch: boolean
}

export interface TransformState {
  readonly mixRotate: number
  readonly mixX: number
  readonly mixY: number
  readonly mixScaleX: number
  readonly mixScaleY: number
  readonly mixShearY: number
}

type Frame = Record<string, unknown>

/** t 时刻所在的那一帧(阶梯取值用):第一帧之前返回 null */
function frameAt(frames: readonly Frame[], t: number): Frame | null {
  let hit: Frame | null = null
  for (const f of frames) {
    if (Number(f['time']) > t) break
    hit = f
  }
  return hit
}

function timelineOf(animation: AnimationData | null, kind: string, owner: number): Timeline | null {
  if (animation === null) return null
  let hit: Timeline | null = null
  for (const t of lastPerProperty(animation.timelines).kept) if (t.kind === kind && t.owner === owner) hit = t
  return hit
}

/** IK 约束在 t 时刻的参数:mix / softness 插值,弯曲方向和两个开关是阶梯的;没有时间轴或在第一帧之前用 setup 的值 */
export function ikStateAt(part: SkeletonPart, index: number, animation: AnimationData | null, time: number): IkState {
  const c = part.ik[index]!
  const setup: IkState = { mix: c.mix, softness: c.softness, bendDirection: c.bendDirection, compress: c.compress, stretch: c.stretch }
  const timeline = timelineOf(animation, 'ik', index)
  if (timeline === null) return setup
  const is38 = part.header.major === '3.8'
  const frame = frameAt(timeline.frames, time)
  if (frame === null) return setup
  return {
    mix: timelineValue(timeline.frames, 'mix', time, is38, 0) ?? c.mix,
    softness: timelineValue(timeline.frames, 'softness', time, is38, 1) ?? c.softness,
    bendDirection: Number(frame['bendDirection']),
    compress: frame['compress'] === true,
    stretch: frame['stretch'] === true,
  }
}

/** transform 约束在 t 时刻的六个 mix(3.8 的时间轴只有四个:位移、缩放各一个,两个轴共用) */
export function transformStateAt(part: SkeletonPart, index: number, animation: AnimationData | null, time: number): TransformState {
  const c = part.transform[index]!
  const setup: TransformState = { mixRotate: c.mixRotate, mixX: c.mixX, mixY: c.mixY, mixScaleX: c.mixScaleX, mixScaleY: c.mixScaleY, mixShearY: c.mixShearY }
  const timeline = timelineOf(animation, 'transform', index)
  if (timeline === null || frameAt(timeline.frames, time) === null) return setup
  const is38 = part.header.major === '3.8'
  const v = (name: string, component: number, fallback: number) => timelineValue(timeline.frames, name, time, is38, component) ?? fallback
  if (is38) {
    const translate = v('mixTranslate', 1, c.mixX)
    const scale = v('mixScale', 2, c.mixScaleX)
    return { mixRotate: v('mixRotate', 0, c.mixRotate), mixX: translate, mixY: translate, mixScaleX: scale, mixScaleY: scale, mixShearY: v('mixShear', 3, c.mixShearY) }
  }
  return {
    mixRotate: v('mixRotate', 0, c.mixRotate), mixX: v('mixX', 1, c.mixX), mixY: v('mixY', 2, c.mixY),
    mixScaleX: v('mixScaleX', 3, c.mixScaleX), mixScaleY: v('mixScaleY', 4, c.mixScaleY), mixShearY: v('mixShearY', 5, c.mixShearY),
  }
}

// ─── 世界矩阵 → 局部值 ───────────────────────────────────────────────────────

/**
 * 把一个相对父骨骼的矩阵拆成局部值:旋转取 x 轴的方向,scaleX 是 x 轴的长度,y 轴相对「x 轴转 90°」偏出去的角度是 shearY
 * (限制在 ±90° 里,镜像由 scaleY 的符号表达 —— 引擎的节点没有斜切,镜像写成负缩放它们才认),shearX 恒为 0。
 */
export function decompose(m: Affine): BoneLocal {
  const sx = Math.hypot(m.a, m.c)
  if (sx < 1e-9) {
    return { x: m.x, y: m.y, rotation: Math.atan2(m.d, m.b) / DEG - 90, scaleX: 0, scaleY: Math.hypot(m.b, m.d), shearX: 0, shearY: 0 }
  }
  const along = (m.a * m.b + m.c * m.d) / sx
  const across = (m.a * m.d - m.b * m.c) / sx
  const sign = across < 0 ? -1 : 1
  return {
    x: m.x, y: m.y,
    rotation: Math.atan2(m.c, m.a) / DEG,
    scaleX: sx,
    scaleY: sign * Math.hypot(along, across),
    shearX: 0,
    shearY: Math.atan2(-along * sign, Math.abs(across)) / DEG,
  }
}

/**
 * 世界空间的约束(transform / path)改完一根骨骼的世界矩阵之后,**运行时给它留下的局部值**(Spine 叫 applied transform)。
 * 以后读它的地方:排在后面的 IK(旋转 / 缩放 / 斜切从这里起算)、局部空间的 transform 约束、4.x 里父骨骼又被别的约束改了之后的重算。
 *
 * ⚠️ **不是精确的反解**,照运行时的输出定的(合成探针:五种继承模式 × 父骨骼只转 / 不等比 / 镜像 / 斜切 × 局部值带缩放 / 负缩放 / 斜切,
 * 另放一根骨骼用局部空间的 transform 约束把这份局部值读出来;两个版本的运行时一样):
 * - **一律按默认继承反解**(父矩阵的逆乘上去),不看骨骼自己的继承模式 —— 非默认继承的骨骼,这份局部值接回去还原不出刚才的世界矩阵
 * - 约束只改了位置、线性部分没动,也照样重拆,不是原样留着
 * - 拆法丢信息:scaleX = x 轴的长度(恒正);scaleY = 面积 ÷ scaleX,是 y 轴**垂直于 x 轴的那个分量**(带符号),不是 y 轴的长度;
 *   shearY = atan2(两轴的点积, 面积),符号和「接回去还原得出」的那个相反;shearX = 0。
 *   两根轴垂直、不带镜像时接回去和原来一样;带斜切的 y 轴变短、歪到另一边,带镜像的(包括负缩放的骨骼)镜像没了
 * - x 轴缩没了(长度 ≤ 1e-4):scaleX = 0,scaleY = y 轴的长度,旋转 = 90° − y 轴的朝向,shearY = 0
 *
 * 所以世界矩阵以约束当场算出来的为准;这份局部值只在上面那三个地方起作用。导出时烘焙不用它摆姿势(还原不出世界矩阵的由世界矩阵精确反解,见 prepare.ts)。
 */
function appliedFromWorld(bone: BoneRecord, world: readonly Affine[], next: Affine): BoneLocal | null {
  const inv = bone.parent < 0 ? IDENTITY : invert(world[bone.parent]!)
  if (inv === null) return null
  const p = applyPoint(inv, next.x, next.y)
  const a = inv.a * next.a + inv.b * next.c
  const b = inv.a * next.b + inv.b * next.d
  const c = inv.c * next.a + inv.d * next.c
  const d = inv.c * next.b + inv.d * next.d
  const scaleX = Math.hypot(a, c)
  if (scaleX <= 1e-4) return { x: p.x, y: p.y, rotation: 90 - Math.atan2(d, b) / DEG, scaleX: 0, scaleY: Math.hypot(b, d), shearX: 0, shearY: 0 }
  const area = a * d - b * c
  return { x: p.x, y: p.y, rotation: Math.atan2(c, a) / DEG, scaleX, scaleY: area / scaleX, shearX: 0, shearY: Math.atan2(a * b + c * d, area) / DEG }
}

// ─── IK ──────────────────────────────────────────────────────────────────────

/**
 * 一根骨骼的 IK:转到 x 轴指向目标;compress / stretch 时把骨骼缩 / 拉到正好够着。
 * 方向在哪个坐标系里量跟继承模式走:默认继承和不继承缩放的在父骨骼的坐标系里(后者的 x 轴方向 = 局部旋转方向经父矩阵变换,所以算法一样),
 * 只继承位置的在世界里,不继承旋转的见下面那一支。
 */
function applyIkOne(part: SkeletonPart, locals: BoneLocal[], world: readonly Affine[], c: IkRecord, state: IkState, pose: PoseOptions): void {
  const index = c.bones[0]!
  const bone = part.bones[index]!
  const local = locals[index]!
  const parent = bone.parent < 0 ? IDENTITY : world[bone.parent]!
  const inv = invert(parent)
  if (inv === null) return
  // 目标在父空间里、相对骨骼原点的位置 —— 父空间里骨骼的 x 轴方向就是 rotation + shearX
  const target = world[c.target]!
  const mode = inheritMode(bone, pose)
  let dx: number
  let dy: number
  /** 方向是在转过的坐标系里量的话,那个坐标系自己的朝向(度) */
  let frameAngle = 0
  if (mode === MODE_ONLY_TRANSLATION) {
    // 只继承位置的骨骼:自己的轴就是世界的轴,方向直接在世界里量(对照 4.1 的标准答案:maomao 的 tou10)
    dx = target.x - world[index]!.x
    dy = target.y - world[index]!.y
  } else if (mode === MODE_NO_ROTATION_OR_REFLECTION) {
    // 不继承旋转的骨骼:父骨骼的旋转和镜像不作用在它身上、缩放作用(见 pose.ts 的 stretchOf)。目标折到「父矩阵去掉镜像和斜切」的坐标系里
    // (x 轴照旧,y 轴 = x 轴转 90°、长度取面积 ÷ x 轴长),量出来的方向再加上那个坐标系自己的朝向。
    // ⚠️ 骨骼原点取的是它的局部位置**直接当成那个坐标系里的坐标**,不是它真正的世界位置 —— 父矩阵带镜像 / 斜切时两者不是一个点,
    // 骨骼并不正对着目标(对照标准答案:chef_man2 的 bone15,角色翻面的那几条动画里差 17°;父矩阵不带镜像 / 斜切时就是真正的位置)
    const n = Math.hypot(parent.a, parent.c)
    const across = n < 1e-12 ? 0 : Math.abs(parent.a * parent.d - parent.b * parent.c) / n
    if (across < 1e-12) return
    const vx = target.x - parent.x
    const vy = target.y - parent.y
    dx = (parent.a * vx + parent.c * vy) / (n * n) - local.x
    dy = (parent.a * vy - parent.c * vx) / (n * across) - local.y
    frameAngle = Math.atan2(parent.c, parent.a) / DEG
  } else {
    const p = applyPoint(inv, target.x, target.y)
    dx = p.x - local.x
    dy = p.y - local.y
  }
  // 还差多少度。⚠️ **只折一次 ±360°**,不是折到最近的那一圈:局部旋转写到 ±180° 以外的骨骼(4.x 的动画可以转好几圈)、
  // 或者不继承旋转的骨骼(多加了一项父骨骼的朝向),折完可能还在 ±180° 以外,mix 不到 1 时就是绕远路转过去的
  // (对照合成探针:不继承旋转 + scaleX 为负 + mix 0.6 的一个装置,运行时转了 273.7° × 0.6,不是 −86.3° × 0.6)
  let turn = Math.atan2(dy, dx) / DEG + frameAngle - local.shearX - local.rotation
  if (local.scaleX < 0) turn += 180
  if (turn > 180) turn -= 360
  else if (turn < -180) turn += 360
  let scaleX = local.scaleX
  let scaleY = local.scaleY
  if (state.compress || state.stretch) {
    // 骨骼有多长:length × scaleX,**带符号** —— scaleX 是负数的骨骼既不压也不拉(对照合成探针,两个版本都是)
    const length = bone.length * scaleX
    // 离目标多远:和方向在同一个坐标系里量;不继承缩放的骨骼父骨骼的缩放作用不到它身上,直接在世界里量(对照标准答案:Motou 的 motou_8)
    const unscaled = mode === MODE_NO_SCALE || mode === MODE_NO_SCALE_OR_REFLECTION
    const distance = unscaled ? Math.hypot(target.x - world[index]!.x, target.y - world[index]!.y) : Math.hypot(dx, dy)
    if (length > 1e-4 && ((state.compress && distance < length) || (state.stretch && distance > length))) {
      const s = (distance / length - 1) * state.mix + 1
      scaleX *= s
      if (c.uniform) scaleY *= s
    }
  }
  locals[index] = { ...local, rotation: local.rotation + turn * state.mix, scaleX, scaleY }
}

/**
 * 目标离「够得着的最远处」不到 softness 时,让有效距离平滑地贴上去而不是一下子拉直:
 * 软化区宽 2·softness(从最远处往里 softness 到往外 softness),区内是一条两端都相切的二次曲线 ——
 * 进区时斜率 1(和没软化时接得上),出区时斜率 0(正好拉直)。
 */
function softened(distance: number, reach: number, softness: number): number {
  if (softness <= 0) return distance
  const into = distance - (reach - softness)
  if (into <= 0) return distance
  const p = Math.min(1, into / (softness * 2))
  return reach - softness * (1 - p) * (1 - p)
}

/**
 * 两根骨骼的 IK。在上臂(parent)的父空间里解:上臂原点 O,前臂(child)原点在上臂局部坐标 (cx, cy),前臂沿自己的 x 轴长 len。
 * 上臂不转时,两段在父空间里的向量是 S·(cx, cy) 和 S·len·(cos r, sin r)(S 是上臂的缩放,r 是前臂的局部旋转)。
 * 先找 r 使末端到 O 的距离等于目标距离(弯向 bendDirection 那一侧),再把上臂转到末端对准目标。
 * 上臂缩放不等比时距离不是 r 的简单函数,所以统一用「扫一遍 + 二分」解,等比时和余弦定理的结果一样。
 */
function applyIkTwo(part: SkeletonPart, locals: BoneLocal[], world: readonly Affine[], c: IkRecord, state: IkState, pose: PoseOptions): void {
  const upperIndex = c.bones[0]!
  const lowerIndex = c.bones[1]!
  const upper = part.bones[upperIndex]!
  const lower = part.bones[lowerIndex]!
  const upperLocal = locals[upperIndex]!
  const lowerLocal = locals[lowerIndex]!
  const inv = invert(upper.parent < 0 ? IDENTITY : world[upper.parent]!)
  if (inv === null) return
  const target = world[c.target]!
  const p = applyPoint(inv, target.x, target.y)
  let tx = p.x - upperLocal.x
  let ty = p.y - upperLocal.y
  const sx = upperLocal.scaleX
  const sy = upperLocal.scaleY
  const uniformScale = Math.abs(Math.abs(sx) - Math.abs(sy)) <= 1e-4
  const cx = lowerLocal.x
  // 上臂的缩放不等比时,前臂原点偏离上臂 x 轴的那一截(y)不算数;4.x 里只要开了 stretch 也不算 —— 对照两个版本的标准答案定的
  // (3.8 的 race_rabbit 开着 stretch、y 照算;4.1 的 cat_soup 开着 stretch、y 不算)
  const cy = uniformScale && !(state.stretch && part.header.major !== '3.8') ? lowerLocal.y : 0
  const len = lower.length * lowerLocal.scaleX

  // 前臂的原点就在上臂的原点上(上臂那一段长度是 0):弯不弯都一样,退化成只对上臂做一根骨骼的 IK(不压缩、不 uniform),
  // 前臂的旋转归零(对照 3.8 的标准答案:summergirl 的 bone31 / bone30;合成探针里两个版本都是,归零不看 mix)
  if (Math.hypot(sx * cx, sy * lowerLocal.y) < 1e-4) {
    applyIkOne(part, locals, world, { ...c, bones: [upperIndex], uniform: false }, { ...state, compress: false }, pose)
    locals[lowerIndex] = { ...lowerLocal, rotation: 0 }
    return
  }

  const tipAt = (r: number) => ({ x: sx * (cx + len * Math.cos(r)), y: sy * (cy + len * Math.sin(r)) })
  const reachAt = (r: number) => { const t = tipAt(r); return Math.hypot(t.x, t.y) }
  // 两段共线、伸到最长时前臂的局部旋转;弯向哪边:父空间里的转向 = 局部转向 × 上臂缩放的手性
  // 前臂长度是 0(末端就是它自己的原点,转到哪儿都够得着)时照样取「朝着上臂 → 前臂原点的方向」,不是不转
  // (对照 4.1 的标准答案:Male_elderly 套 cake/1 时的 arm_L4,两根骨骼长度都是 0)
  const straight = Math.hypot(cx, cy) < 1e-9 ? 0 : Math.abs(len) < 1e-9 ? Math.atan2(cy, cx) : Math.atan2(cy / len, cx / len)
  const side = (state.bendDirection < 0 ? -1 : 1) * (sx * sy < 0 ? -1 : 1)
  const rAt = (bend: number) => straight + side * bend

  let distance = Math.hypot(tx, ty)
  const maxReach = reachAt(rAt(0))
  const soft = softened(distance, maxReach, state.softness * Math.abs(sx))
  if (soft !== distance && distance > 1e-9) {
    tx *= soft / distance
    ty *= soft / distance
    distance = soft
  }

  // 弯曲角 0(伸直)→ π(折回):找距离等于目标距离的那个角
  const STEPS = 180
  const gap = (bend: number) => reachAt(rAt(bend)) - distance
  /** 在 [lo, hi] 里(两端异号)二分出 gap = 0 的弯曲角 */
  const refine = (lo: number, hi: number) => {
    const rising = gap(lo) < 0
    for (let k = 0; k < 50; k++) {
      const mid = (lo + hi) / 2
      if (gap(mid) < 0 === rising) lo = mid
      else hi = mid
    }
    return (lo + hi) / 2
  }
  let bend = 0
  // 拉长只改最后写回去的缩放;两根骨骼转到哪儿是按没拉长时的形状算的(对照标准答案:race_rabbit)
  let stretchBy = 1
  if (uniformScale) {
    // 等比:距离随弯曲角单调变小,解至多一个。够不着就伸直(开了 stretch 把上臂拉长到正好够着),比折到底还近就折到底
    if (gap(0) > 0) {
      bend = Math.PI
      for (let i = 1; i <= STEPS; i++) {
        if (gap((Math.PI * i) / STEPS) <= 0) {
          bend = refine((Math.PI * (i - 1)) / STEPS, (Math.PI * i) / STEPS)
          break
        }
      }
    } else if (state.stretch && maxReach > 1e-4 && distance > maxReach) {
      stretchBy = (distance / maxReach - 1) * state.mix + 1
    }
  } else {
    // 不等比:末端走的是椭圆,到原点的距离不单调 —— 伸直不一定最远,同一侧可能有两个解。
    // 两个解取末端横坐标绝对值小的那个(另一个在缩放趋于等比时跑到无穷远,是多出来的那一支);
    // 没有解就取离得最近的极值位置:目标距离的平方更靠近最小值就用最近点,否则用最远点。对照标准答案定的
    const crossings: number[] = []
    let nearest = { bend: 0, reach: reachAt(rAt(0)) }
    let farthest = nearest
    let previous = gap(0)
    for (let i = 1; i <= STEPS; i++) {
      const at = (Math.PI * i) / STEPS
      const value = gap(at)
      if ((previous > 0) !== (value > 0)) crossings.push(refine((Math.PI * (i - 1)) / STEPS, at))
      const reach = value + distance
      if (reach < nearest.reach) nearest = { bend: at, reach }
      if (reach > farthest.reach) farthest = { bend: at, reach }
      previous = value
    }
    if (crossings.length > 0) {
      bend = crossings.reduce((best, x) => (Math.abs(tipAt(rAt(x)).x) < Math.abs(tipAt(rAt(best)).x) ? x : best))
    } else {
      // 采样点附近再细找一下极值(三分)
      const polish = (start: number, sign: number) => {
        let lo = Math.max(0, start - Math.PI / STEPS)
        let hi = Math.min(Math.PI, start + Math.PI / STEPS)
        for (let k = 0; k < 60; k++) {
          const m1 = lo + (hi - lo) / 3
          const m2 = hi - (hi - lo) / 3
          if (sign * reachAt(rAt(m1)) < sign * reachAt(rAt(m2))) lo = m1
          else hi = m2
        }
        return (lo + hi) / 2
      }
      const near = polish(nearest.bend, -1)
      const far = polish(farthest.bend, 1)
      const nearReach = reachAt(rAt(near))
      const farReach = reachAt(rAt(far))
      bend = distance * distance <= (nearReach * nearReach + farReach * farReach) / 2 ? near : far
    }
  }

  const r = rAt(bend)
  const tip = tipAt(r)
  const upperWanted = (Math.atan2(ty, tx) - Math.atan2(tip.y, tip.x)) / DEG
  const lowerWanted = r / DEG - lowerLocal.shearX
  locals[upperIndex] = {
    ...upperLocal,
    rotation: upperLocal.rotation + wrapDegrees(upperWanted - upperLocal.rotation) * state.mix,
    scaleX: sx * stretchBy, scaleY: c.uniform ? sy * stretchBy : sy, shearX: 0, shearY: 0,
  }
  // 前臂的 y 被当成 0 来解的时候,解完它也真的落到上臂的 x 轴上(对照标准答案:2020christmastree 的 tree8)
  locals[lowerIndex] = { ...lowerLocal, y: cy, rotation: lowerLocal.rotation + wrapDegrees(lowerWanted - lowerLocal.rotation) * state.mix }
}

// ─── transform 约束 ──────────────────────────────────────────────────────────

/**
 * 世界空间的 transform 约束:依次拷旋转、位移、缩放、斜切,各按自己的 mix;relative 是「加上目标的量」而不是「靠向目标的量」。
 * ⚠️ relative 的位移加的是**目标的世界位置**(连同偏移量),不只是偏移量 —— 对照合成探针定的(真实骨架里 relative 又带位移的没有)。
 * ⚠️ mix 是负数时(对照标准答案):旋转、位移两个版本都照算(往反方向推,真实骨架里位移 mix −1 / −0.5 的不少);
 * **缩放 3.8 不生效、4.x 照算**(同一个 sit_fatwoman 的 cover3,位移和缩放的 mix 都是 −0.5:3.8 的运行时里位置动了、缩放没动,
 * 4.1 的运行时里缩放也跟着往反方向走;furry 一家的 body9 也是);斜切两个版本都要大于 0 才生效(合成探针)
 */
function applyTransformWorld(part: SkeletonPart, locals: BoneLocal[], world: Affine[], c: TransformRecord, state: TransformState): void {
  const scales = part.header.major === '3.8' ? (mix: number) => mix > 0 : (mix: number) => mix !== 0
  const target = world[c.target]!
  // 目标被镜像时,角度偏移量跟着反号
  const mirrored = target.a * target.d - target.b * target.c > 0 ? 1 : -1
  const offsetRotation = c.offsetRotation * DEG * mirrored
  const offsetShearY = c.offsetShearY * DEG * mirrored
  for (const index of c.bones) {
    const bone = part.bones[index]!
    const before = world[index]!
    let { a, b, c: cc, d, x, y } = before

    if (state.mixRotate !== 0) {
      let r = Math.atan2(target.c, target.a) + offsetRotation
      if (!c.relative) r -= Math.atan2(cc, a)
      r = wrapRadians(r) * state.mixRotate
      const cos = Math.cos(r)
      const sin = Math.sin(r)
      ;[a, b, cc, d] = [cos * a - sin * cc, cos * b - sin * d, sin * a + cos * cc, sin * b + cos * d]
    }
    if (state.mixX !== 0 || state.mixY !== 0) {
      const p = applyPoint(target, c.offsetX, c.offsetY)
      if (c.relative) {
        x += p.x * state.mixX
        y += p.y * state.mixY
      } else {
        x += (p.x - x) * state.mixX
        y += (p.y - y) * state.mixY
      }
    }
    if (scales(state.mixScaleX)) {
      const s = Math.hypot(a, cc)
      const ts = Math.hypot(target.a, target.c)
      const k = c.relative ? (ts - 1 + c.offsetScaleX) * state.mixScaleX + 1 : s > 1e-5 ? (s + (ts - s + c.offsetScaleX) * state.mixScaleX) / s : 1
      a *= k
      cc *= k
    }
    if (scales(state.mixScaleY)) {
      const s = Math.hypot(b, d)
      const ts = Math.hypot(target.b, target.d)
      const k = c.relative ? (ts - 1 + c.offsetScaleY) * state.mixScaleY + 1 : s > 1e-5 ? (s + (ts - s + c.offsetScaleY) * state.mixScaleY) / s : 1
      b *= k
      d *= k
    }
    if (state.mixShearY > 0) {
      // 两根轴之间的夹角:目标的(relative 时减掉正交的 90°)靠过去 / 加上去
      const by = Math.atan2(d, b)
      const targetAngle = Math.atan2(target.d, target.b) - Math.atan2(target.c, target.a)
      const r = c.relative ? wrapRadians(targetAngle) - Math.PI / 2 : wrapRadians(targetAngle - (by - Math.atan2(cc, a)))
      const angle = by + (r + offsetShearY) * state.mixShearY
      const s = Math.hypot(b, d)
      b = Math.cos(angle) * s
      d = Math.sin(angle) * s
    }

    const next: Affine = { a, b, c: cc, d, x, y }
    const applied = appliedFromWorld(bone, world, next)
    world[index] = next
    if (applied !== null) locals[index] = applied
  }
}

/** 局部空间的 transform 约束:直接在局部值上拷 / 加。⚠️ 真实骨架里没有用到的,没对照过标准答案 */
function applyTransformLocal(locals: BoneLocal[], c: TransformRecord, state: TransformState): void {
  const target = locals[c.target]!
  for (const index of c.bones) {
    const l = locals[index]!
    if (c.relative) {
      locals[index] = {
        x: l.x + (target.x + c.offsetX) * state.mixX,
        y: l.y + (target.y + c.offsetY) * state.mixY,
        rotation: l.rotation + (target.rotation + c.offsetRotation) * state.mixRotate,
        scaleX: l.scaleX * ((target.scaleX - 1 + c.offsetScaleX) * state.mixScaleX + 1),
        scaleY: l.scaleY * ((target.scaleY - 1 + c.offsetScaleY) * state.mixScaleY + 1),
        shearX: l.shearX,
        shearY: l.shearY + (target.shearY + c.offsetShearY) * state.mixShearY,
      }
    } else {
      locals[index] = {
        x: l.x + (target.x - l.x + c.offsetX) * state.mixX,
        y: l.y + (target.y - l.y + c.offsetY) * state.mixY,
        rotation: l.rotation + wrapDegrees(target.rotation - l.rotation + c.offsetRotation) * state.mixRotate,
        scaleX: l.scaleX + (target.scaleX - l.scaleX + c.offsetScaleX) * state.mixScaleX,
        scaleY: l.scaleY + (target.scaleY - l.scaleY + c.offsetScaleY) * state.mixScaleY,
        shearX: l.shearX,
        shearY: l.shearY + wrapDegrees(target.shearY - l.shearY + c.offsetShearY) * state.mixShearY,
      }
    }
  }
}

// ─── path 约束 ───────────────────────────────────────────────────────────────

/** slot 当前挂的 attachment:先在指定的皮肤里找,再到默认皮肤(第一套)里找 */
function attachmentOf(part: SkeletonPart, slot: number, key: string | null, skin: string | undefined): { attachment: Attachment; skin: string } | null {
  if (key === null) return null
  const candidates = [...part.skins.filter((s) => s.name === skin), ...part.skins.slice(0, 1).filter((s) => s.name !== skin)]
  for (const s of candidates) {
    for (const entry of s.slots) {
      if (entry.slot !== slot) continue
      const hit = entry.attachments.find((a) => a.key === key)
      if (hit !== undefined) return { attachment: hit, skin: s.name }
    }
  }
  return null
}

/** 路径的顶点由哪些骨骼决定:不加权的是 slot 的骨骼,加权的是权重里出现的骨骼(这个 slot 在各套皮肤里的 path 都算) */
function pathBones(part: SkeletonPart, slot: number): number[] {
  const out = new Set<number>([part.slots[slot]!.bone])
  for (const s of part.skins) {
    for (const entry of s.slots) {
      if (entry.slot !== slot) continue
      for (const a of entry.attachments) {
        if (a.type !== 'path') continue
        const v = a.data['vertices'] as Vertices | undefined
        if (v?.weighted === true) for (const w of v.weights) for (const influence of w) out.add(influence.bone)
      }
    }
  }
  return [...out]
}

/**
 * 骨骼沿路径排开。和 transform 约束一样直接改世界矩阵再折回局部值。mix 不是正数的那一项不生效。
 * - 方向取切线:第 i 根骨骼的世界位置靠向路径上第 i 个位置(按位移 mix),x 轴转向那里的切线方向(按旋转 mix)
 * - chain scale:x 轴转向「下一个位置」,并且沿 x 轴缩放到正好够着它(缩放也按旋转 mix)
 */
function applyPath(part: SkeletonPart, locals: BoneLocal[], world: Affine[], c: PathRecord, state: PathState, points: readonly { x: number; y: number }[], attachment: Attachment): void {
  const translate = state.mixX > 0 || state.mixY > 0
  const rotate = state.mixRotate > 0
  if (!translate && !rotate) return
  const path = measurePath(points, attachment.data['closed'] === true)
  // attachment 里存着 setup 姿势下到每段曲线末尾的累计长度(闭合的那一段也在里面,开口的路径不用它)
  const setupLengths = (attachment.data['lengths'] as number[] | undefined) ?? []
  const { lengths, boneLengths } = pathLayout(part, c, state, world, path.length, setupLengths[path.curves.length - 1] ?? 0)
  const positions = positionsOnPath(path, lengths)
  // 路径所在的骨骼被镜像时,角度偏移量跟着反号
  const owner = world[part.slots[c.target]!.bone]!
  const offset = c.offsetRotation * DEG * (owner.a * owner.d - owner.b * owner.c > 0 ? 1 : -1)
  const chain = isChainScale(c)
  c.bones.forEach((index, i) => {
    const bone = part.bones[index]!
    const at = positions[i]!
    let { a, b, c: cc, d, x, y } = world[index]!
    if (translate) {
      x += (at.x - x) * state.mixX
      y += (at.y - y) * state.mixY
    }
    let angle = at.angle
    if (chain) {
      const next = positions[i + 1]!
      const dx = next.x - at.x
      const dy = next.y - at.y
      const length = boneLengths[i]!
      if (length !== 0) {
        const k = (Math.hypot(dx, dy) / length - 1) * state.mixRotate + 1
        a *= k
        cc *= k
      }
      // 到下一个位置的间距不是正的(骨骼长度 + spacing ≤ 0,下一个位置和这个重合或者落在后面):方向取路径在下一个位置的切线,
      // 不取「指向下一个位置」—— 不然骨骼掉头朝后(对照标准答案:7037_01_18 的 first_confirm,间距从 −134 动画到 0,过程中短的骨骼间距为负)
      angle = lengths[i + 1]! - lengths[i]! < 1e-5 ? next.angle : Math.atan2(dy, dx)
    }
    if (rotate) {
      const r = wrapRadians(angle - Math.atan2(cc, a) + offset) * state.mixRotate
      const cos = Math.cos(r)
      const sin = Math.sin(r)
      ;[a, b, cc, d] = [cos * a - sin * cc, cos * b - sin * d, sin * a + cos * cc, sin * b + cos * d]
    }
    const next: Affine = { a, b, c: cc, d, x, y }
    const applied = appliedFromWorld(bone, world, next)
    world[index] = next
    if (applied !== null) locals[index] = applied
  })
}

/** 模式不在做了的范围里、所以不会作用的 path 约束(调用方据此报有损) */
export function unsupportedPaths(part: SkeletonPart): PathRecord[] {
  return part.path.filter((c) => {
    if (!pathSupported(c)) return true
    for (const s of part.skins) {
      for (const entry of s.slots) {
        if (entry.slot !== c.target) continue
        if (entry.attachments.some((a) => a.type === 'path' && !pathShapeSupported(a))) return true
      }
    }
    return false
  })
}

// ─── 整个骨架 ────────────────────────────────────────────────────────────────

/**
 * 套着某套皮肤时哪些骨骼、约束在用。标了 skinRequired 的骨骼 / 约束只在「当前皮肤把它列进去了」时才参与;
 * 皮肤列出的骨骼连同它的祖先一起启用。约束的目标骨骼没启用,约束也不作用。不套皮肤(skin 不给)时 skinRequired 的全部停用。
 */
export function activeUnder(part: SkeletonPart, skin: string | undefined): { bones: boolean[]; ik: boolean[]; transform: boolean[]; path: boolean[] } {
  const current = skin === undefined ? undefined : part.skins.find((s) => s.name === skin)
  const bones = part.bones.map((b) => !b.skinRequired)
  for (const index of current?.bones ?? []) for (let i = index; i >= 0 && !bones[i]; i = part.bones[i]!.parent) bones[i] = true
  const listed = (required: boolean, list: readonly number[] | undefined, index: number) => !required || (list?.includes(index) ?? false)
  return {
    bones,
    ik: part.ik.map((c, i) => bones[c.target] === true && listed(c.skinRequired, current?.ik, i)),
    transform: part.transform.map((c, i) => bones[c.target] === true && listed(c.skinRequired, current?.transform, i)),
    path: part.path.map((c, i) => bones[part.slots[c.target]!.bone] === true && listed(c.skinRequired, current?.path, i)),
  }
}

export interface SolveOptions {
  /**
   * 三种「不继承旋转 / 缩放」的继承模式按完整继承算,整个求解在「引擎里实际摆出来的那个世界」里做。默认不开 = 按 Spine 的规则算,
   * 结果和运行时一致。烘焙开着它:引擎的节点表达不了这三种继承,产物里这些骨骼是按完整继承摆的(导出器报 approximated),
   * 约束的目标 / 受约束的骨骼在它们下面时,得跟着产物里实际的位置解,不然受约束的部件和这些骨骼上的部件对不上。
   */
  readonly plainInherit?: boolean
}

export interface ConstrainedPose {
  /** 约束作用之后每根骨骼的局部值 */
  readonly locals: BoneLocal[]
  readonly world: Affine[]
}

/** 受约束直接改姿势的骨骼(IK 的一 / 两根、transform / path 约束的 bones) */
export function constrainedBones(part: SkeletonPart): Set<number> {
  const out = new Set<number>()
  for (const c of part.ik) for (const b of c.bones) out.add(b)
  for (const c of part.transform) for (const b of c.bones) out.add(b)
  for (const c of part.path) for (const b of c.bones) out.add(b)
  return out
}

/**
 * 把约束作用到一组局部值上。animation / time 只用来取约束自己的时间轴(mix 等),骨骼时间轴已经在 base 里了。
 *
 * 更新顺序(对照标准答案定的,race_haibao 上最明显):骨骼按需、父先子后地由**原始局部值**算出世界矩阵;约束按 `order` 依次作用,
 * 作用前先把它依赖的骨骼(目标、受约束的骨骼及其祖先)算好;作用完,受约束骨骼的**所有后代**作废 —— 以后再用到(或最后收尾)时重算。
 * 受约束的骨骼自己不作废。⚠️ 重算时两个版本不一样:
 * - **3.8** 由原始局部值重算:一个约束改了某根骨骼之后,以前作用在它后代上的约束结果就没了(头上的约束排在身体的约束前面,等于白做)
 * - **4.x** 约束改过的局部值留着,只是接到父骨骼的新矩阵上:以前的约束结果跟着父骨骼一起动(对照 4.1 的标准答案:chef_woman1 的 body_B)
 */
export function applyConstraints(part: SkeletonPart, base: readonly BoneLocal[], animation: AnimationData | null, time: number, skin?: string, options: SolveOptions = {}): ConstrainedPose {
  const bones = part.bones
  const count = bones.length
  const pose: PoseOptions = { exactInherit: options.plainInherit !== true }
  const locals = base.map((l) => ({ ...l }))
  const forgetful = part.header.major === '3.8'
  const world: Affine[] = new Array<Affine>(count).fill(IDENTITY)
  const active = activeUnder(part, skin)
  // 没启用的骨骼不参与更新(标成「已经是新的」,谁也不会去算它),最后再按原始局部值补上
  const fresh = active.bones.map((on) => !on)
  const seen = new Array<boolean>(count).fill(false)
  const children: number[][] = bones.map(() => [])
  bones.forEach((b, i) => { if (b.parent >= 0) children[b.parent]!.push(i) })

  const place = (i: number) => { world[i] = boneWorld(bones[i]!, locals[i]!, bones[i]!.parent < 0 ? null : world[bones[i]!.parent]!, pose) }
  /** 重算一根骨骼的世界矩阵。3.8:由原始局部值算,以前约束留在它身上的结果作废;4.x:约束改过的局部值留着,只是接到父骨骼的新矩阵上 */
  const compute = (i: number) => {
    if (forgetful) locals[i] = { ...base[i]! }
    place(i)
    seen[i] = true
  }
  const ensure = (i: number) => {
    if (fresh[i]) return
    if (bones[i]!.parent >= 0) ensure(bones[i]!.parent)
    compute(i)
    fresh[i] = true
  }
  const invalidate = (list: readonly number[]) => {
    for (const i of list) {
      if (active.bones[i] !== true) continue
      if (fresh[i]) invalidate(children[i]!)
      fresh[i] = false
    }
  }

  const queue = [
    ...part.ik.map((c, index) => ({ order: c.order, kind: 'ik' as const, index })),
    ...part.transform.map((c, index) => ({ order: c.order, kind: 'transform' as const, index })),
    ...part.path.map((c, index) => ({ order: c.order, kind: 'path' as const, index })),
  ].filter((item) => active[item.kind][item.index] === true).sort((p, q) => p.order - q.order)
  let attachments: (string | null)[] | null = null
  for (const item of queue) {
    if (item.kind === 'ik') {
      const c = part.ik[item.index]!
      if (c.bones.length === 0) continue
      const first = c.bones[0]!
      const last = c.bones[c.bones.length - 1]!
      ensure(c.target)
      ensure(first)
      if (c.bones.length > 1 && !seen[last]) compute(last)
      const state = ikStateAt(part, item.index, animation, time)
      if (state.mix !== 0) {
        if (c.bones.length === 1) applyIkOne(part, locals, world, c, state, pose)
        else applyIkTwo(part, locals, world, c, state, pose)
        place(first)
        if (last !== first) place(last)
      }
      invalidate(children[first]!)
      fresh[last] = true
    } else if (item.kind === 'path') {
      const c = part.path[item.index]!
      for (const b of pathBones(part, c.target)) ensure(b)
      for (const b of c.bones) ensure(b)
      attachments ??= slotAttachmentsAt(part, animation, time)
      const found = attachmentOf(part, c.target, attachments[c.target] ?? null, skin)
      if (found !== null && pathSupported(c) && pathShapeSupported(found.attachment)) {
        const points = attachmentVertices(part, null, found.attachment, found.skin, c.target, world, animation, time)
        applyPath(part, locals, world, c, pathStateAt(part, item.index, animation, time), points, found.attachment)
      }
      for (const b of c.bones) invalidate(children[b]!)
      for (const b of c.bones) fresh[b] = true
    } else {
      const c = part.transform[item.index]!
      ensure(c.target)
      for (const b of c.bones) {
        if (!c.local) ensure(b)
        else {
          if (bones[b]!.parent >= 0) ensure(bones[b]!.parent)
          if (!seen[b]) compute(b)
        }
      }
      const state = transformStateAt(part, item.index, animation, time)
      if (c.local) {
        applyTransformLocal(locals, c, state)
        for (const b of c.bones) place(b)
      } else applyTransformWorld(part, locals, world, c, state)
      for (const b of c.bones) invalidate(children[b]!)
      for (const b of c.bones) fresh[b] = true
    }
  }
  for (let i = 0; i < count; i++) ensure(i)
  for (let i = 0; i < count; i++) if (active.bones[i] !== true) place(i)
  return { locals, world }
}

export function constrainedLocalsAt(part: SkeletonPart, animation: AnimationData | null, time: number, skin?: string, options: SolveOptions = {}): BoneLocal[] {
  const base = animation === null ? setupLocals(part.bones) : localsAt(part, animation, time)
  return applyConstraints(part, base, animation, time, skin, options).locals
}

/** setup 姿势下(约束也作用)每根骨骼的世界矩阵 */
export function constrainedSetup(part: SkeletonPart, skin?: string, options: SolveOptions = {}): Affine[] {
  return applyConstraints(part, setupLocals(part.bones), null, 0, skin, options).world
}

/** 动画在时间 t 时(约束也作用)每根骨骼的世界矩阵 */
export function constrainedPoseAt(part: SkeletonPart, animation: AnimationData, time: number, skin?: string, options: SolveOptions = {}): Affine[] {
  return applyConstraints(part, localsAt(part, animation, time), animation, time, skin, options).world
}
