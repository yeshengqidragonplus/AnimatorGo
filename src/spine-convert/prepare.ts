import type { BoneRecord, SkeletonPart } from '../spine-format/binary/readSkeleton.ts'
import type { AnimationData, Timeline } from '../spine-format/binary/readAnimations.ts'
import { activeUnder, applyConstraints, decompose, unsupportedPaths } from '../spine-eval/constraints.ts'
import { boneWorld, invert, localsAt, multiply, rotationStep38, setupLocals, type Affine, type BoneLocal } from '../spine-eval/pose.ts'
import type { IssueCollector } from './types.ts'

/**
 * 导出到引擎之前对骨架做的两件事 —— 三个引擎(Unity / Godot / Cocos)的节点只会「父子层级 + 关键帧直接插值」,
 * Spine 有两样东西它们表达不了,在这里折成它们认的形式,后面的写出器照常工作:
 *
 * 1. **3.8 的旋转走最短路径**(`unwrapRotations`):相邻两个旋转关键帧差到 180° 以上时 Spine 3.8 折回来走近路,
 *    引擎是写多少转多少。把关键帧的值改写成连续的角度(每一步都在 ±180° 以内),两边就一样了。4.x 本来就不折,不动。
 * 2. **约束**(`bakeConstraints`):IK / transform / path 约束在三个引擎里都没有行为一致的对应物。用自己的求解器
 *    (spine-eval/constraints.ts,逐根骨骼对照过 Spine 运行时的输出)算出受约束骨骼每一刻的局部值,按 30 fps 烘成关键帧,
 *    约束本身从骨架里拿掉。setup 姿势也按约束作用之后的摆。
 *
 * 烘的范围:只动「约束真的改了它」的骨骼、只动被改的那一组通道(旋转 / 位移 / 缩放 / 斜切),别的时间轴原样留着 ——
 * 一条 IK 只转骨骼,位移和缩放的关键帧(连同贝塞尔)不受影响。皮肤专属的约束按初始皮肤烘一份,换皮肤不会跟着变。
 *
 * ⚠️ **改挂**:path 约束和世界空间的 transform 约束转的是骨骼的世界矩阵。父骨骼缩放不均匀时,转完的矩阵折回父骨骼的坐标系
 * 就带斜切(wave:父骨骼 2.12 × 1,骨骼沿路径弯起来以后斜切到几十度)—— Unity / Cocos 的节点没有斜切,丢掉的话网格差 300 多像素。
 * 这种骨骼往上找一个祖先,相对它不带斜切,就改挂到它下面:世界姿势不变,局部值是纯的位移 / 旋转 / 缩放。找不到就留着斜切
 * (Godot 有 skew 能表达;Unity / Cocos 的导出器照常报斜切丢了)。
 */

export const BAKE_FPS = 30

/** 约束带出来的斜切不到这个角度(度)当它没有:1000 像素远的地方差 0.17 像素 */
const SHEAR_EPS = 0.01

/** 初始皮肤:指定了就用指定的;默认皮肤里有东西(或者根本没有具名皮肤)用默认皮肤,不然用第一套具名皮肤 —— 和三个导出器同一条规则 */
export function initialSkinName(part: SkeletonPart, wanted: string | undefined): string | undefined {
  if (wanted !== undefined) return wanted
  const defaultSkin = part.skins.find((s) => s.name === 'default') ?? part.skins[0]
  const named = part.skins.filter((s) => s !== defaultSkin)
  return (defaultSkin?.slots.length ?? 0) > 0 || named.length === 0 ? defaultSkin?.name : named[0]!.name
}

export function prepareForEngine(input: SkeletonPart, issues: IssueCollector, options: { readonly skin?: string } = {}): SkeletonPart {
  return bakeConstraints(unwrapRotations(input, issues), issues, initialSkinName(input, options.skin))
}

// ─── 3.8 的旋转 ──────────────────────────────────────────────────────────────

