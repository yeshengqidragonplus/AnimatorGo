import { existsSync, readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { readSkeletonPart, type SkeletonPart } from '../../spine-format/binary/readSkeleton.ts'
import type { Attachment } from '../../spine-format/binary/readSkins.ts'
import type { AnimationData } from '../../spine-format/binary/readAnimations.ts'
import { fromJson } from '../../spine-format/json/fromJson.ts'
import { lastPerProperty } from '../../spine-format/duplicateTimelines.ts'
import { parseAtlas, type Atlas } from '../../core/atlas.ts'
import { decodePng, type Image } from '../../unity/png.ts'
import { constrainedPoseAt, constrainedSetup } from '../../spine-eval/constraints.ts'
import { attachmentVertices } from '../../spine-eval/vertices.ts'
import { drawOrderAt, slotAttachmentsAt } from '../../spine-eval/slots.ts'
import { slotColorAt, unpackRgba } from '../../spine-eval/color.ts'
import { IssueCollector } from '../types.ts'
import { importUnity } from '../unity-import/readUnity.ts'
import { exportToUnity } from './export.ts'
import { resolveLinkedMeshes } from './linkedMesh.ts'
import { exportToUnityVat, layersOf, VAT_SAMPLE_NUDGE } from './vat.ts'
import { clippedBy, convexPieces, insideConvex } from './vatClip.ts'
import { loadVatScene, type VatDrawn } from './vatEval.ts'

/**
 * VAT 的端到端校验:把写出的网格 / 数据贴图 / 材质 / prefab 读回来,**按着色器的规则**(vatEval.ts)算每一刻画出来的部件、
 * 先后、顶点、颜色、混合、被遮罩裁剩的范围,和 Spine 的求值(带约束、非默认继承、deform —— 都是对照过运行时的那套求值器)比。
 * 着色器本身和 vatEval 一不一致,由 Unity 里的实际渲染兜底(docs/VAT.md)。
 */

const PPU = 100
const MC2 = 'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Spine/NewSpine'
/** flipbook:逐帧换图的动画,任何相邻两帧画的都不是同一批部件,「两帧之间」没有可比的 */
const SAMPLES: { label: string; skel: string; atlas: string; viaUnity?: true; flipbook?: true }[] = [
  { label: 'MX2_cat 4.1(IK + transform 约束、网格、deform)', skel: 'res/spine/4.1/MX2_cat.skel.bytes', atlas: 'res/spine/4.1/MX2_cat.atlas.txt' },
  { label: 'MX2_cat 3.8', skel: 'res/spine/3.8/MX2_cat.skel.bytes', atlas: 'res/spine/3.8/MX2_cat.atlas.txt' },
  { label: 'wave(path 约束、每顶点最多 8 根骨骼、颜色动画)', skel: `${MC2}/wave/wave.skel.bytes`, atlas: `${MC2}/wave/wave.atlas.txt` },
  { label: 'BBQ_grill(100 个 region、逐帧换图的烟)', skel: `${MC2}/BBQ/BBQ_grill.skel.bytes`, atlas: `${MC2}/BBQ/BBQ_grill.atlas.txt`, flipbook: true },
  { label: 'blackrichwoman(6 套皮肤)', skel: `${MC2}/Customer11/blackrichwoman.skel.bytes`, atlas: `${MC2}/Customer11/blackrichwoman.atlas.txt` },
  { label: 'Female staff(linkedmesh)', skel: `${MC2}/Customer12/Female staff.skel.bytes`, atlas: `${MC2}/Customer12/Female staff.atlas.txt` },
  { label: 'Easter_card(绘制顺序会变;遮罩会开关、带 deform;multiply 的影子)', skel: `${MC2}/CardCollectMain/Easter_card.skel.bytes`, atlas: `${MC2}/CardCollectMain/Easter_card.atlas.txt` },
  { label: 'CardBundle_interface(13 个顶点的凹遮罩)', skel: `${MC2}/CarBundle_interface/CardBundle_interface.skel.bytes`, atlas: `${MC2}/CarBundle_interface/CardBundle_interface.atlas.txt` },
  { label: 'race_haibao(遮罩带 deform;逐帧换图)', skel: `${MC2}/SpeedRaceStart/race_haibao.skel.bytes`, atlas: `${MC2}/SpeedRaceStart/race_haibao.atlas.txt`, flipbook: true },
  { label: 'Order_Collect(遮罩 + 绘制顺序动画)', skel: `${MC2}/Order_Collect/Order_Collect.skel.bytes`, atlas: `${MC2}/Order_Collect/Order_Collect.atlas.txt` },
  { label: '1+4Title(带颜色的 multiply)', skel: `${MC2}/1+4/1+4Title.skel.bytes`, atlas: `${MC2}/1+4/1+4Title.atlas.txt` },
  { label: 'Unity 的正常动画 → VAT:MX2_cat 4.1(先导到 Unity、读回来、再烘)', skel: 'res/spine/4.1/MX2_cat.skel.bytes', atlas: 'res/spine/4.1/MX2_cat.atlas.txt', viaUnity: true },
]

function durationOf(anim: AnimationData): number {
  let end = 0
  for (const t of anim.timelines) {
    const frames = t.kind === 'deform' || t.kind === 'sequence' ? (t.frames[0] as { frames: Record<string, unknown>[] }).frames : t.frames
    for (const f of frames) end = Math.max(end, Number(f['time'] ?? 0))
  }
  return end
}

/**
 * 参照用的骨架:linkedmesh 展开过的,连同「谁继承谁的 deform」。⚠️ 要从原骨架自己展开一遍 —— 导出结果里的 part 已经展开过了,
 * 再展开一次拿不到继承关系,继承 deform 的网格就少了形变(Female staff 差 2.4 像素)
 */
interface Reference { readonly part: SkeletonPart; readonly skin: string; readonly timelineParents: ReadonlyMap<Attachment, { skin: string; key: string }> }

type Point = { x: number; y: number }
const BLENDS = ['normal', 'additive', 'multiply', 'screen'] as const
interface SpineDrawn {
  readonly points: Point[]
  readonly color: number[]
  readonly blend: (typeof BLENDS)[number]
  /** 裁它的遮罩多边形(像素);不裁是 null */
  readonly clip: Point[] | null
}

/**
 * Spine 这边:这一刻按绘制顺序画出来的部件(像素,Y 朝上)、颜色、混合,和裁它的遮罩。
 * 遮罩照 Spine 画 slot 的循环:画到挂着 clipping attachment 的 slot 开始裁,画完它的 endSlot 结束;已经在裁的时候后来的不生效
 */
function spineDrawn(reference: Reference, atlas: Atlas, anim: AnimationData | null, time: number): SpineDrawn[] {
  const { part, skin, timelineParents } = reference
  const kept = anim === null ? null : { ...anim, timelines: lastPerProperty(anim.timelines).kept }
  const pose = kept === null ? constrainedSetup(part, skin) : constrainedPoseAt(part, kept, time, skin)
  const shown = slotAttachmentsAt(part, kept, time)
  const defaultSkin = part.skins.find((s) => s.name === 'default') ?? part.skins[0]!
  const lookup = (slotIndex: number): { a: Attachment; skin: string } | null => {
    const key = shown[slotIndex]
    if (key === null || key === undefined) return null
    for (const s of [part.skins.find((x) => x.name === skin), defaultSkin]) {
      const hit = s?.slots.find((e) => e.slot === slotIndex)?.attachments.find((a) => a.key === key)
      if (hit !== undefined) return { a: hit, skin: s!.name }
    }
    return null
  }
  const out: SpineDrawn[] = []
  let clipping: { points: Point[]; end: number } | null = null
  for (const slotIndex of drawOrderAt(part, kept, time)) {
    const found = lookup(slotIndex)
    if (found !== null && found.a.type === 'clipping' && clipping === null) {
      clipping = { points: attachmentVertices(part, atlas, found.a, found.skin, slotIndex, pose, kept, time), end: found.a.data['endSlot'] as number }
      continue
    }
    const drawable = found !== null && (found.a.type === 'region' || found.a.type === 'mesh') && found.a.sequence === null
      && atlas.regions.get((found.a.data['path'] as string | null | undefined) ?? found.a.name) !== undefined
    if (drawable) {
      const slot = part.slots[slotIndex]!
      const timelines = kept === null ? [] : kept.timelines.filter((t) => t.owner === slotIndex && (t.kind === 'color' || t.kind === 'twoColor' || t.kind.startsWith('slotColor')))
      const c = slotColorAt(timelines, unpackRgba(slot.color), time, part.header.major === '3.8')
      const own = unpackRgba((found.a.data['color'] as number | undefined) ?? -1)
      const color = c.map((v, k) => Math.min(1, Math.max(0, v * own[k]!)))
      if (Math.round(color[3]! * 255) !== 0) {
        const parent = timelineParents.get(found.a)
        const forDeform: Attachment = parent === undefined ? found.a : { ...found.a, key: parent.key, name: parent.key }
        out.push({
          points: attachmentVertices(part, atlas, forDeform, parent?.skin ?? found.skin, slotIndex, pose, kept, time), color,
          blend: BLENDS[slot.blendMode] ?? 'normal', clip: clipping?.points ?? null,
        })
      }
    }
    if (clipping !== null && clipping.end === slotIndex) clipping = null
  }
  return out
}

/** 点在不在多边形里(奇偶规则,凹的也行) */
function insidePolygon(polygon: readonly Point[], x: number, y: number): boolean {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!, b = polygon[j]!
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

function distanceToBoundary(polygon: readonly Point[], x: number, y: number): number {
  let best = Infinity
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]!, b = polygon[(i + 1) % polygon.length]!
    const ex = b.x - a.x, ey = b.y - a.y
    const t = Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / Math.max(ex * ex + ey * ey, 1e-12)))
    best = Math.min(best, Math.hypot(x - a.x - ex * t, y - a.y - ey * t))
  }
  return best
}

