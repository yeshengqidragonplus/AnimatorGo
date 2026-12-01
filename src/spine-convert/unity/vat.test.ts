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
import { exportToUnityVat, layersOf } from './vat.ts'
import { loadVatScene, type VatDrawn } from './vatEval.ts'

/**
 * VAT 的端到端校验:把写出的网格 / 数据贴图 / 材质 / prefab 读回来,**按着色器的规则**(vatEval.ts)算每一刻画出来的部件、
 * 先后、顶点、颜色,和 Spine 的求值(带约束、非默认继承、deform —— 都是对照过运行时的那套求值器)比。
 * 着色器本身和 vatEval 一不一致,由 Unity 里的实际渲染兜底(docs/VAT.md)。
 */

const PPU = 100
const MC2 = 'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Spine/NewSpine'
const SAMPLES: { label: string; skel: string; atlas: string; viaUnity?: true }[] = [
  { label: 'MX2_cat 4.1(IK + transform 约束、网格、deform)', skel: 'res/spine/4.1/MX2_cat.skel.bytes', atlas: 'res/spine/4.1/MX2_cat.atlas.txt' },
  { label: 'MX2_cat 3.8', skel: 'res/spine/3.8/MX2_cat.skel.bytes', atlas: 'res/spine/3.8/MX2_cat.atlas.txt' },
  { label: 'wave(path 约束、每顶点最多 8 根骨骼、颜色动画)', skel: `${MC2}/wave/wave.skel.bytes`, atlas: `${MC2}/wave/wave.atlas.txt` },
  { label: 'BBQ_grill(100 个 region、换图)', skel: `${MC2}/BBQ/BBQ_grill.skel.bytes`, atlas: `${MC2}/BBQ/BBQ_grill.atlas.txt` },
  { label: 'blackrichwoman(6 套皮肤)', skel: `${MC2}/Customer11/blackrichwoman.skel.bytes`, atlas: `${MC2}/Customer11/blackrichwoman.atlas.txt` },
  { label: 'Female staff(linkedmesh)', skel: `${MC2}/Customer12/Female staff.skel.bytes`, atlas: `${MC2}/Customer12/Female staff.atlas.txt` },
  { label: 'Easter_card(绘制顺序会变)', skel: `${MC2}/CardCollectMain/Easter_card.skel.bytes`, atlas: `${MC2}/CardCollectMain/Easter_card.atlas.txt` },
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

/** Spine 这边:这一刻按绘制顺序画出来的部件(像素,Y 朝上)和颜色 */
function spineDrawn(reference: Reference, atlas: Atlas, anim: AnimationData | null, time: number): { points: { x: number; y: number }[]; color: number[]; additive: boolean }[] {
  const { part, skin, timelineParents } = reference
  const kept = anim === null ? null : { ...anim, timelines: lastPerProperty(anim.timelines).kept }
  const pose = kept === null ? constrainedSetup(part, skin) : constrainedPoseAt(part, kept, time, skin)
  const shown = slotAttachmentsAt(part, kept, time)
  const defaultSkin = part.skins.find((s) => s.name === 'default') ?? part.skins[0]!
  const out: { points: { x: number; y: number }[]; color: number[]; additive: boolean }[] = []
  for (const slotIndex of drawOrderAt(part, kept, time)) {
    const key = shown[slotIndex]
    if (key === null || key === undefined) continue
    let found: { a: Attachment; skin: string } | null = null
    for (const s of [part.skins.find((x) => x.name === skin), defaultSkin]) {
      const hit = s?.slots.find((e) => e.slot === slotIndex)?.attachments.find((a) => a.key === key)
      if (hit !== undefined) { found = { a: hit, skin: s!.name }; break }
    }
    if (found === null || (found.a.type !== 'region' && found.a.type !== 'mesh') || found.a.sequence !== null) continue
    if (atlas.regions.get((found.a.data['path'] as string | null | undefined) ?? found.a.name) === undefined) continue
    const slot = part.slots[slotIndex]!
    const timelines = kept === null ? [] : kept.timelines.filter((t) => t.owner === slotIndex && (t.kind === 'color' || t.kind === 'twoColor' || t.kind.startsWith('slotColor')))
    const c = slotColorAt(timelines, unpackRgba(slot.color), time, part.header.major === '3.8')
    const own = unpackRgba((found.a.data['color'] as number | undefined) ?? -1)
    const color = c.map((v, k) => Math.min(1, Math.max(0, v * own[k]!)))
    if (Math.round(color[3]! * 255) === 0) continue
    const parent = timelineParents.get(found.a)
    const forDeform: Attachment = parent === undefined ? found.a : { ...found.a, key: parent.key, name: parent.key }
    out.push({ points: attachmentVertices(part, atlas, forDeform, parent?.skin ?? found.skin, slotIndex, pose, kept, time), color, additive: slot.blendMode === 1 })
  }
  return out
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
    expect(g.additive, `${label}:第 ${i} 个部件的混合`).toBe(w.additive)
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
      expect(scene.vertexCount).toBe(result.stats.vertices)
      expect(scene.texture).toEqual({ width: result.stats.textureWidth, height: result.stats.textureHeight })
      expect(result.stats.textureWidth).toBeLessThanOrEqual(16384)
      expect(result.stats.textureHeight).toBeLessThanOrEqual(16384)
    })

    it('⭐ setup 和每条动画的每一帧:画出来的部件、先后、顶点、颜色与 Spine 一致(0.25 像素、1/255)', () => {
      const { scene, atlas, reference } = loaded
      expect(compare(scene.drawnAt(null, 0), spineDrawn(reference, atlas, null, 0), 'setup')).toBeLessThan(0.25)
      let worst = 0
      for (const anim of reference.part.animations) {
        const clip = scene.clips.find((c) => c.name === anim.name)!
        expect(clip.duration).toBeCloseTo(durationOf(anim), 6)
        // 帧多的每条动画均匀抽 40 帧(首尾必查)
        const stride = Math.max(1, Math.floor(clip.intervals / 40))
        for (let i = 0; i <= clip.intervals; i += i + stride > clip.intervals && i < clip.intervals ? clip.intervals - i : stride) {
          const t = clip.intervals === 0 ? 0 : (clip.duration * i) / clip.intervals
          // 取样点往帧里挪一点点:正好踩在帧上的时刻,秒 ÷ 时长 × 帧数 的舍入可能落到前一帧去(着色器里也一样,差的是一百万分之一帧)
          const inside = i < clip.intervals ? (clip.duration * (i + 1e-6)) / clip.intervals : t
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
        for (const i of [...new Set([0, Math.floor(clip.intervals / 3), Math.floor((clip.intervals * 2) / 3), clip.intervals - 1])]) {
          const t0 = (clip.duration * i) / clip.intervals
          const t1 = (clip.duration * (i + 1)) / clip.intervals
          const a = spineDrawn(reference, atlas, anim, t0)
          const b = spineDrawn(reference, atlas, anim, t1)
          const mid = scene.drawnAt(anim.name, (t0 + t1) / 2)
          // 这段里有部件出现 / 消失 / 淡入淡出到看不见的,不在这儿比(换图的时机另有用例)
          if (a.length !== b.length || mid.length !== a.length) continue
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
      if (result.part.animations.some((a) => durationOf(a) > 0)) expect(checked).toBeGreaterThan(0)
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
      near(scene.drawnAt(anim.name, d * 2.3, true), scene.drawnAt(anim.name, d * 0.3, true))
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
    expect(at(0).map((d) => d.additive)).toEqual([false, false, true])
  })

  it('动画名是纯数字 / 带特殊字符也读得回来(prefab 里要加引号)', () => {
    const { scene } = build({ '12': { bones: { arm: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 5, y: 0 }] } } }, 'a: b': { bones: { arm: { translate: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 5, y: 0 }] } } } })
    expect(scene.clips.map((c) => c.name)).toEqual(['12', 'a: b'])
  })

  it('multiply / screen 和 clipping 表达不了,报 loss', () => {
    const { result } = build({}, [{ name: 'a', bone: 'arm', attachment: 'img', blend: 'multiply' }, { name: 'b', bone: 'root', attachment: 'img' }, { name: 'glow', bone: 'root', attachment: 'img' }])
    expect(result.issues.filter((i) => i.level === 'loss').map((i) => i.path)).toEqual(['slot.a'])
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