/** 3.8:旋转关键帧改写成连续的角度,相邻两帧的差就是 Spine 实际转过的角度(见 pose.ts 的 rotation38) */
export function unwrapRotations(part: SkeletonPart, issues: IssueCollector): SkeletonPart {
  if (part.header.major !== '3.8') return part
  let changed = 0
  const animations = part.animations.map((animation) => {
    let touched = false
    const timelines = animation.timelines.map((t) => {
      if (t.kind !== 'rotate' || t.frames.length < 2) return t
      let previousRaw = Number(t.frames[0]!['value'])
      let previous = previousRaw
      let any = false
      const frames = t.frames.map((f, i) => {
        if (i === 0) return f
        const raw = Number(f['value'])
        const value = previous + rotationStep38(previousRaw, raw)
        previousRaw = raw
        previous = value
        if (Math.abs(value - raw) < 1e-9) return f
        any = true
        return { ...f, value }
      })
      if (!any) return t
      changed++
      touched = true
      return { ...t, frames }
    })
    return touched ? { ...animation, timelines } : animation
  })
  if (changed === 0) return part
  issues.add('info', 'rotation', `${changed} 条旋转时间轴里相邻两帧差到 180° 以上:Spine 3.8 走最短路径,关键帧已改写成连续的角度(引擎是写多少转多少)`)
  return { ...part, animations }
}

// ─── 约束 ────────────────────────────────────────────────────────────────────

const BONE_KINDS: Record<'rotate' | 'translate' | 'scale' | 'shear', readonly string[]> = {
  rotate: ['rotate'],
  translate: ['translate', 'translateX', 'translateY'],
  scale: ['scale', 'scaleX', 'scaleY'],
  shear: ['shear', 'shearX', 'shearY'],
}
type Group = keyof typeof BONE_KINDS

const CONSTRAINT_KIND = (kind: string): boolean => kind === 'ik' || kind === 'transform' || kind.startsWith('path')

/** 动画里所有关键帧的时刻(排好序、去重) */
function keyTimes(animation: AnimationData): number[] {
  const times = new Set<number>()
  for (const t of animation.timelines) for (const f of framesOf(t)) times.add(Number(f['time'] ?? 0))
  return [...times].sort((p, q) => p - q)
}

/** 时间轴的关键帧(deform / sequence 的包在里面一层) */
const framesOf = (t: Timeline): readonly Record<string, unknown>[] =>
  t.kind === 'deform' || t.kind === 'sequence' ? (t.frames[0] as { frames: Record<string, unknown>[] }).frames : t.frames

/**
 * 烘焙的时刻:所有关键帧的时刻,加上 30 fps 的网格(0、1/30、2/30 … 到动画结束)。
 *
 * 关键帧的时刻都要在里面 —— 骨骼在关键帧上拐弯,键不在 30 fps 网格上的动画(24 fps 做的、手拖的)只按网格采会把拐角削掉。
 * ⚠️ 网格上的时刻如果紧挨着一个关键帧(1 毫秒以内)就不要了:Spine 文件里的时刻是 float32,3.8 的正好是 float32 的 k/30,
 * 4.x 的还带着累加的误差(20 秒处写成 20.000002)。烘出来的键和原有的键差个 1e-7 秒的话,引擎当成同一时刻、Spine 的求值不当,
 * 阶梯的轨道(换图、显隐)在这种时刻上两边各说各的;Unity 的 `.anim` 里时刻只写 7 位有效数字,挨太近的两个键还会撞成一个
 */
function bakeTimes(animation: AnimationData): number[] {
  const existing = keyTimes(animation)
  const duration = existing[existing.length - 1] ?? 0
  const nearKey = (t: number): boolean => {
    let lo = 0
    let hi = existing.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (existing[mid]! < t) lo = mid + 1
      else hi = mid
    }
    return [lo - 1, lo].some((i) => existing[i] !== undefined && Math.abs(existing[i]! - t) <= 1e-3)
  }
  const times = new Set<number>([0, ...existing])
  const steps = Math.floor(duration * BAKE_FPS + 1e-4)
  for (let k = 1; k <= steps; k++) {
    const t = Math.fround(k / BAKE_FPS)
    if (t < duration && !nearKey(t)) times.add(t)
  }
  return [...times].sort((p, q) => p - q)
}