/**
 * VAT 的凸块(scale 倍后是像素)合起来是不是就是 Spine 的遮罩多边形:在多边形周围撒点,每个点「在多边形里」当且仅当
 * 「正好落在一个凸块里」(落在两个里 = 凸块重叠,那一片会画两遍)。离多边形的边不到 0.5 像素的点不算(位置量化)。返回对不上的点数
 */
function clipMismatches(pieces: readonly (readonly Point[])[], polygon: readonly Point[], scale: number): number {
  const xs = polygon.map((p) => p.x), ys = polygon.map((p) => p.y)
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys)
  const padX = (maxX - minX) * 0.15 + 2, padY = (maxY - minY) * 0.15 + 2
  const scaled = pieces.map((piece) => piece.map((p) => ({ x: p.x * scale, y: p.y * scale })))
  let wrong = 0
  const N = 23
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      // 错开一点,不踩在整数格 / 对角线上
      const x = minX - padX + ((maxX - minX + padX * 2) * (i + 0.37)) / N
      const y = minY - padY + ((maxY - minY + padY * 2) * (j + 0.61)) / N
      if (distanceToBoundary(polygon, x, y) < 0.5) continue
      const hits = scaled.filter((piece) => insideConvex(piece, x, y)).length
      if (hits !== (insidePolygon(polygon, x, y) ? 1 : 0)) wrong++
    }
  }
  return wrong
}

