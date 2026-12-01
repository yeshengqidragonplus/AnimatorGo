import type { SkeletonPart } from '../../spine-format/binary/readSkeleton.ts'
import type { Attachment } from '../../spine-format/binary/readSkins.ts'
import type { AnimationData, Timeline } from '../../spine-format/binary/readAnimations.ts'
import type { Atlas } from '../../core/atlas.ts'
import { encodePng, type Image } from '../../unity/png.ts'
import { unityGuid } from '../../unity/ids.ts'
import { MATERIAL_FILE_ID } from '../../unity/writeMaterial.ts'
import { MESH_FILE_ID } from '../../unity/writeMesh.ts'
import { writeNativeMeta, writePrefabMeta } from '../../unity/writeMeta.ts'
import type { RenderPipeline } from '../../unity/writePrefab.ts'
import { VAT_SCRIPT_FILE, VAT_SHADER_FILES, writePlainTextureMeta, writeVatMaterial, writeVatMesh, writeVatPrefab, type VatBlend, type VatClip, type VatSubMesh, type VatVertex } from '../../unity/vatAssets.ts'
import { lastPerProperty } from '../../spine-format/duplicateTimelines.ts'
import { constrainedPoseAt, constrainedSetup, unsupportedPaths } from '../../spine-eval/constraints.ts'
import { attachmentVertices } from '../../spine-eval/vertices.ts'
import { drawOrderAt, slotAttachmentsAt } from '../../spine-eval/slots.ts'
import { drawOrderOf, type DrawOrderOffset } from '../../spine-eval/drawOrder.ts'
import { slotColorAt, unpackRgba } from '../../spine-eval/color.ts'
import { sequenceFrameAt, sequenceRegionName, type SequenceKey } from '../../spine-eval/sequence.ts'
import type { Affine } from '../../spine-eval/pose.ts'
import { IssueCollector, type ConversionIssue } from '../types.ts'
import { initialSkinName } from '../prepare.ts'
import { detectPremultiplied, unpremultiply } from './alpha.ts'
import { bakeAtlas, type BakedRect } from './bakeAtlas.ts'
import { resolveLinkedMeshes } from './linkedMesh.ts'
import { uvToRect } from './mesh.ts'
import { CLIP_PIECE_MAX_VERTICES, clippedBy, convexPieces, piecesStillValid } from './vatClip.ts'

/**
 * Spine(中转模型)→ Unity 的 **VAT**(Vertex Animation Texture,顶点动画贴图)。
 *
 * 正常动画的出口(export.ts)把骨骼、蒙皮、关键帧搬进 Unity,每帧由 CPU 算。这里反过来:把每一帧每个顶点最后落在哪
 * **提前算完存进一张贴图**,运行时着色器按时间去查,CPU 不算骨骼、不蒙皮 —— 同屏几百上千个角色时用。只能播、不能改。
 *
 * 因为烘的是最终的顶点位置,Spine 里是什么样烘出来就是什么样:约束、非默认继承、斜切、每顶点任意多根骨骼、deform
 * 都是求值器(spine-eval,对照过 Spine 运行时)直接算出来的,没有「引擎表达不了」这回事。来源是中转模型,所以 Unity 的
 * 正常动画(`pnpm from-unity` 读回来的)也走这里。
 *
 * 产物:一张网格 + 一张数据贴图 + 图集 + 材质 + 一个 prefab(MeshRenderer + AnimatorGoVat)。排法见 docs/VAT.md:
 *
 * - **数据贴图**(RGBA32,不压缩、线性、Point):一帧占 `rowsPerFrame` 行,每个顶点一个像素、每个部件一个像素,遮罩的每个凸块一小段
 *   - 顶点:RG = x(最高位 = 这一帧到下一帧不插值,剩 15 位),BA = y(16 位),在全部动画的包围盒里归一
 *   - 部件:RGBA = slot 颜色 × attachment 颜色(sRGB、直通 alpha);这一帧没挂这张图的全 0
 *   - 遮罩凸块:一个头(R = 这一帧几个顶点,G = 255 是「这一帧不裁」,B = 255 是「到下一帧不插值」)+ 顶点(和上面的顶点同一种写法)
 * - **网格**:每个「可能显示的挂图」一份几何,按绘制顺序排;绘制顺序会变的 slot 排几份,每一刻只亮一份(见 layersOf);
 *   被遮罩裁的部件,遮罩拆成几个凸块就排几份(见 vatClip.ts)
 * - **子网格**:混合方式每换一次是一段、一次绘制。normal 和 additive 是同一段(预乘颜色,additive 的 alpha 写 0);
 *   multiply / screen 的混合因子不一样,各自成段。没有 multiply / screen 的骨架整个是一次绘制
 * - **动画**:每条按 `fps` 均匀重采样(首尾都采),排成连续的若干帧;第 0 帧是 setup
 */

export interface UnityVatFile {
  readonly path: string
  readonly content: string | Uint8Array
}

export interface VatExportOptions {
  readonly name: string
  readonly pixelsPerUnit: number
  readonly renderPipeline: RenderPipeline
  /** 烘哪套皮肤;不给按三个导出器同一条规则取初始皮肤。一个 VAT 只有一套皮肤 */
  readonly skin?: string
  /** 每秒采几帧,默认 30 */
  readonly fps?: number
  /** 不编码图集 PNG(测试 / 试运行用) */
  readonly skipImages?: boolean
}