/** 往回退这么多秒取「跳变之前」的值 */
const JUST_BEFORE = 1e-5
/** 「一边动一边等着跳」的那一段,跳之前的值提前这么多秒写一个键(引擎里同一时刻不能有两个键) */
const PRE_JUMP = 1e-3

/**
 * 值可能在这些时刻跳变:阶梯键的下一个键、时间轴的第一个键(之前是 setup 的值)、换图(path 约束的路径跟着换)。
 * 逐帧式的阶梯动画不少(joker_1 的 walk:705 个键里 465 个是阶梯的,一拍一个姿势)—— 这些时刻前后各采一次,烘出来的键才能照样跳,
 * 不然每次跳变被抹成一帧的过渡,同一条动画里没受约束的骨骼是跳的、受约束的在补间
 */
function jumpTimes(animation: AnimationData): Set<number> {
  const out = new Set<number>()
  for (const t of animation.timelines) {
    const frames = framesOf(t)
    if (frames.length === 0) continue
    out.add(Number(frames[0]!['time'] ?? 0))
    if (t.kind === 'attachment') {
      for (const f of frames) out.add(Number(f['time'] ?? 0))
      continue
    }
    for (let i = 0; i + 1 < frames.length; i++) if (frames[i]!['curve'] === 'stepped') out.add(Number(frames[i + 1]!['time'] ?? 0))
  }
  out.delete(0)
  return out
}

/** 哪几组通道被约束改了(和没有约束时的局部值比) */
function changedGroups(applied: BoneLocal, base: BoneLocal): Group[] {
  const out: Group[] = []
  const near = (p: number, q: number, eps: number) => Math.abs(p - q) <= eps
  // 旋转差整圈不算改了
  const turn = (((applied.rotation - base.rotation) % 360) + 540) % 360 - 180
  if (Math.abs(turn) > 1e-4) out.push('rotate')
  if (!near(applied.x, base.x, 1e-4) || !near(applied.y, base.y, 1e-4)) out.push('translate')
  if (!near(applied.scaleX, base.scaleX, 1e-6) || !near(applied.scaleY, base.scaleY, 1e-6)) out.push('scale')
  if (!near(applied.shearX, base.shearX, SHEAR_EPS) || !near(applied.shearY, base.shearY, SHEAR_EPS)) out.push('shear')
  return out
}

/** 离 reference 最近的那个等价角度(差整圈) */
const nearestTurn = (angle: number, reference: number): number => angle - 360 * Math.round((angle - reference) / 360)

interface BakedKey { time: number; values: number[]; stepped?: boolean }

/**
 * 去掉落在前后两个键连线上的键(容差内)。阶梯段两头的键都留着。`maxStep`:留下的相邻两键最多差多少 —— 旋转用,
 * 匀速转大半圈的骨骼不能只剩头尾两个键(3.8 的求值、Unity 的四元数都会把差到 180° 以上的两个键折回去走近路)
 */
function thin(keys: readonly BakedKey[], tolerance: number, maxStep = Infinity): BakedKey[] {
  if (keys.length <= 2) return [...keys]
  const out = [keys[0]!]
  for (let i = 1; i < keys.length - 1; i++) {
    const a = out[out.length - 1]!
    const b = keys[i]!
    const c = keys[i + 1]!
    const p = (b.time - a.time) / (c.time - a.time)
    const onLine = a.stepped !== true && b.stepped !== true
      && b.values.every((v, k) => Math.abs(v - (a.values[k]! + (c.values[k]! - a.values[k]!) * p)) <= tolerance && Math.abs(c.values[k]! - a.values[k]!) <= maxStep)
    if (!onLine) out.push(b)
  }
  out.push(keys[keys.length - 1]!)
  return out
}

function timelineOf(kind: Group, owner: number, keys: readonly BakedKey[], is38: boolean): Timeline {
  const frames = keys.map((k, i) => ({
    time: k.time,
    ...(kind === 'rotate' ? { value: k.values[0]! } : { x: k.values[0]!, y: k.values[1]! }),
    ...(i < keys.length - 1 ? { curve: k.stepped === true ? 'stepped' : 'linear' } : {}),
  }))
  return { kind, owner, frames, bezierCount: is38 ? -1 : 0 }
}