function load(sample: (typeof SAMPLES)[number]) {
  let part: SkeletonPart = readSkeletonPart(new Uint8Array(readFileSync(sample.skel)))
  let atlas = parseAtlas(readFileSync(sample.atlas, 'utf8'))
  const dir = sample.atlas.slice(0, sample.atlas.lastIndexOf('/'))
  let sources: ReadonlyMap<string, Image> = new Map<string, Image>(atlas.pages.map((p) => [p.name, decodePng(new Uint8Array(readFileSync(`${dir}/${p.name}`)))]))
  let skin: string | null = null
  if (sample.viaUnity === true) {
    const unity = exportToUnity(part, atlas, sources, { name: 'x', pixelsPerUnit: PPU, renderPipeline: 'urp' })
    const imported = importUnity(new Map(unity.files.map((f) => [f.path, f.content])), { pixelsPerUnit: PPU })
    part = fromJson(imported.json)
    atlas = imported.atlas
    sources = imported.sources
    skin = imported.initialSkin
  }
  const result = exportToUnityVat(part, atlas, sources, { name: 'sample', pixelsPerUnit: PPU, renderPipeline: 'urp', skipImages: true, ...(skin === null ? {} : { skin }) })
  const scene = loadVatScene(new Map(result.files.map((f) => [f.path, f.content])))
  const resolved = resolveLinkedMeshes(part, new IssueCollector())
  const reference: Reference = { part: resolved.part, skin: result.skin, timelineParents: resolved.timelineParents }
  return { result, scene, atlas, reference }
}

/** VAT 画出来的(Unity 单位)和 Spine 的(像素)逐个部件、逐个顶点比;返回最大偏差(像素) */
function compare(got: VatDrawn[], want: ReturnType<typeof spineDrawn>, label: string): number {
  expect(got.length, `${label}:画出来的部件数`).toBe(want.length)
  let worst = 0
  got.forEach((g, i) => {
    const w = want[i]!
    expect(g.points.length, `${label}:第 ${i} 个部件的顶点数`).toBe(w.points.length)
    g.points.forEach((p, j) => { worst = Math.max(worst, Math.hypot(p.x * PPU - w.points[j]!.x, p.y * PPU - w.points[j]!.y)) })
    g.color.forEach((v, k) => expect(Math.abs(v - w.color[k]!), `${label}:第 ${i} 个部件的颜色通道 ${k}`).toBeLessThan(0.6 / 255))
    expect(g.blend, `${label}:第 ${i} 个部件的混合`).toBe(w.blend)
    if (w.clip === null) expect(g.clip, `${label}:第 ${i} 个部件不该被裁`).toBeNull()
    else {
      expect(g.clip, `${label}:第 ${i} 个部件该被裁`).not.toBeNull()
      expect(clipMismatches(g.clip!, w.clip, PPU), `${label}:第 ${i} 个部件裁剩的范围`).toBe(0)
    }
  })
  return worst
}