export interface VatExportResult {
  readonly files: UnityVatFile[]
  readonly issues: readonly ConversionIssue[]
  /** 要拷进 AnimatorGoRuntime/ 的文件(tools/unity/runtime/ 里的文件名) */
  readonly runtimeFiles: readonly string[]
  /** 实际烘的骨架(linkedmesh 已展开)和皮肤 —— 测试拿它当 Spine 那边的参照 */
  readonly part: SkeletonPart
  readonly skin: string
  readonly clips: readonly VatClip[]
  readonly stats: {
    /** 数据贴图里的顶点数(网格的顶点数可以更多:被遮罩裁的部件每个凸块排一份) */
    readonly vertices: number
    readonly triangles: number
    readonly parts: number
    readonly frames: number
    readonly textureWidth: number
    readonly textureHeight: number
    /** 子网格数 = 绘制次数 */
    readonly draws: number
    /** 遮罩凸块在数据贴图里占了几段 */
    readonly clipPieces: number
  }
}

export const VAT_DEFAULT_FPS = 30
/** 数据贴图的宽 / 高上限:超过 4096 有的手机放不下(报出来),超过 16384 哪儿都放不下(直接失败) */
const SAFE_TEXTURE_SIZE = 4096
const MAX_TEXTURE_SIZE = 16384
/** 一个跳变前后,顶点挪了超过这么多像素才算「跳」(这一帧到下一帧不插值) */
const JUMP_PIXELS = 0.5
/** 往回退这么多秒取「跳变之前」 */
const JUST_BEFORE = 1e-5
/**
 * 每一帧的取样时刻比帧的整点晚这么多秒(0.1 毫秒)。Spine 里的键大多打在 30 fps 的整帧上,可存的是 float32:第 18 帧的键是
 * 0.6000000238 秒,比算出来的整点(时长 × 18 ÷ 帧数)晚一百万分之一帧 —— 正好在整点取样的话这一帧还没到键,换图 / 绘制顺序 /
 * 阶梯跳变要到下一帧才出现,平白晚一帧(1+4Title:猫爪该挪到桌子前面的那一帧还在后面)。晚取 0.1 毫秒,落在整帧上的键都算进这一帧;
 * 连续的运动差 0.1 毫秒看不出来。位置、颜色、换图、顺序、遮罩全按同一个时刻取,一帧是一张完整的快照
 */
export const VAT_SAMPLE_NUDGE = 1e-4

/** additive 能和 normal 放进同一次绘制(预乘颜色 + alpha 写 0);multiply / screen 的混合因子不一样,各自一段子网格 */
const BLEND_ADDITIVE = 1
const BLEND_OF_MODE: readonly VatBlend[] = ['normal', 'normal', 'multiply', 'screen']
const MATERIAL_SUFFIX: Record<VatBlend, string> = { normal: '', multiply: '_multiply', screen: '_screen' }

interface Part {
  /** 在网格里排第几层(绘制顺序里的位置,见 layersOf) */
  readonly layer: number
  readonly slot: number
  readonly key: string
  /** 序列帧的第几帧;不是序列帧为 -1 */
  readonly frame: number
  readonly attachment: Attachment
  /** 求顶点时用的 attachment(序列帧换了 path;继承 deform 的 linkedmesh 换成父网格的键名)和 deform 所在的皮肤 */
  readonly evalAttachment: Attachment
  readonly evalSkin: string
  readonly rect: BakedRect
  readonly uvs: readonly { u: number; v: number }[]
  readonly triangles: readonly number[]
  readonly firstVertex: number
  readonly vertexCount: number
}

const framesOf = (t: Timeline): readonly Record<string, unknown>[] =>
  t.kind === 'deform' || t.kind === 'sequence' ? (t.frames[0] as { frames: Record<string, unknown>[] }).frames : t.frames

function durationOf(anim: AnimationData): number {
  let end = 0
  for (const t of anim.timelines) for (const f of framesOf(t)) end = Math.max(end, Number(f['time'] ?? 0))
  return end
}

/** 值可能跳变的时刻:阶梯键的下一个键、时间轴的第一个键(之前是 setup 的值) */
function jumpTimes(anim: AnimationData): number[] {
  const out = new Set<number>()
  for (const t of anim.timelines) {
    if (t.kind === 'attachment' || t.kind === 'drawOrder' || t.kind === 'event') continue
    const frames = framesOf(t)
    if (frames.length === 0) continue
    out.add(Number(frames[0]!['time'] ?? 0))
    for (let i = 0; i + 1 < frames.length; i++) if (frames[i]!['curve'] === 'stepped') out.add(Number(frames[i + 1]!['time'] ?? 0))
  }
  out.delete(0)
  return [...out].sort((p, q) => p - q)
}

/**
 * 绘制顺序 → 网格里的层。一次绘制里三角形按索引的先后画,着色器改不了这个先后;绘制顺序会变的骨架,
 * 把「所有出现过的顺序」合成一个公共超序列(每个顺序都是它的子序列):挪过位的 slot 在序列里出现几次,
 * 每一刻只亮和当时顺序对得上的那一份。没挪过位的 slot 只有一份。
 *
 * 返回层的序列(每层是哪个 slot),和「给一个顺序,每个 slot 该亮第几层」。
 */