/**
 * 一根骨骼的祖先链上有没有继承模式不是「默认 / 只继承位置」的。引擎的节点表达不了这三种继承,产物里这些骨骼按完整继承摆
 * (导出器对它们报 approximated),所以烘焙也在那个「按完整继承摆出来的世界」里解约束(applyConstraints 的 plainInherit)——
 * 依赖这种骨骼的约束,烘出来的姿势和 Spine 里的不一样
 */
function hasExoticAncestry(bones: readonly BoneRecord[], index: number): boolean {
  for (let i = index; i >= 0; i = bones[i]!.parent) if (bones[i]!.transformMode >= 2) return true
  return false
}

/**
 * 把约束烘进受约束骨骼的 setup 值和关键帧,返回不带约束的骨架。`skin` 是初始皮肤:皮肤专属的骨骼 / 约束按它决定用不用,
 * path 约束的路径也从它(和默认皮肤)里找。
 */
export function bakeConstraints(part: SkeletonPart, issues: IssueCollector, skin: string | undefined): SkeletonPart {
  if (part.ik.length + part.transform.length + part.path.length === 0) return part
  const is38 = part.header.major === '3.8'
  const active = activeUnder(part, skin)
  const unsupported = new Set(unsupportedPaths(part))

  // ── 报告:每个约束一条 ──
  const report = (kind: 'ik' | 'transform' | 'path', index: number, name: string, required: boolean, bones: readonly number[], depends: readonly number[]) => {
    const path = `${kind}.${name}`
    if (active[kind][index] !== true) {
      issues.add('info', path, `皮肤专属的约束,初始皮肤${skin === undefined ? '' : ` "${skin}" `}下不生效,没有烘`)
      return
    }
    if (kind === 'path' && unsupported.has(part.path[index]!)) {
      issues.loss(path, '这种 path 约束没有转(非匀速的路径 / 间距按固定值 / 方向取 chain,没有样本可对照),受约束的骨骼停在自己的关键帧上')
      return
    }
    const notes: string[] = []
    if (required) notes.push(`皮肤专属的约束,按初始皮肤 "${skin}" 烘的,换皮肤不会跟着变`)
    if ([...bones, ...depends].some((b) => hasExoticAncestry(part.bones, b))) notes.push('它依赖的骨骼里有非默认继承模式的(引擎的节点只有完整继承,这些骨骼按完整继承摆,约束跟着它们在引擎里的位置解),烘出来的姿势和 Spine 里的不一样')
    issues.add('approximated', path, `${kind === 'ik' ? 'IK' : kind} 约束烘进了受约束骨骼的关键帧(${BAKE_FPS} fps),约束本身不带过去 —— 在引擎里改这几根骨骼要改烘出来的键`
      + (notes.length > 0 ? `;${notes.join(';')}` : ''))
  }
  part.ik.forEach((c, i) => report('ik', i, c.name, c.skinRequired, c.bones, [c.target]))
  part.transform.forEach((c, i) => report('transform', i, c.name, c.skinRequired, c.bones, [c.target]))
  part.path.forEach((c, i) => report('path', i, c.name, c.skinRequired, c.bones, [part.slots[c.target]!.bone]))

  // 可能被约束改到的骨骼(生效的约束的 bones);实际改没改、改了哪组通道逐条动画看
  const candidates = new Set<number>()
  part.ik.forEach((c, i) => { if (active.ik[i] === true) for (const b of c.bones) candidates.add(b) })
  part.transform.forEach((c, i) => { if (active.transform[i] === true) for (const b of c.bones) candidates.add(b) })
  part.path.forEach((c, i) => { if (active.path[i] === true && !unsupported.has(c)) for (const b of c.bones) candidates.add(b) })

  // ── 采样:setup 和每条动画的每个烘焙时刻,约束作用前后的局部值和作用后的世界矩阵 ──
  interface Sample { readonly base: readonly BoneLocal[]; readonly locals: readonly BoneLocal[]; readonly world: readonly Affine[] }
  const setupBase = setupLocals(part.bones)
  const sampleAt = (animation: AnimationData | null, time: number): Sample => {
    const base = animation === null ? setupBase : localsAt(part, animation, time)
    // plainInherit:在引擎里实际摆出来的那个世界里解(见 hasExoticAncestry);下面 consistent 里的 boneWorld 默认也是这么摆的
    const applied = applyConstraints(part, base, animation, time, skin, { plainInherit: true })
    return { base, locals: applied.locals, world: applied.world }
  }
  const setupSample = sampleAt(null, 0)
  const sampled = part.animations.map((animation) => {
    const times = bakeTimes(animation)
    const jumps = jumpTimes(animation)
    return {
      times,
      samples: times.map((time) => sampleAt(animation, time)),
      // 可能跳变的时刻:跳之前的那一瞬也采一次
      before: times.map((time) => (jumps.has(time) ? sampleAt(animation, time - JUST_BEFORE) : null)),
    }
  })
  const everySample = [setupSample, ...sampled.flatMap((a) => [...a.samples, ...a.before.filter((b): b is Sample => b !== null)])]

  // ── 约束作用之后每根骨骼的局部值 ──
  // ⚠️ 不能直接用求解器的 locals:它是 Spine 的「applied 值」,约束摆完一根骨骼当场相对父骨骼**那一刻**的矩阵折出来的。
  // path / transform 约束的骨骼列表里子骨骼排在父骨骼前面时(7042_01_02 的八根骨骼是从梢到根列的),父骨骼随后又被摆了一次,
  // 子骨骼的世界矩阵留在原地、applied 值却是相对旧的父骨骼的 —— 照它烘出来接上去差两千多像素。世界矩阵是对的(对过标准答案),
  // 所以:applied 值接到父骨骼最终的矩阵上还原得出世界矩阵就用它(IK 改的是局部值,旋转 / 缩放的写法原样留着),还原不出就由世界矩阵反解。
  /** 这根骨骼相对 parent 的局部矩阵(只继承位置的骨骼,线性部分就是世界的) */
  const localMatrix = (s: Sample, bone: number, parent: number): Affine | null => {
    if (parent < 0) return s.world[bone]!
    const inv = invert(s.world[parent]!)
    if (inv === null) return null
    const m = multiply(inv, s.world[bone]!)
    return part.bones[bone]!.transformMode === 1 ? { ...s.world[bone]!, x: m.x, y: m.y } : m
  }
  /** 拆出来的 scaleX 恒正;骨骼本来是反着的(scaleX < 0)就换成等价的另一种写法(转 180°、两个缩放都反号),免得相邻两个采样一正一反 */
  const like = (l: BoneLocal, reference: BoneLocal): BoneLocal =>
    l.scaleX * reference.scaleX < 0 ? { ...l, rotation: l.rotation + 180, scaleX: -l.scaleX, scaleY: -l.scaleY } : l
  const consistent = (s: Sample, bone: number): boolean => {
    const record = part.bones[bone]!
    const built = boneWorld(record, s.locals[bone]!, record.parent < 0 ? null : s.world[record.parent]!)
    const w = s.world[bone]!
    return Math.hypot(built.x - w.x, built.y - w.y) <= 1e-3
      && Math.max(Math.abs(built.a - w.a), Math.abs(built.b - w.b), Math.abs(built.c - w.c), Math.abs(built.d - w.d)) <= 1e-5
  }
  /** 一根骨骼在所有采样里用同一种来源:只要有一个采样 applied 值还原不出世界矩阵,就全部由世界矩阵反解(继承模式特殊的反解不了,不动) */
  const resolved = new Set<number>()
  for (const bone of candidates) {
    if (part.bones[bone]!.transformMode >= 2) continue
    if (everySample.some((s) => !consistent(s, bone))) resolved.add(bone)
  }
  const appliedLocal = (s: Sample, bone: number): BoneLocal => {
    if (!resolved.has(bone)) return like(s.locals[bone]!, s.base[bone]!)
    const m = localMatrix(s, bone, part.bones[bone]!.parent)
    return m === null ? s.locals[bone]! : like(decompose(m), s.base[bone]!)
  }

  // ── 改挂:约束带出了斜切的骨骼,往上找一个相对它不带斜切的祖先 ──
  const hoisted = new Map<number, number>()
  for (const bone of [...candidates].sort((p, q) => p - q)) {
    const record = part.bones[bone]!
    if (record.parent < 0 || record.transformMode !== 0) continue
    if (!everySample.some((s) => changedGroups(appliedLocal(s, bone), s.base[bone]!).includes('shear'))) continue
    for (let ancestor = part.bones[record.parent]!.parent; ancestor >= 0; ancestor = part.bones[ancestor]!.parent) {
      const clean = everySample.every((s) => {
        const m = localMatrix(s, bone, ancestor)
        return m !== null && Math.abs(decompose(m).shearY) <= SHEAR_EPS
      })
      if (!clean) continue
      hoisted.set(bone, ancestor)
      issues.add('info', `bone.${record.name}`,
        `约束在世界空间里转它,而父骨骼 "${part.bones[record.parent]!.name}" 缩放不均匀,留在它下面要靠斜切才摆得出来 —— 改挂到 "${part.bones[ancestor]!.name}" 下面(世界姿势不变)`)
      break
    }
  }
  /** 约束作用之后这根骨骼的局部值(改挂了的相对新的父骨骼,斜切已经在容差里,归零) */
  const localOf = (s: Sample, bone: number): BoneLocal => {
    const ancestor = hoisted.get(bone)
    if (ancestor === undefined) return appliedLocal(s, bone)
    return { ...decompose(localMatrix(s, bone, ancestor)!), shearX: 0, shearY: 0 }
  }
  const ALL_GROUPS: readonly Group[] = ['rotate', 'translate', 'scale', 'shear']
  const groupsOf = (s: Sample, bone: number): readonly Group[] => (hoisted.has(bone) ? ALL_GROUPS : changedGroups(appliedLocal(s, bone), s.base[bone]!))

  // ── setup 姿势 ──
  const bones = part.bones.map((bone, i) => {
    if (!candidates.has(i) || groupsOf(setupSample, i).length === 0) return bone
    const l = localOf(setupSample, i)
    return { ...bone, parent: hoisted.get(i) ?? bone.parent, x: l.x, y: l.y, rotation: nearestTurn(l.rotation, bone.rotation), scaleX: l.scaleX, scaleY: l.scaleY, shearX: l.shearX, shearY: l.shearY }
  })
  const setup = setupLocals(bones)

  // ── 每条动画:先算出每根骨骼各组通道的键 ──
  const rest: Record<Group, number> = { rotate: 0, translate: 0, scale: 1, shear: 0 }
  const tolerance: Record<Group, number> = { rotate: 0.005, translate: 0.005, scale: 0.0001, shear: 0.005 }
  const atRest = (g: Group, keys: readonly BakedKey[]) => keys.every((key) => key.values.every((v) => Math.abs(v - rest[g]) <= tolerance[g] / 10))
  const bakedKeys = part.animations.map((_, index) => {
    const { times, samples, before } = sampled[index]!
    const perBone = new Map<number, Map<Group, BakedKey[]>>()
    for (const bone of candidates) {
      // 约束在这条动画里改了哪几组通道;setup 被改过的那几组也得重烘(时间轴的值是相对 setup 的)
      const groups = new Set<Group>(groupsOf(setupSample, bone))
      for (const s of samples) for (const g of groupsOf(s, bone)) groups.add(g)
      for (const s of before) if (s !== null) for (const g of groupsOf(s, bone)) groups.add(g)
      if (groups.size === 0) continue
      const origin = setup[bone]!
      let rotation = origin.rotation
      /** 一个采样里这根骨骼各组通道的值(相对 setup 的偏移;缩放是倍数) */
      const valuesOf = (s: Sample): Record<Group, number[]> => {
        const l = localOf(s, bone)
        rotation = nearestTurn(l.rotation, rotation)
        return {
          rotate: [rotation - origin.rotation],
          translate: [l.x - origin.x, l.y - origin.y],
          scale: [Math.abs(origin.scaleX) < 1e-9 ? 1 : l.scaleX / origin.scaleX, Math.abs(origin.scaleY) < 1e-9 ? 1 : l.scaleY / origin.scaleY],
          shear: [l.shearX - origin.shearX, l.shearY - origin.shearY],
        }
      }
      const keys: Record<Group, BakedKey[]> = { rotate: [], translate: [], scale: [], shear: [] }
      samples.forEach((s, k) => {
        const time = times[k]!
        const earlier = before[k]
        if (earlier !== null && earlier !== undefined && k > 0) {
          // 这一刻前后的值不一样 = 跳变。跳之前一直停着的:上一个键改成阶梯;一边动一边等着跳的:跳之前的值提前一点写一个阶梯键
          const left = valuesOf(earlier)
          const right = valuesOf(s)
          for (const g of groups) {
            // 门槛比抽键的容差宽十倍:差这么一点的「跳变」看不出来,不值得多写一个键
            const differs = (p: readonly number[], q: readonly number[]) => p.some((v, i) => Math.abs(v - q[i]!) > tolerance[g] * 10)
            const previous = keys[g][keys[g].length - 1]!
            if (differs(left[g], right[g])) {
              if (differs(left[g], previous.values)) keys[g].push({ time: time - Math.min(PRE_JUMP, (time - previous.time) / 2), values: left[g], stepped: true })
              else previous.stepped = true
            }
            keys[g].push({ time, values: right[g] })
          }
          return
        }
        const values = valuesOf(s)
        for (const g of groups) keys[g].push({ time, values: values[g] })
      })
      perBone.set(bone, new Map([...groups].map((g) => [g, keys[g]])))
    }
    return perBone
  })

  // ⚠️ 一根骨骼的某组通道只要在**任何一条**动画里被烘出了动作,**每条**动画都要有它的时间轴 —— 哪怕这条动画里它正好停在 setup 上。
  // Cocos 的 cc.Animation 换剪辑不回 setup(新剪辑没键的属性留着上一条的值):wave 的 `12` 里十根骨骼停在 setup 的位置上,
  // 不写键的话接在别的动画后面播,骨骼留在上一条动画的位置,网格被扯出去一截(探针里一条接一条定格,一眼看得见)。
  // Godot 也要同一属性在所有动画里都有轨道;Unity 靠 Write Defaults 兜着,多写无害
  const moving = new Set<string>()
  for (const perBone of bakedKeys) {
    for (const [bone, groups] of perBone) for (const [g, keys] of groups) if (!atRest(g, keys)) moving.add(`${bone}:${g}`)
  }

  const animations = part.animations.map((animation, index) => {
    const perBone = bakedKeys[index]!
    const baked: Timeline[] = []
    for (const bone of candidates) {
      for (const g of ALL_GROUPS) {
        if (!moving.has(`${bone}:${g}`)) continue
        const keys = perBone.get(bone)?.get(g)
        if (keys !== undefined) {
          baked.push(timelineOf(g, bone, thin(keys, tolerance[g], g === 'rotate' ? 170 : Infinity), is38))
        } else if (!animation.timelines.some((t) => t.owner === bone && BONE_KINDS[g].includes(t.kind))) {
          // 这条动画里约束没碰这组通道、原来也没有它的时间轴:写一个停在 setup 上的键
          baked.push(timelineOf(g, bone, [{ time: 0, values: g === 'rotate' ? [rest[g]] : [rest[g], rest[g]] }], is38))
        }
      }
    }
    const timelines = animation.timelines.filter((t) => {
      if (CONSTRAINT_KIND(t.kind)) return false
      const groups = perBone.get(t.owner)
      if (groups === undefined) return true
      for (const g of groups.keys()) if (BONE_KINDS[g].includes(t.kind)) return false
      return true
    })
    return { ...animation, timelines: [...timelines, ...baked] }
  })

  return { ...part, bones, animations, ik: [], transform: [], path: [] }
}