for (const sample of SAMPLES) {
  describe.skipIf(!existsSync(sample.skel) || !existsSync(sample.atlas))(`Spine → Unity VAT(${sample.label})`, () => {
    let loaded: ReturnType<typeof load>
    beforeAll(() => { loaded = load(sample) })

    it('产物:网格、数据贴图、图集、材质、prefab 各一份带 .meta;要拷的运行时文件是着色器和脚本', () => {
      const { result, scene } = loaded
      const paths = result.files.map((f) => f.path)
      for (const p of ['sample_vat.asset', 'sample_vat_data.png', 'sample_vat.mat', 'sample_vat.prefab']) expect(paths, p).toEqual(expect.arrayContaining([p, `${p}.meta`]))
      expect(result.runtimeFiles).toEqual(['AnimatorGoVat.shader', 'AnimatorGoVat.cs'])
      expect(scene.clips.map((c) => c.name)).toEqual(result.part.animations.map((a) => a.name))
      // 被遮罩裁的部件每个凸块排一份几何,网格的顶点只会比数据贴图里的多
      if (result.stats.clipPieces === 0) expect(scene.vertexCount).toBe(result.stats.vertices)
      else expect(scene.vertexCount).toBeGreaterThanOrEqual(result.stats.vertices)
      expect(scene.draws).toBe(result.stats.draws)
      // 能转的都转了:遮罩和 multiply / screen 不再报 loss
      expect(result.issues.filter((i) => i.level === 'loss' && (i.path === 'clipping' || i.path.startsWith('slot.')))).toEqual([])
      expect(scene.texture).toEqual({ width: result.stats.textureWidth, height: result.stats.textureHeight })
      expect(result.stats.textureWidth).toBeLessThanOrEqual(16384)
      expect(result.stats.textureHeight).toBeLessThanOrEqual(16384)
    })

    it('⭐ setup 和每条动画的每一帧:画出来的部件、先后、顶点、颜色、混合、遮罩裁剩的范围与 Spine 一致(0.25 像素、1/255)', () => {
      const { scene, atlas, reference } = loaded
      expect(compare(scene.drawnAt(null, 0), spineDrawn(reference, atlas, null, 0), 'setup')).toBeLessThan(0.25)
      let worst = 0
      for (const anim of reference.part.animations) {
        const clip = scene.clips.find((c) => c.name === anim.name)!
        expect(clip.duration).toBeCloseTo(durationOf(anim), 6)
        // 帧多的每条动画均匀抽 40 帧(首尾必查)
        const stride = Math.max(1, Math.floor(clip.intervals / 40))
        for (let i = 0; i <= clip.intervals; i += i + stride > clip.intervals && i < clip.intervals ? clip.intervals - i : stride) {
          // Spine 那边按烘焙时用的时刻取(动画真正的时长)。⚠️ 不能拿 prefab 里的时长算:那是写成 7 位小数的,比真正的结尾早
          // 几亿分之一秒 —— 结尾正好有个阶梯键的话(race_haibao),Spine 在那一刻还没跳,烘出来的最后一帧已经跳了
          // 每一帧的取样时刻比整点晚 VAT_SAMPLE_NUDGE(落在整帧上的键算进这一帧,见 vat.ts)
          const t = (clip.intervals === 0 ? 0 : (durationOf(anim) * i) / clip.intervals) + VAT_SAMPLE_NUDGE
          // 取样点往帧里挪一点点:正好踩在帧上的时刻,秒 ÷ 时长 × 帧数 的舍入可能落到前一帧去(着色器里也一样,差的是一百万分之一帧)
          const inside = i < clip.intervals ? (clip.duration * (i + 1e-6)) / clip.intervals : clip.duration
          worst = Math.max(worst, compare(scene.drawnAt(anim.name, inside), spineDrawn(reference, atlas, anim, t), `${anim.name}@${t.toFixed(3)}`))
        }
      }
      expect(worst).toBeLessThan(0.25)
    })

    it('⭐ 两帧之间:每个顶点要么是前后两帧的线性插值,要么停在前一帧(标了不插值的跳变)', () => {
      const { result, scene, atlas, reference } = loaded
      let checked = 0
      for (const anim of reference.part.animations) {
        const clip = scene.clips.find((c) => c.name === anim.name)!
        if (clip.intervals === 0) continue
        // 每条动画均匀抽 12 个间隔(首尾必查)
        const picked = [...new Set([...Array.from({ length: 12 }, (_, k) => Math.floor((clip.intervals * k) / 12)), clip.intervals - 1])]
        for (const i of picked) {
          const t0 = (durationOf(anim) * i) / clip.intervals + VAT_SAMPLE_NUDGE
          const t1 = (durationOf(anim) * (i + 1)) / clip.intervals + VAT_SAMPLE_NUDGE
          const a = spineDrawn(reference, atlas, anim, t0)
          const b = spineDrawn(reference, atlas, anim, t1)
          const at = (frame: number) => scene.drawnAt(anim.name, Math.min(clip.duration, (clip.duration * frame) / clip.intervals))
          const mid = at(i + 0.5)
          // 这段里有部件出现 / 消失 / 淡入淡出到看不见的,不在这儿比(换图的时机另有用例)。⚠️ 光看个数不够:一个出现、一个消失,
          // 个数没变但下标对不上了(race_haibao)—— 要这一帧、半帧、下一帧画的是同一批部件
          const ids = (drawn: VatDrawn[]) => drawn.map((d) => d.part).join(' ')
          if (a.length !== b.length || mid.length !== a.length || ids(mid) !== ids(at(i + 1e-6)) || ids(mid) !== ids(at(i + 1 + 1e-6))) continue
          mid.forEach((g, k) => g.points.forEach((p, j) => {
            const from = a[k]!.points[j]!
            const to = b[k]!.points[j]
            if (to === undefined) return
            const lerp = Math.hypot(p.x * PPU - (from.x + to.x) / 2, p.y * PPU - (from.y + to.y) / 2)
            const held = Math.hypot(p.x * PPU - from.x, p.y * PPU - from.y)
            expect(Math.min(lerp, held), `${anim.name} 第 ${i}.5 帧 第 ${k} 个部件第 ${j} 个顶点`).toBeLessThan(0.25)
            checked++
          }))
        }
      }
      if (sample.flipbook !== true && result.part.animations.some((a) => durationOf(a) > 0)) expect(checked).toBeGreaterThan(0)
    })

    it('循环:播过结尾接回开头;不循环:停在最后一帧', () => {
      const { result, scene } = loaded
      const anim = result.part.animations.find((a) => durationOf(a) > 0)
      if (anim === undefined) return
      const d = durationOf(anim)
      const near = (p: VatDrawn[], q: VatDrawn[]) => {
        expect(p.length).toBe(q.length)
        p.forEach((g, i) => g.points.forEach((point, j) => expect(Math.hypot(point.x - q[i]!.points[j]!.x, point.y - q[i]!.points[j]!.y) * PPU).toBeLessThan(0.01)))
      }
      // 取不在整帧上的时刻:正好踩在帧上的话,2.3 圈和 0.3 圈差一个舍入就落在相邻的两帧里(逐帧换图的动画画的部件都不一样)
      near(scene.drawnAt(anim.name, d * 2.3137, true), scene.drawnAt(anim.name, d * 0.3137, true))
      near(scene.drawnAt(anim.name, d * 3, false), scene.drawnAt(anim.name, d, false))
    })
  })
}