export function layersOf(orders: readonly (readonly number[])[]): { layers: number[]; place: (order: readonly number[]) => number[] } {
  let layers = [...(orders[0] ?? [])]
  /** 这个顺序是不是 layers 的子序列;是的话返回每个 slot 落在第几层(贪心取最靠前的) */
  const fits = (order: readonly number[]): number[] | null => {
    const out: number[] = []
    let cursor = 0
    for (const slot of order) {
      while (cursor < layers.length && layers[cursor] !== slot) cursor++
      if (cursor >= layers.length) return null
      out[slot] = cursor++
    }
    return out
  }
  for (const order of orders.slice(1)) {
    if (fits(order) !== null) continue
    // 最长公共子序列:对得上的留着,对不上的那几个 slot 在新位置再排一份
    const n = layers.length
    const m = order.length
    const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = layers[i] === order[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    const merged: number[] = []
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (layers[i] === order[j]) { merged.push(layers[i]!); i++; j++ }
      else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) merged.push(layers[i++]!)
      else merged.push(order[j++]!)
    }
    while (i < n) merged.push(layers[i++]!)
    while (j < m) merged.push(order[j++]!)
    layers = merged
  }
  return {
    layers,
    place: (order) => {
      const out = fits(order)
      if (out === null) throw new Error('绘制顺序不在预先收集的集合里')
      return out
    },
  }
}