describe('VAT:合成骨架(换图、阶梯跳变、绘制顺序、颜色、additive)', () => {
  const image = { width: 8, height: 8 }
  const build = (animations: Record<string, unknown>, slots?: unknown[]) => {
    const part = fromJson({
      skeleton: { hash: 'synth', spine: '4.1.24', images: './', audio: '' },
      bones: [{ name: 'root' }, { name: 'arm', parent: 'root', x: 10, y: 3, length: 20 }],
      slots: slots ?? [{ name: 'a', bone: 'arm', attachment: 'img' }, { name: 'b', bone: 'root', attachment: 'img' }, { name: 'glow', bone: 'root', attachment: 'img', blend: 'additive' }],
      skins: [{ name: 'default', attachments: { a: { img: image, img2: image }, b: { img: image }, glow: { img: image } } }],
      animations,
    })
    const atlas = parseAtlas('\npage.png\nsize: 16, 8\nfilter: Linear, Linear\nimg\n  bounds: 0, 0, 8, 8\nimg2\n  bounds: 8, 0, 8, 8\n')
    const sources = new Map<string, Image>([['page.png', { width: 16, height: 8, data: new Uint8Array(16 * 8 * 4).fill(255) }]])
    const result = exportToUnityVat(part, atlas, sources, { name: 'synth', pixelsPerUnit: 1, renderPipeline: 'urp', skipImages: true })
    return { result, scene: loadVatScene(new Map(result.files.map((f) => [f.path, f.content]))) }
  }
  const centre = (d: VatDrawn) => ({ x: d.points.reduce((n, p) => n + p.x, 0) / d.points.length, y: d.points.reduce((n, p) => n + p.y, 0) / d.points.length })

  it('⭐ 阶梯跳变:骨骼一下子挪过去,两帧之间不滑;平滑的照常插值', () => {
    const { scene, result } = build({
      jump: { bones: { arm: { translate: [{ time: 0, x: 0, y: 0, curve: 'stepped' }, { time: 0.5, x: 100, y: 0 }] } } },
      glide: { bones: { arm: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 300, y: 0 }] } } },
    })
    const a = (clip: string, t: number) => centre(scene.drawnAt(clip, t)[0]!).x
    // 0.5 秒处跳 100:前一刻还在原地(10),不是滑到一半
    expect(a('jump', 0.4999)).toBeCloseTo(10, 1)
    expect(a('jump', 0.49)).toBeCloseTo(10, 1)
    expect(a('jump', 0.5)).toBeCloseTo(110, 1)
    // 匀速的:两帧之间是线性的
    expect(a('glide', 0.25)).toBeCloseTo(10 + 75, 1)
    expect(a('glide', 1 / 60)).toBeCloseTo(10 + 5, 1)
    expect(result.issues.find((i) => i.path === 'vat')!.message).toContain('阶梯跳变')
  })

  it('⭐ 换图:换上去的那张到点才出现,换下来的到点就没了;两张图各有自己的 uv', () => {
    const { scene } = build({ swap: { slots: { a: { attachment: [{ time: 0.5, name: 'img2' }, { time: 0.8, name: null }] } } } })
    const first = (t: number) => scene.drawnAt('swap', t)[0]!
    const before = first(0.4)
    const after = first(0.6)
    expect(before.part).not.toBe(after.part)
    // 图集是重新排过的:两张图各占一块,不重叠
    const box = (d: VatDrawn) => ({ u0: Math.min(...d.uvs.map((p) => p.u)), u1: Math.max(...d.uvs.map((p) => p.u)), v0: Math.min(...d.uvs.map((p) => p.v)), v1: Math.max(...d.uvs.map((p) => p.v)) })
    const p = box(before), q = box(after)
    expect(p.u1 <= q.u0 + 1e-6 || q.u1 <= p.u0 + 1e-6 || p.v1 <= q.v0 + 1e-6 || q.v1 <= p.v0 + 1e-6).toBe(true)
    expect(p.u1 - p.u0).toBeGreaterThan(0)
    // 0.8 之后 slot 空了:只剩 b 和 glow
    expect(scene.drawnAt('swap', 0.7).length).toBe(3)
    expect(scene.drawnAt('swap', 0.9).length).toBe(2)
  })

  it('⭐ 绘制顺序:挪过位的 slot 在网格里多排一份,每一刻只亮一份,先后跟着变', () => {
    const { scene, result } = build({ order: { drawOrder: [{ time: 0.5, offsets: [{ slot: 'a', offset: 1 }] }] } })
    // a 在 arm 上(x = 10),b 在 root 上(x = 0)
    const xs = (t: number) => scene.drawnAt('order', t).map((d) => Math.round(centre(d).x) + 0)
    expect(xs(0.2)).toEqual([10, 0, 0])
    expect(xs(0.7)).toEqual([0, 10, 0])
    expect(result.issues.find((i) => i.path === 'vat')!.message).toContain('多排了 1 层')
    // 三个 slot 四层:多出来的那一份是 a 的
    expect(result.stats.parts).toBe(4)
  })

  it('颜色:渐隐是插值的,完全透明的不画;additive 的部件带着标记', () => {
    const { scene } = build({ fade: { slots: { b: { rgba: [{ time: 0, color: 'ffffffff' }, { time: 1, color: 'ffffff00' }] } } } })
    const at = (t: number) => scene.drawnAt('fade', t)
    expect(at(0).length).toBe(3)
    expect(at(0.5)[1]!.color[3]).toBeCloseTo(0.5, 1)
    expect(at(1).length).toBe(2)
    expect(at(0).map((d) => d.blend)).toEqual(['normal', 'normal', 'additive'])
  })

  it('动画名是纯数字 / 带特殊字符也读得回来(prefab 里要加引号)', () => {
    const { scene } = build({ '12': { bones: { arm: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 5, y: 0 }] } } }, 'a: b': { bones: { arm: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 5, y: 0 }] } } } })
    expect(scene.clips.map((c) => c.name)).toEqual(['12', 'a: b'])
  })

  it('⭐ multiply / screen:混合每换一次另起一段子网格,一段一个材质;normal 和 additive 同一段', () => {
    const slots = (blends: (string | undefined)[]) => blends.map((blend, i) => ({ name: ['a', 'b', 'glow'][i]!, bone: i === 0 ? 'arm' : 'root', attachment: 'img', ...(blend === undefined ? {} : { blend }) }))
    // 只有 normal / additive:一段
    const plain = build({}, slots([undefined, undefined, 'additive']))
    expect(plain.scene.draws).toBe(1)
    expect(plain.result.files.map((f) => f.path).filter((p) => p.endsWith('.mat'))).toEqual(['synth_vat.mat'])
    // multiply 夹在中间:normal / multiply / normal 三段,两头共用一个材质
    const mixed = build({}, slots([undefined, 'multiply', 'additive']))
    expect(mixed.scene.draws).toBe(3)
    expect(mixed.scene.drawnAt(null, 0).map((d) => [d.blend, d.submesh])).toEqual([['normal', 0], ['multiply', 1], ['additive', 2]])
    expect(mixed.result.files.map((f) => f.path).filter((p) => p.endsWith('.mat')).sort()).toEqual(['synth_vat.mat', 'synth_vat_multiply.mat'])
    expect(mixed.result.issues.find((i) => i.path === 'vat.blend')!.message).toContain('3 次绘制')
    // 相邻的同一种混合合成一段
    const run = build({}, slots(['screen', 'screen', undefined]))
    expect(run.scene.draws).toBe(2)
    expect(run.scene.drawnAt(null, 0).map((d) => d.blend)).toEqual(['screen', 'screen', 'normal'])
    for (const { result } of [plain, mixed, run]) expect(result.issues.filter((i) => i.level === 'loss')).toEqual([])
    // 材质上的混合因子是 Spine 的那一组(预乘):multiply = DstColor OneMinusSrcAlpha,screen = One OneMinusSrcColor
    const text = (r: typeof mixed, suffix: string) => r.result.files.find((f) => f.path.endsWith(suffix))!.content as string
    expect(text(mixed, '_vat_multiply.mat')).toContain('_SrcBlend: 2')
    expect(text(mixed, '_vat_multiply.mat')).toContain('_DstBlend: 10')
    expect(text(run, '_vat_screen.mat')).toContain('_SrcBlend: 1')
    expect(text(run, '_vat_screen.mat')).toContain('_DstBlend: 6')
    expect(text(mixed, '_vat.mat')).toContain('_DstBlend: 10')
  })
})

describe('VAT:clipping 遮罩(合成骨架)', () => {
  const image = { width: 8, height: 8 }
  const square = [-20, -20, 20, -20, 20, 20, -20, 20]
  /** slot:bg(不在范围里)、mask(遮罩,到 a 为止)、a、b(a 之后,不在范围里) */
  const build = (options: { vertices?: number[]; animations?: Record<string, unknown>; end?: string; maskBone?: Record<string, unknown> }) => {
    const vertices = options.vertices ?? square
    const part = fromJson({
      skeleton: { hash: 'synth', spine: '4.1.24', images: './', audio: '' },
      bones: [{ name: 'root' }, { name: 'arm', parent: 'root', x: 10, y: 3, length: 20 }, { name: 'maskBone', parent: 'root', ...(options.maskBone ?? {}) }],
      slots: [{ name: 'bg', bone: 'root', attachment: 'img' }, { name: 'mask', bone: 'maskBone', attachment: 'clip' }, { name: 'a', bone: 'arm', attachment: 'img' }, { name: 'b', bone: 'root', attachment: 'img' }],
      skins: [{ name: 'default', attachments: { bg: { img: image }, mask: { clip: { type: 'clipping', end: 0, vertexCount: vertices.length / 2, vertices } }, a: { img: image }, b: { img: image } } }],
      animations: options.animations ?? {},
    })
    // endSlot 直接按下标填:这个用例不该依赖 JSON 里 end 是名字还是下标
    const clip = part.skins[0]!.slots.find((e) => e.slot === 1)!.attachments[0]!
    ;(clip.data as Record<string, unknown>)['endSlot'] = part.slots.findIndex((x) => x.name === (options.end ?? 'a'))
    const atlas = parseAtlas('\npage.png\nsize: 16, 8\nfilter: Linear, Linear\nimg\n  bounds: 0, 0, 8, 8\n')
    const sources = new Map<string, Image>([['page.png', { width: 16, height: 8, data: new Uint8Array(16 * 8 * 4).fill(255) }]])
    const result = exportToUnityVat(part, atlas, sources, { name: 'synth', pixelsPerUnit: 1, renderPipeline: 'urp', skipImages: true })
    return { result, scene: loadVatScene(new Map(result.files.map((f) => [f.path, f.content]))) }
  }
  const polygonOf = (flat: readonly number[], dx = 0, dy = 0): Point[] => Array.from({ length: flat.length / 2 }, (_, i) => ({ x: flat[i * 2]! + dx, y: flat[i * 2 + 1]! + dy }))

  it('⭐ 范围:遮罩之后到 endSlot 为止的部件被裁,之前和之后的不裁;材质开了裁剪那一支', () => {
    const { scene, result } = build({})
    const drawn = scene.drawnAt(null, 0)
    expect(drawn.map((d) => d.clip === null)).toEqual([true, false, true])
    expect(drawn[1]!.clip!.length).toBe(1)
    expect(clipMismatches(drawn[1]!.clip!, polygonOf(square), 1)).toBe(0)
    expect(result.files.find((f) => f.path === 'synth_vat.mat')!.content).toContain('m_ShaderKeywords: _VAT_CLIP')
    expect(result.issues.filter((i) => i.level === 'loss')).toEqual([])
    expect(result.issues.find((i) => i.path === 'vat.clipping')!.message).toContain('共 1 块')
    // 凸的、不超过 16 个顶点:一块,被遮的部件不用多排几何
    expect(scene.vertexCount).toBe(result.stats.vertices)
  })

  it('没有遮罩的骨架:材质不开裁剪那一支,顶点上的遮罩格子是 -1', () => {
    const part = fromJson({
      skeleton: { hash: 'synth', spine: '4.1.24', images: './', audio: '' }, bones: [{ name: 'root' }],
      slots: [{ name: 'a', bone: 'root', attachment: 'img' }], skins: [{ name: 'default', attachments: { a: { img: image } } }], animations: {},
    })
    const atlas = parseAtlas('\npage.png\nsize: 16, 8\nfilter: Linear, Linear\nimg\n  bounds: 0, 0, 8, 8\n')
    const result = exportToUnityVat(part, atlas, new Map<string, Image>([['page.png', { width: 16, height: 8, data: new Uint8Array(16 * 8 * 4).fill(255) }]]), { name: 'synth', pixelsPerUnit: 1, renderPipeline: 'urp', skipImages: true })
    expect(result.files.find((f) => f.path === 'synth_vat.mat')!.content).toContain('m_ShaderKeywords: \n')
    expect(result.stats.clipPieces).toBe(0)
  })

  it('⭐ 遮罩跟着骨骼动:两帧之间多边形是插值的;阶梯跳变不滑', () => {
    const { scene } = build({ animations: {
      glide: { bones: { maskBone: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 60, y: 0 }] } } },
      jump: { bones: { maskBone: { translate: [{ time: 0, x: 0, y: 0, curve: 'stepped' }, { time: 0.5, x: 60, y: 0 }] } } },
    } })
    const clipAt = (name: string, t: number) => scene.drawnAt(name, t)[1]!.clip!
    expect(clipMismatches(clipAt('glide', 0.5), polygonOf(square, 30), 1)).toBe(0)
    expect(clipMismatches(clipAt('glide', 1 / 60), polygonOf(square, 1), 1)).toBe(0)
    expect(clipMismatches(clipAt('jump', 0.49), polygonOf(square), 1)).toBe(0)
    expect(clipMismatches(clipAt('jump', 0.5), polygonOf(square, 60), 1)).toBe(0)
  })

  it('⭐ 遮罩摘掉 / 挂回:摘掉之后范围里的部件照常画,到点才变', () => {
    const { scene } = build({ animations: { toggle: { slots: { mask: { attachment: [{ time: 0.5, name: null }, { time: 0.8, name: 'clip' }] } } } } })
    const clipped = (t: number) => scene.drawnAt('toggle', t)[1]!.clip !== null
    expect([0, 0.4, 0.49].map(clipped)).toEqual([true, true, true])
    expect([0.5, 0.6, 0.79].map(clipped)).toEqual([false, false, false])
    expect([0.8, 0.9].map(clipped)).toEqual([true, true])
    // 摘掉的那段时间:三个部件都画、都不裁
    expect(scene.drawnAt('toggle', 0.6).map((d) => d.clip)).toEqual([null, null, null])
  })

  it('⭐ 绘制顺序动画把部件挪进范围:那段时间它被裁,挪回去就不裁', () => {
    // b 本来在 a(endSlot)后面;0.5 秒起挪到 a 前面
    const { scene } = build({ animations: { order: { drawOrder: [{ time: 0.5, offsets: [{ slot: 'b', offset: -1 }] }, { time: 0.8 }] } } })
    const state = (t: number) => scene.drawnAt('order', t).map((d) => [Math.round(d.points.reduce((n, p) => n + p.x, 0) / d.points.length) + 0, d.clip !== null])
    // bg(0)、a(10,裁)、b(0,不裁)
    expect(state(0.2)).toEqual([[0, false], [10, true], [0, false]])
    // bg、b(裁)、a(裁)
    expect(state(0.6)).toEqual([[0, false], [0, true], [10, true]])
    expect(state(0.9)).toEqual([[0, false], [10, true], [0, false]])
  })

  it('endSlot 不在遮罩后面:一直裁到最后', () => {
    const { scene } = build({ end: 'bg' })
    expect(scene.drawnAt(null, 0).map((d) => d.clip !== null)).toEqual([false, true, true])
  })

  it('⭐ 凹多边形:拆成几个凸块,被遮的部件每块排一份几何,合起来还是原来的形状', () => {
    // L 形
    const lShape = [-20, -20, 20, -20, 20, 0, 0, 0, 0, 20, -20, 20]
    const { scene, result } = build({ vertices: lShape })
    const a = scene.drawnAt(null, 0)[1]!
    expect(a.clip!.length).toBe(2)
    expect(clipMismatches(a.clip!, polygonOf(lShape), 1)).toBe(0)
    // a 是 4 个顶点的 region:多排了一份
    expect(scene.vertexCount).toBe(result.stats.vertices + 4)
  })

  it('⭐ 超过 16 个顶点的凸多边形:拆成不超过 16 个顶点的几块', () => {
    const ring = Array.from({ length: 24 }, (_, i) => [Math.cos((i / 24) * Math.PI * 2) * 30, Math.sin((i / 24) * Math.PI * 2) * 30]).flat()
    const { scene } = build({ vertices: ring })
    const a = scene.drawnAt(null, 0)[1]!
    expect(a.clip!.length).toBeGreaterThan(1)
    for (const piece of a.clip!) expect(piece.length).toBeLessThanOrEqual(16)
    expect(clipMismatches(a.clip!, polygonOf(ring), 1)).toBe(0)
  })

  it('⭐ 骨骼翻面(scaleX 变负):多边形绕向反了也照样裁对,翻面的那一帧不插值', () => {
    const lShape = [-20, -20, 20, -20, 20, 0, 0, 0, 0, 20, -20, 20]
    const { scene } = build({ vertices: lShape, animations: { flip: { bones: { maskBone: { scale: [{ time: 0, x: 1, y: 1, curve: 'stepped' }, { time: 0.5, x: -1, y: 1 }] } } } } })
    const mirrored = polygonOf(lShape).map((p) => ({ x: -p.x, y: p.y }))
    expect(clipMismatches(scene.drawnAt('flip', 0.2)[1]!.clip!, polygonOf(lShape), 1)).toBe(0)
    expect(clipMismatches(scene.drawnAt('flip', 0.49)[1]!.clip!, polygonOf(lShape), 1)).toBe(0)
    expect(clipMismatches(scene.drawnAt('flip', 0.7)[1]!.clip!, mirrored, 1)).toBe(0)
  })

  it('⭐ deform 把多边形拉到原来的拆法不成立:那一帧重拆,前后都对', () => {
    // 正方形的第 2 个顶点(右上)往里拉过对角线,变成凹的
    const { scene } = build({ animations: { dent: { attachments: { default: { mask: { clip: { deform: [{ time: 0 }, { time: 1, offset: 4, vertices: [-30, -30] }] } } } } } } })
    const at = (t: number) => {
      const k = t
      return [{ x: -20, y: -20 }, { x: 20, y: -20 }, { x: 20 - 30 * k, y: 20 - 30 * k }, { x: -20, y: 20 }]
    }
    for (const t of [0, 0.3, 0.6, 0.9, 1]) {
      const clip = scene.drawnAt('dent', t)[1]!.clip!
      expect(clipMismatches(clip, at(t), 1), `t = ${t}`).toBe(0)
    }
    // 凹进去之后是两块
    expect(scene.drawnAt('dent', 1)[1]!.clip!.length).toBe(2)
  })
})