export function exportToUnityVat(input: SkeletonPart, atlas: Atlas, sources: ReadonlyMap<string, Image>, options: VatExportOptions): VatExportResult {
  const issues = new IssueCollector()
  const { part, timelineParents } = resolveLinkedMeshes(input, issues)
  const is38 = part.header.major === '3.8'
  const fps = options.fps ?? VAT_DEFAULT_FPS
  const ppu = options.pixelsPerUnit
  const name = options.name
  const base = `${name}_vat`

  const defaultSkin = part.skins.find((s) => s.name === 'default') ?? part.skins[0]
  const skinName = initialSkinName(part, options.skin) ?? defaultSkin?.name ?? 'default'
  const skin = part.skins.find((s) => s.name === skinName)
  if (skin === undefined) throw new Error(`没有皮肤 "${skinName}"(有:${part.skins.map((s) => s.name).join('、')})`)
  if (part.skins.filter((s) => s.slots.length > 0).length > 1) {
    issues.add('info', 'skin', `一个 VAT 只烘一套皮肤:这次是 "${skinName}"。别的皮肤用 --skin 各烘一份`)
  }
  /** slot 上键名为 key 的 attachment:先在烘的那套皮肤里找,再到默认皮肤里找(Spine 的规则) */
  const lookup = (slot: number, key: string): { attachment: Attachment; skin: string } | null => {
    for (const s of [skin, defaultSkin]) {
      const hit = s?.slots.find((e) => e.slot === slot)?.attachments.find((a) => a.key === key)
      if (hit !== undefined) return { attachment: hit, skin: s!.name }
    }
    return null
  }

  // ── 每条动画去掉重复的时间轴(Spine 只播最后一条),后面全用它 ──
  const animations = part.animations.map((a) => ({ ...a, timelines: lastPerProperty(a.timelines).kept }))

  // ── 哪些挂图可能显示:setup 挂着的 + 任何动画的换图时间轴点到的 ──
  const keysOfSlot = part.slots.map((s) => new Set<string>(s.attachmentName === null ? [] : [s.attachmentName]))
  for (const anim of animations) {
    for (const t of anim.timelines) {
      if (t.kind !== 'attachment') continue
      for (const f of t.frames) if (typeof f['name'] === 'string') keysOfSlot[t.owner]?.add(f['name'])
    }
  }
  interface Candidate { slot: number; key: string; frame: number; attachment: Attachment; evalAttachment: Attachment; evalSkin: string; regionName: string }
  const candidates: Candidate[][] = part.slots.map(() => [])
  /** 遮罩:slot + 键名认一个(同一个 slot 可以换着挂几个形状)。多边形和别的 attachment 一样跟着骨骼、deform 走 */
  interface ClipSource { readonly slot: number; readonly key: string; readonly attachment: Attachment; readonly skin: string; readonly end: number }
  const clipSources: ClipSource[] = []
  const clipSourceIndex = new Map<string, number>()
  part.slots.forEach((_, slot) => {
    for (const key of keysOfSlot[slot]!) {
      const found = lookup(slot, key)
      if (found === null) continue
      const a = found.attachment
      if (a.type === 'clipping') {
        clipSourceIndex.set(`${slot}/${key}`, clipSources.length)
        clipSources.push({ slot, key, attachment: a, skin: found.skin, end: a.data['endSlot'] as number })
        continue
      }
      if (a.type !== 'region' && a.type !== 'mesh') continue
      const path = (a.data['path'] as string | null | undefined) ?? a.name
      // 继承 deform 的 linkedmesh:deform 时间轴是按父网格的皮肤 + 键名记的
      const parent = timelineParents.get(a)
      const forDeform: Attachment = parent === undefined ? a : { ...a, key: parent.key, name: parent.key }
      const evalSkin = parent?.skin ?? found.skin
      if (a.sequence === null) {
        candidates[slot]!.push({ slot, key, frame: -1, attachment: a, evalAttachment: forDeform, evalSkin, regionName: path })
      } else {
        // 4.1 序列帧:每一帧是另一张图(region 的话连四角都不一样),各算一个部件
        for (let i = 0; i < a.sequence.count; i++) {
          const regionName = sequenceRegionName(path, a.sequence, i)
          candidates[slot]!.push({ slot, key, frame: i, attachment: a, evalAttachment: { ...forDeform, data: { ...forDeform.data, path: regionName } }, evalSkin, regionName })
        }
      }
    }
  })

  // ── 图集:和正常动画的出口同一个烘法(摆正、直通 alpha),尽量排进一页 ──
  const straight = new Map<string, Image>()
  for (const [pageName, image] of sources) {
    const declared = atlas.pages.find((p) => p.name === pageName)?.pma === true
    straight.set(pageName, declared || detectPremultiplied(image) ? unpremultiply(image) : image)
  }
  const baked = bakeAtlas(atlas, straight, candidates.flatMap((list) => list.map((c) => c.regionName)), { maxSize: 4096, padding: 4 })
  for (const missing of baked.missing) issues.loss(`region.${missing}`, `图集里没有 "${missing}",用到它的部件不会显示`)
  if (baked.pages.length > 4) issues.loss('atlas', `图集烘出来有 ${baked.pages.length} 页,VAT 的着色器最多认 4 页 —— 第 5 页起的部件不会显示`)

  // ── 绘制顺序 → 层 ──
  const setupOrder = part.slots.map((_, i) => i)
  const orders: number[][] = [setupOrder]
  const seenOrders = new Set<string>([setupOrder.join(',')])
  for (const anim of animations) {
    for (const f of anim.timelines.find((t) => t.kind === 'drawOrder')?.frames ?? []) {
      const order = drawOrderOf(part.slots.length, (f['offsets'] as DrawOrderOffset[] | undefined) ?? [])
      if (!seenOrders.has(order.join(','))) { seenOrders.add(order.join(',')); orders.push(order) }
    }
  }
  const { layers, place } = layersOf(orders)
  const placeCache = new Map<string, number[]>()
  const layerOfSlotAt = (order: readonly number[]): number[] => {
    const id = order.join(',')
    let hit = placeCache.get(id)
    if (hit === undefined) { hit = place(order); placeCache.set(id, hit) }
    return hit
  }

  // ── 部件:按层的先后排,每层是这个 slot 可能显示的每个挂图 ──
  const parts: Part[] = []
  let vertexTotal = 0
  layers.forEach((slot, layer) => {
    for (const c of candidates[slot]!) {
      const rect = baked.rects.get(c.regionName)
      if (rect === undefined || rect.page >= 4) continue
      const page = baked.pages[rect.page]!
      const uvOf = (x: number, y: number) => ({ u: (rect.x + x) / page.width, v: (rect.y + y) / page.height })
      let uvs: { u: number; v: number }[]
      let triangles: readonly number[]
      if (c.attachment.type === 'region') {
        // attachmentVertices 的四角:左下、右下、右上、左上
        uvs = [uvOf(0, 0), uvOf(rect.width, 0), uvOf(rect.width, rect.height), uvOf(0, rect.height)]
        triangles = [0, 1, 2, 0, 2, 3]
      } else {
        const raw = c.attachment.data['uvs'] as number[]
        const count = c.attachment.data['vertexCount'] as number
        uvs = Array.from({ length: count }, (_, j) => { const r = uvToRect(raw[j * 2]!, raw[j * 2 + 1]!, rect.region); return uvOf(r.x, r.y) })
        triangles = c.attachment.data['triangles'] as number[]
      }
      parts.push({ layer, slot, key: c.key, frame: c.frame, attachment: c.attachment, evalAttachment: c.evalAttachment, evalSkin: c.evalSkin, rect, uvs, triangles, firstVertex: vertexTotal, vertexCount: uvs.length })
      vertexTotal += uvs.length
    }
  })
  if (parts.length === 0) throw new Error(`"${name}" 在皮肤 "${skinName}" 下没有任何画得出来的部件`)

  // ── 有损的地方 ──
  const usedSlots = new Set(parts.map((p) => p.slot))
  part.slots.forEach((slot, i) => {
    if (usedSlots.has(i) && BLEND_OF_MODE[slot.blendMode] === undefined) issues.loss(`slot.${slot.name}`, `不认识的混合模式 ${slot.blendMode},按 normal 画`)
  })
  for (const anim of animations) {
    if (anim.timelines.some((t) => t.kind === 'twoColor' || t.kind === 'slotColor3' || t.kind === 'slotColor4')) issues.loss(`${anim.name}.color`, '两色染色的暗色部分没有对应物,只保留亮色')
    if (anim.timelines.some((t) => t.kind === 'event')) issues.add('info', `${anim.name}.events`, 'Spine 事件没有转(VAT 没有时间轴,事件按时间自己触发)')
  }
  for (const c of unsupportedPaths(part)) issues.loss(`path.${c.name}`, '这种 path 约束没有转(非匀速的路径 / 间距按固定值 / 方向取 chain),受约束的骨骼停在自己的关键帧上')

  // ── 帧:第 0 帧 setup,然后每条动画均匀重采样(首尾都采,最后一帧是结尾的姿势)──
  interface Row { readonly anim: (typeof animations)[number] | null; readonly time: number }
  const rows: Row[] = [{ anim: null, time: 0 }]
  const clips: VatClip[] = []
  for (const anim of animations) {
    const duration = durationOf(anim)
    const intervals = duration <= 0 ? 0 : Math.max(1, Math.round(duration * fps))
    clips.push({ name: anim.name, firstFrame: rows.length, intervals, duration, step: false })
    for (let i = 0; i <= intervals; i++) rows.push({ anim, time: (intervals === 0 ? 0 : (duration * i) / intervals) + VAT_SAMPLE_NUDGE })
  }

  /** 这一刻每个顶点在哪、每个遮罩的多边形在哪(Spine 像素,Y 朝上) */
  const sampleAt = (anim: Row['anim'], time: number): { positions: Float64Array; polygons: { x: number; y: number }[][] } => {
    const pose: Affine[] = anim === null ? constrainedSetup(part, skinName) : constrainedPoseAt(part, anim, time, skinName)
    const out = new Float64Array(vertexTotal * 2)
    for (const p of parts) {
      const points = attachmentVertices(part, atlas, p.evalAttachment, p.evalSkin, p.slot, pose, anim, time)
      points.forEach((q, j) => { out[(p.firstVertex + j) * 2] = q.x; out[(p.firstVertex + j) * 2 + 1] = q.y })
    }
    return { positions: out, polygons: clipSources.map((c) => attachmentVertices(part, atlas, c.attachment, c.skin, c.slot, pose, anim, time)) }
  }
  /** 这一刻每个 slot 被哪个遮罩裁(clipSources 的下标,-1 = 不裁)。跟着当时的绘制顺序和遮罩挂没挂着走,见 clippedBy */
  const clipOfSlotAt = (anim: Row['anim'], time: number): Int32Array => {
    const out = new Int32Array(part.slots.length).fill(-1)
    if (clipSources.length === 0) return out
    const shown = slotAttachmentsAt(part, anim, time)
    const sourceAt = (slot: number): number | undefined => {
      const key = shown[slot]
      return key === null || key === undefined ? undefined : clipSourceIndex.get(`${slot}/${key}`)
    }
    const by = clippedBy(drawOrderAt(part, anim, time), part.slots.length, (slot) => {
      const s = sourceAt(slot)
      return s === undefined ? null : clipSources[s]!.end
    })
    by.forEach((clipSlot, slot) => { if (clipSlot >= 0) out[slot] = sourceAt(clipSlot) ?? -1 })
    return out
  }
  /** 这一刻每个部件挂没挂着(shown)、什么颜色(0..1,直通 alpha,sRGB) */
  const tintsAt = (anim: Row['anim'], time: number): { tint: Float64Array; shown: Uint8Array } => {
    const shown = slotAttachmentsAt(part, anim, time)
    const layerOf = layerOfSlotAt(drawOrderAt(part, anim, time))
    const out = new Float64Array(parts.length * 4)
    const on = new Uint8Array(parts.length)
    parts.forEach((p, i) => {
      if (shown[p.slot] !== p.key || layerOf[p.slot] !== p.layer) return
      if (p.frame >= 0) {
        const seq = p.attachment.sequence!
        const tl = anim?.timelines.find((t) => {
          if (t.kind !== 'sequence' || t.owner !== p.slot) return false
          const d = t.frames[0] as { skin: number | string; attachment: string }
          const s = typeof d.skin === 'number' ? part.skins[d.skin]?.name : d.skin
          return s === p.evalSkin && (d.attachment === p.key || d.attachment === p.attachment.name)
        })
        const keys = tl === undefined ? undefined : (tl.frames[0] as unknown as { frames: SequenceKey[] }).frames
        if (sequenceFrameAt(keys, seq, time) !== p.frame) return
      }
      const slot = part.slots[p.slot]!
      const timelines = anim === null ? [] : anim.timelines.filter((t) => t.owner === p.slot && (t.kind === 'color' || t.kind === 'twoColor' || t.kind.startsWith('slotColor')))
      const c = slotColorAt(timelines, unpackRgba(slot.color), time, is38)
      const own = unpackRgba((p.attachment.data['color'] as number | undefined) ?? -1)
      for (let k = 0; k < 4; k++) out[i * 4 + k] = Math.min(1, Math.max(0, c[k]! * own[k]!))
      on[i] = 1
    })
    return { tint: out, shown: on }
  }

  const samples = rows.map((r) => sampleAt(r.anim, r.time))
  const positions = samples.map((s) => s.positions)
  const polygons = samples.map((s) => s.polygons)
  const tintRows = rows.map((r) => tintsAt(r.anim, r.time))
  const tints = tintRows.map((r) => r.tint)
  const shownAt = tintRows.map((r) => r.shown)
  /** 这一帧和下一帧是不是同一条动画里相邻的两帧(着色器只在这样的两帧之间插值) */
  const hasNext = new Uint8Array(rows.length)
  for (const clip of clips) for (let i = 0; i < clip.intervals; i++) hasNext[clip.firstFrame + i] = 1

  // ── 遮罩 ──
  // 分组:每一帧「被谁裁」完全一样的 slot 共用一组凸块。通常一个遮罩一组;绘制顺序动画把某个 slot 挪进 / 挪出范围的,它自己一组
  const clipOfSlot = rows.map((r) => clipOfSlotAt(r.anim, r.time))
  const groups: { readonly source: Int32Array }[] = []
  const groupOfSlot = new Int32Array(part.slots.length).fill(-1)
  const groupBySignature = new Map<string, number>()
  part.slots.forEach((_, slot) => {
    if (!usedSlots.has(slot)) return
    const source = Int32Array.from(rows, (_row, f) => clipOfSlot[f]![slot]!)
    if (source.every((s) => s < 0)) return
    const signature = source.join(',')
    let g = groupBySignature.get(signature)
    if (g === undefined) {
      g = groups.length
      groups.push({ source })
      groupBySignature.set(signature, g)
    }
    groupOfSlot[slot] = g
  })
  // 每个遮罩每一帧拆成凸块。上一帧的拆法这一帧还成立(每块还是凸的)就接着用 —— 这样两帧之间凸块的顶点对得上、能插值;
  // 不成立了(多边形被 deform 拉变形、骨骼翻面)才重拆,换拆法的那一帧标「不插值」
  interface Pieces { readonly pieces: readonly (readonly number[])[]; readonly version: number }
  const piecesOf: (Pieces | null)[][] = clipSources.map(() => new Array<Pieces | null>(rows.length).fill(null))
  for (let s = 0; s < clipSources.length; s++) {
    let previous: Pieces | null = null
    let version = 0
    for (let f = 0; f < rows.length; f++) {
      if (!groups.some((g) => g.source[f] === s)) continue
      const polygon = polygons[f]![s]!
      if (previous === null || !piecesStillValid(polygon, previous.pieces)) previous = { pieces: convexPieces(polygon), version: ++version }
      piecesOf[s]![f] = previous
    }
  }
  /** 遮罩的多边形在这个间隔里跳没跳(阶梯键),跳了的这一帧到下一帧不插值 */
  const polygonJumps = rows.map(() => new Uint8Array(clipSources.length))

  // ── 跳变:阶梯键让骨骼 / 网格从一个地方直接到另一个地方。这一帧到下一帧照常插值的话,跳变被抹成一帧的滑动 ——
  //    同时换了图的部件会拖着旧图滑过去。跳了的顶点标上「不插值」:停在这一帧,到下一帧直接过去 ──
  const hold = rows.map(() => new Uint8Array(vertexTotal))
  let held = 0
  clips.forEach((clip, index) => {
    if (clip.intervals === 0) return
    const anim = animations[index]!
    for (const tau of jumpTimes(anim)) {
      if (tau > clip.duration + 1e-9) continue
      // tau 落在哪两帧的取样时刻之间:(t_i, t_{i+1}],t_i = 第 i 帧的整点 + VAT_SAMPLE_NUDGE —— 第 i 帧取到的还是跳之前的,
      // 第 i + 1 帧是跳之后的,所以第 i 帧到下一帧不插值。跳变在第 0 帧的取样时刻之前的,第 0 帧已经是跳之后的了,不用标
      const at = ((tau - VAT_SAMPLE_NUDGE) / clip.duration) * clip.intervals
      if (at <= 0) continue
      const interval = Math.min(clip.intervals - 1, Math.ceil(at) - 1)
      const justBefore = sampleAt(anim, tau - JUST_BEFORE)
      const justAfter = sampleAt(anim, tau)
      const before = justBefore.positions
      const after = justAfter.positions
      const flags = hold[clip.firstFrame + interval]!
      for (let v = 0; v < vertexTotal; v++) {
        if (flags[v] === 0 && Math.hypot(after[v * 2]! - before[v * 2]!, after[v * 2 + 1]! - before[v * 2 + 1]!) > JUMP_PIXELS) { flags[v] = 1; held++ }
      }
      justBefore.polygons.forEach((polygon, s) => {
        const moved = polygon.some((p, k) => Math.hypot(justAfter.polygons[s]![k]!.x - p.x, justAfter.polygons[s]![k]!.y - p.y) > JUMP_PIXELS)
        if (moved) polygonJumps[clip.firstFrame + interval]![s] = 1
      })
    }
  })
  /** 这一组遮罩从第 f 帧到下一帧要不要停住不插值:换了遮罩 / 不裁了、换了拆法、多边形跳了 */
  const clipHolds = (group: number, f: number): boolean => {
    if (hasNext[f] === 0) return false
    const source = groups[group]!.source
    const s = source[f]!
    if (s < 0) return false
    return source[f + 1] !== s || piecesOf[s]![f]!.version !== piecesOf[s]![f + 1]!.version || polygonJumps[f]![s] === 1
  }

  // ── 包围盒和量化。只看「那一帧挂着」的部件:没挂着的不画,它的骨骼被挪到十万八千里外(美术常这么藏东西)也不该把
  //    整个角色的精度拉低 —— 位置是在包围盒里归一成 15 / 16 位的,盒子大一倍精度就粗一倍。没挂着的顶点写的时候夹进盒子里 ──
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const grow = (x: number, y: number) => {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  positions.forEach((frame, f) => {
    const on = shownAt[f]!
    parts.forEach((p, index) => {
      if (on[index] === 0) return
      for (let v = p.firstVertex; v < p.firstVertex + p.vertexCount; v++) grow(frame[v * 2]!, frame[v * 2 + 1]!)
    })
    // 遮罩的多边形也在这个盒子里量化,所以也得装得下:顶点被夹到盒子边上的话边的方向就变了,裁出来的形状不对
    polygons[f]!.forEach((polygon, s) => { if (piecesOf[s]![f] !== null) for (const q of polygon) grow(q.x, q.y) })
  })
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 1; maxY = 1 }
  const sizeX = Math.max(maxX - minX, 1e-3)
  const sizeY = Math.max(maxY - minY, 1e-3)
  const precision = Math.max(sizeX / 32767, sizeY / 65535)
  if (precision > 0.25) {
    issues.add('approximated', 'vat', `角色在全部动画里到过的范围是 ${sizeX.toFixed(0)}×${sizeY.toFixed(0)} 像素,位置按 15 / 16 位存,一格 ${precision.toFixed(2)} 像素 —— 慢动作里可能看得出一格一格地动`)
  }

  // ── 遮罩凸块在数据贴图里占的段:每组的每个凸块一段 = 一个头 + 它在所有帧里最多用到的顶点数 ──
  interface Run { readonly group: number; readonly piece: number; readonly vertices: number; column: number }
  const runs: Run[] = []
  const runsOfGroup: number[][] = groups.map(() => [])
  groups.forEach((g, group) => {
    const most: number[] = [0]
    g.source.forEach((s, f) => {
      if (s < 0) return
      piecesOf[s]![f]!.pieces.forEach((piece, j) => { most[j] = Math.max(most[j] ?? 0, piece.length) })
    })
    most.forEach((vertices, piece) => {
      runsOfGroup[group]!.push(runs.length)
      runs.push({ group, piece, vertices, column: 0 })
    })
  })

  // ── 数据贴图 ──
  const fixedColumns = vertexTotal + parts.length
  /** 一段不能折行(着色器按「头,往右数第几个」取),放不下就从下一行开头放。返回一共用到第几格 */
  const placeRuns = (rowWidth: number): number => {
    let column = fixedColumns
    for (const run of runs) {
      const length = 1 + run.vertices
      if ((column % rowWidth) + length > rowWidth) column += rowWidth - (column % rowWidth)
      run.column = column
      column += length
    }
    return column
  }
  const longestRun = runs.reduce((n, run) => Math.max(n, 1 + run.vertices), 1)
  let width = Math.max(longestRun, Math.min(fixedColumns + runs.reduce((n, run) => n + 1 + run.vertices, 0), 2048))
  let columns = placeRuns(width)
  let rowsPerFrame = Math.ceil(columns / width)
  if (rows.length * rowsPerFrame > SAFE_TEXTURE_SIZE && columns > width) {
    width = Math.max(longestRun, Math.min(columns, SAFE_TEXTURE_SIZE))
    columns = placeRuns(width)
    rowsPerFrame = Math.ceil(columns / width)
  }
  const height = rows.length * rowsPerFrame
  if (width > MAX_TEXTURE_SIZE || height > MAX_TEXTURE_SIZE) {
    throw new Error(`VAT 数据贴图要 ${width}×${height},超过 ${MAX_TEXTURE_SIZE}:${vertexTotal} 个顶点 × ${rows.length} 帧。降低 --fps 或者少烘几条动画`)
  }
  if (width > SAFE_TEXTURE_SIZE || height > SAFE_TEXTURE_SIZE) {
    issues.add('approximated', 'vat', `数据贴图 ${width}×${height} 超过 ${SAFE_TEXTURE_SIZE}:有的手机最大贴图就是 ${SAFE_TEXTURE_SIZE},在那些机器上放不下 —— 降低 --fps 可以按比例减少行数`)
  }
  const data = new Uint8Array(width * height * 4)
  /** 第 frame 帧第 column 格在 PNG 里的字节偏移(贴图的 v 从下往上,PNG 的行从上往下) */
  const offsetOf = (frame: number, column: number) => {
    const y = frame * rowsPerFrame + Math.floor(column / width)
    return ((height - 1 - y) * width + (column % width)) * 4
  }
  const writePosition = (o: number, x: number, y: number, held: boolean) => {
    const xi = Math.min(32767, Math.max(0, Math.round(((x - minX) / sizeX) * 32767)))
    const yi = Math.min(65535, Math.max(0, Math.round(((y - minY) / sizeY) * 65535)))
    data[o] = (xi >> 8) | (held ? 0x80 : 0)
    data[o + 1] = xi & 0xff
    data[o + 2] = yi >> 8
    data[o + 3] = yi & 0xff
  }
  rows.forEach((_, f) => {
    const frame = positions[f]!
    const flags = hold[f]!
    for (let v = 0; v < vertexTotal; v++) writePosition(offsetOf(f, v), frame[v * 2]!, frame[v * 2 + 1]!, flags[v] === 1)
    for (const run of runs) {
      const s = groups[run.group]!.source[f]!
      const head = offsetOf(f, run.column)
      // 头全 0 = 这一块这一帧是空的(什么都不留)。这一帧不裁:第 0 块写「放行」,其余的块空着
      if (s < 0) {
        if (run.piece === 0) { data[head + 1] = 255; data[head + 3] = 255 }
        continue
      }
      const piece = piecesOf[s]![f]!.pieces[run.piece]
      if (piece === undefined) continue
      data[head] = piece.length
      data[head + 2] = clipHolds(run.group, f) ? 255 : 0
      data[head + 3] = 255
      const polygon = polygons[f]![s]!
      piece.forEach((index, k) => writePosition(offsetOf(f, run.column + 1 + k), polygon[index]!.x, polygon[index]!.y, false))
    }
    const tint = tints[f]!
    for (let p = 0; p < parts.length; p++) {
      const o = offsetOf(f, vertexTotal + p)
      // 全 0 = 这一帧没挂这张图。挂着但颜色正好是全 0 的(透明的黑)不能和它混:R 写 1,着色器才会照常往下一帧插值
      if (shownAt[f]![p] === 0) continue
      const bytes = [0, 1, 2, 3].map((k) => Math.round(tint[p * 4 + k]! * 255))
      if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0) bytes[0] = 1
      for (let k = 0; k < 4; k++) data[o + k] = bytes[k]!
    }
  })

  // ── 网格:顶点放 setup 的位置;uv1 指向数据贴图里的格子 ──
  const cellOf = (column: number): [number, number] => [((column % width) + 0.5) / width, Math.floor(column / width)]
  const setup = positions[0]!
  const vertices: VatVertex[] = []
  const triangles: number[] = []
  const submeshes: (VatSubMesh & { readonly blend: VatBlend })[] = []
  const NO_CLIP: readonly [number, number] = [-1, 0]
  parts.forEach((p, index) => {
    const partCell = cellOf(vertexTotal + index)
    const mode = part.slots[p.slot]!.blendMode
    const additive = mode === BLEND_ADDITIVE
    const blend = BLEND_OF_MODE[mode] ?? 'normal'
    // 被遮罩裁的部件:遮罩拆成几个凸块就排几份,每份只留自己那一块里的(凸块之间不重叠,先后无所谓)
    const group = groupOfSlot[p.slot]!
    const clipCells: readonly (readonly [number, number])[] = group < 0 ? [NO_CLIP] : runsOfGroup[group]!.map((r) => cellOf(runs[r]!.column))
    const start = triangles.length
    for (const clip of clipCells) {
      const first = vertices.length
      for (let j = 0; j < p.vertexCount; j++) {
        const v = p.firstVertex + j
        const cell = cellOf(v)
        vertices.push({ x: setup[v * 2]! / ppu, y: setup[v * 2 + 1]! / ppu, u: p.uvs[j]!.u, v: p.uvs[j]!.v, cell: [cell[0], cell[1], partCell[0], partCell[1]], page: p.rect.page, additive, clip })
      }
      for (const t of p.triangles) triangles.push(first + t)
    }
    const count = triangles.length - start
    if (count === 0) return
    // 混合方式每换一次,另起一段子网格(一段一个材质、一次绘制)
    const last = submeshes[submeshes.length - 1]
    if (last !== undefined && last.blend === blend) submeshes[submeshes.length - 1] = { ...last, count: last.count + count }
    else submeshes.push({ start, count, blend })
  })
  if (submeshes.length === 0) throw new Error(`"${name}" 在皮肤 "${skinName}" 下没有任何画得出来的三角形`)

  // ── 文件 ──
  const guid = (what: string) => unityGuid(`${name}/vat/${what}`)
  const pageCount = Math.min(baked.pages.length, 4)
  const atlasFile = (i: number) => (pageCount === 1 ? `${base}_atlas.png` : `${base}_atlas_${i}.png`)
  const atlasGuids = Array.from({ length: pageCount }, (_, i) => guid(`atlas/${i}`))
  const firstClip = clips[0] ?? { name: 'setup', firstFrame: 0, intervals: 0, duration: 0, step: false }
  const files: UnityVatFile[] = []
  const push = (path: string, content: string | Uint8Array, meta: string) => files.push({ path, content }, { path: `${path}.meta`, content: meta })

  push(`${base}.asset`, writeVatMesh({ name: base, vertices, triangles, submeshes, bounds: { minX: minX / ppu, minY: minY / ppu, maxX: maxX / ppu, maxY: maxY / ppu } }), writeNativeMeta(guid('mesh'), MESH_FILE_ID))
  push(`${base}_data.png`, encodePng({ width, height, data }), writePlainTextureMeta(guid('data'), 'data'))
  for (let i = 0; i < pageCount; i++) {
    const meta = writePlainTextureMeta(atlasGuids[i]!, 'atlas')
    if (options.skipImages === true) files.push({ path: `${atlasFile(i)}.meta`, content: meta })
    else push(atlasFile(i), encodePng(baked.pages[i]!), meta)
  }
  // 材质:用到的每种混合一个(同一种混合隔开的几段共用一个)。normal 那个沿用原来的文件名和 GUID
  const materialGuid = (blend: VatBlend) => guid(blend === 'normal' ? 'material' : `material/${blend}`)
  for (const blend of new Set(submeshes.map((s) => s.blend))) {
    const materialName = `${base}${MATERIAL_SUFFIX[blend]}`
    push(
      `${materialName}.mat`,
      writeVatMaterial({
        name: materialName, renderPipeline: options.renderPipeline, atlasGuids, dataGuid: guid('data'),
        bounds: [minX / ppu, minY / ppu, sizeX / ppu, sizeY / ppu], rowsPerFrame, textureWidth: width, textureHeight: height, defaultClip: firstClip,
        blend, clip: runs.length > 0,
      }),
      writeNativeMeta(materialGuid(blend), MATERIAL_FILE_ID),
    )
  }
  push(
    `${base}.prefab`,
    writeVatPrefab({ name: base, seed: `${name}/vat`, meshGuid: guid('mesh'), materialGuids: submeshes.map((s) => materialGuid(s.blend)), clips, initialClip: clips[0]?.name ?? '' }),
    writePrefabMeta(guid('prefab')),
  )

  const megabytes = (width * height * 4) / (1024 * 1024)
  issues.add('info', 'vat',
    `${vertexTotal} 个顶点、${parts.length} 个部件(${layers.length - part.slots.length > 0 ? `绘制顺序会变,多排了 ${layers.length - part.slots.length} 层;` : ''}` +
    `图集 ${pageCount} 页)、${clips.length} 条动画共 ${rows.length} 帧(${fps} fps)→ 数据贴图 ${width}×${height}(不压缩,显存 ${megabytes.toFixed(1)} MB)` +
    `,位置精度 ${precision.toFixed(3)} 像素` + (held > 0 ? `;${held} 处阶梯跳变标了不插值` : ''))
  if (submeshes.length > 1) {
    issues.add('info', 'vat.blend', `multiply / screen 的混合因子和别的部件不一样,各自一段:这个角色分成 ${submeshes.length} 段、${submeshes.length} 次绘制(没有 multiply / screen 的是 1 次)`)
  }
  if (runs.length > 0) {
    const copies = vertices.length - vertexTotal
    issues.add('info', 'vat.clipping',
      `${clipSources.length} 个 clipping 遮罩在着色器里裁:多边形拆成凸块(每块最多 ${CLIP_PIECE_MAX_VERTICES} 个顶点)烘进数据贴图,共 ${runs.length} 块` +
      (copies > 0 ? `;被遮的部件每块排一份几何,网格多了 ${copies} 个顶点` : ''))
  }

  return {
    files, issues: issues.all, runtimeFiles: [VAT_SHADER_FILES[options.renderPipeline], VAT_SCRIPT_FILE], part, skin: skinName, clips,
    stats: {
      vertices: vertexTotal, triangles: triangles.length / 3, parts: parts.length, frames: rows.length, textureWidth: width, textureHeight: height,
      draws: submeshes.length, clipPieces: runs.length,
    },
  }
}