describe('convexPieces / clippedBy', () => {
  const area = (points: readonly Point[]) => { let n = 0; points.forEach((p, i) => { const q = points[(i + 1) % points.length]!; n += p.x * q.y - q.x * p.y }); return n / 2 }
  const check = (polygon: Point[], max = 16) => {
    const pieces = convexPieces(polygon, max)
    let total = 0
    for (const piece of pieces) {
      const pts = piece.map((i) => polygon[i]!)
      expect(piece.length).toBeLessThanOrEqual(max)
      // 逆时针、凸
      expect(area(pts)).toBeGreaterThan(0)
      pts.forEach((p, i) => { const q = pts[(i + 1) % pts.length]!, r = pts[(i + 2) % pts.length]!; expect((q.x - p.x) * (r.y - q.y) - (q.y - p.y) * (r.x - q.x)).toBeGreaterThanOrEqual(-1e-6) })
      total += area(pts)
    }
    expect(total).toBeCloseTo(Math.abs(area(polygon)), 6)
    return pieces
  }
  const square: Point[] = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }, { x: 0, y: 4 }]
  it('凸多边形是它自己,一块;顺时针的也排成逆时针', () => {
    expect(check(square).length).toBe(1)
    expect(check([...square].reverse()).length).toBe(1)
  })
  it('凹多边形拆出来的每块都是凸的,面积加起来不多不少', () => {
    const star: Point[] = Array.from({ length: 10 }, (_, i) => ({ x: Math.cos((i / 10) * Math.PI * 2) * (i % 2 === 0 ? 10 : 4), y: Math.sin((i / 10) * Math.PI * 2) * (i % 2 === 0 ? 10 : 4) }))
    expect(check(star).length).toBeGreaterThan(1)
    expect(check([...star].reverse()).length).toBeGreaterThan(1)
  })
  it('顶点数有上限:超过的拆开', () => {
    const ring: Point[] = Array.from({ length: 40 }, (_, i) => ({ x: Math.cos((i / 40) * Math.PI * 2) * 50, y: Math.sin((i / 40) * Math.PI * 2) * 50 }))
    expect(check(ring, 16).length).toBeGreaterThanOrEqual(3)
    expect(check(ring, 8).length).toBeGreaterThanOrEqual(6)
  })
  it('面积是 0 的多边形:一块都没有', () => {
    expect(convexPieces([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }])).toEqual([])
    expect(convexPieces([{ x: 0, y: 0 }, { x: 1, y: 0 }])).toEqual([])
  })
  it('clippedBy:范围从遮罩之后到 endSlot;已经在裁的时候后来的遮罩不生效', () => {
    // slot 1 是遮罩(到 3 为止),slot 2 也挂着遮罩(到 4 为止)但轮到它时已经在裁了
    const ends = new Map([[1, 3], [2, 4]])
    expect([...clippedBy([0, 1, 2, 3, 4, 5], 6, (s) => ends.get(s) ?? null)]).toEqual([-1, -1, -1, 1, -1, -1])
    // 换了绘制顺序:范围跟着当时的顺序走
    expect([...clippedBy([1, 5, 3, 0, 4, 2], 6, (s) => ends.get(s) ?? null)]).toEqual([-1, -1, -1, 1, -1, 1])
    // 第一个遮罩结束之后,后面的遮罩才生效
    expect([...clippedBy([1, 3, 2, 0, 4, 5], 6, (s) => ends.get(s) ?? null)]).toEqual([2, -1, -1, 1, 2, -1])
  })
})

describe('layersOf:所有绘制顺序的公共超序列', () => {
  const isSubsequence = (order: readonly number[], layers: readonly number[]) => { let i = 0; for (const l of layers) if (l === order[i]) i++; return i === order.length }
  it('没变过顺序:一个 slot 一层', () => {
    expect(layersOf([[0, 1, 2]]).layers).toEqual([0, 1, 2])
  })
  it('每个顺序都排得进去,挪过位的才多排', () => {
    const orders = [[0, 1, 2, 3, 4], [1, 2, 3, 0, 4], [0, 1, 2, 3, 4], [4, 0, 1, 2, 3], [0, 2, 1, 3, 4]]
    const { layers, place } = layersOf(orders)
    for (const o of orders) {
      expect(isSubsequence(o, layers)).toBe(true)
      const at = place(o)
      // 每个 slot 落在自己的那一层,层的先后就是这个顺序
      o.forEach((slot) => expect(layers[at[slot]!]).toBe(slot))
      for (let i = 1; i < o.length; i++) expect(at[o[i]!]!).toBeGreaterThan(at[o[i - 1]!]!)
    }
    expect(layers.length).toBeLessThanOrEqual(8)
  })
})
