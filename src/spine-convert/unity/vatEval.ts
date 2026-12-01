import { decodePng } from '../../unity/png.ts'
import { parseVatMesh, VAT_BLEND_FACTORS, type VatBlend } from '../../unity/vatAssets.ts'

/**
 * 按着色器的规则(tools/unity/runtime/AnimatorGoVat.shader)把写出的 VAT 资产读回来求值:某条动画某一秒,
 * 画出来哪些部件、按什么先后、顶点在哪、什么颜色、用哪种混合、被遮罩裁成什么样。端到端测试拿它和 Spine 的求值比。
 *
 * 这里和着色器必须是同一套算法 —— 着色器改了这里要跟着改;两边一不一致由 Unity 里的实际渲染兜底(docs/VAT.md 的验证一节)。
 */

export interface VatClipInfo {
  readonly name: string
  readonly firstFrame: number
  readonly intervals: number
  readonly duration: number
  readonly step: boolean
}

export interface VatDrawn {
  /** 部件在数据贴图里的格子(同一个部件的顶点共用),当作部件的身份 */
  readonly part: string
  /** Unity 单位 */
  readonly points: { x: number; y: number }[]
  readonly uvs: { u: number; v: number }[]
  /** 0..1,直通 alpha,sRGB */
  readonly color: [number, number, number, number]
  readonly page: number
  /** 这个部件所在的那段子网格的材质是哪种混合;additive 是 normal 那一段里带着标记的 */
  readonly blend: 'normal' | 'additive' | 'multiply' | 'screen'
  /** 第几段子网格(= 第几次绘制) */
  readonly submesh: number
  /**
   * 被遮罩裁:只留下这几个凸块里的部分(Unity 单位,逆时针;每个凸块对应网格里的一份几何)。null = 不裁。
   * 空数组不会出现 —— 一块都不剩的部件不画
   */
  readonly clip: { x: number; y: number }[][] | null
}

export interface VatScene {
  readonly clips: readonly VatClipInfo[]
  /** 网格的顶点数(被遮罩裁的部件每个凸块一份,所以可能比数据贴图里的顶点多) */
  readonly vertexCount: number
  readonly triangleCount: number
  readonly texture: { readonly width: number; readonly height: number }
  /** 子网格数 = 绘制次数 */
  readonly draws: number
  /** 画出来的部件,按网格里三角形的先后(= 绘制顺序)。clip 为 null 是 setup(第 0 帧) */
  drawnAt(clip: string | null, seconds: number, loop?: boolean): VatDrawn[]
}

export function loadVatScene(files: ReadonlyMap<string, string | Uint8Array>): VatScene {
  const find = (suffix: string) => { for (const [p, c] of files) if (p.endsWith(suffix)) return c; throw new Error(`没有 ${suffix}`) }
  const asText = (c: string | Uint8Array) => (typeof c === 'string' ? c : new TextDecoder().decode(c))
  const text = (suffix: string) => asText(find(suffix))
  const mesh = parseVatMesh(text('_vat.asset'))
  const image = decodePng(find('_vat_data.png') as Uint8Array)
  const prefab = text('_vat.prefab')

  // 材质:prefab 的 m_Materials 按子网格的顺序列着 GUID,靠 .meta 找回是哪个文件
  const materialByGuid = new Map<string, string>()
  for (const [path, content] of files) {
    if (!path.endsWith('.mat.meta')) continue
    const guid = /^guid: (\w+)/m.exec(asText(content))?.[1]
    const material = files.get(path.slice(0, -'.meta'.length))
    if (guid !== undefined && material !== undefined) materialByGuid.set(guid, asText(material))
  }
  const materialList = /m_Materials:\n((?:\s+- \{.*\}\n)+)/.exec(prefab)?.[1] ?? ''
  const materials = [...materialList.matchAll(/guid: (\w+)/g)].map((m) => {
    const material = materialByGuid.get(m[1]!)
    if (material === undefined) throw new Error(`prefab 引用的材质 ${m[1]} 不在产物里`)
    return material
  })
  if (materials.length !== mesh.submeshes.length) throw new Error(`子网格 ${mesh.submeshes.length} 段,材质 ${materials.length} 个`)
  const float = (material: string, name: string): number => {
    const m = new RegExp(`- ${name}: ([\\d.eE+-]+)`).exec(material)
    if (m === null) throw new Error(`材质里没有 ${name}`)
    return Number(m[1])
  }
  const blendOf = (material: string): VatBlend => {
    const src = float(material, '_SrcBlend'), dst = float(material, '_DstBlend')
    for (const [name, f] of Object.entries(VAT_BLEND_FACTORS)) if (f.src === src && f.dst === dst) return name as VatBlend
    throw new Error(`材质的混合因子 ${src} / ${dst} 不是认识的哪一种`)
  }
  const blends = materials.map(blendOf)
  const clipEnabled = materials.map((m) => /m_ShaderKeywords:.*\b_VAT_CLIP\b/.test(m))

  const material = materials[0]!
  const vector = (name: string): number[] => {
    const m = new RegExp(`- ${name}: \\{r: ([^,]+), g: ([^,]+), b: ([^,]+), a: ([^}]+)\\}`).exec(material)
    if (m === null) throw new Error(`材质里没有 ${name}`)
    return m.slice(1, 5).map(Number)
  }
  const bounds = vector('_VatBounds')
  const layout = vector('_VatLayout')
  const rowsPerFrame = layout[0]!
  const texelWidth = layout[2]!

  const clips: VatClipInfo[] = []
  const clipPattern = /- name: (.*)\n\s+firstFrame: (\d+)\n\s+intervals: (\d+)\n\s+duration: ([\d.eE+-]+)\n\s+step: (\d)/g
  for (let m = clipPattern.exec(prefab); m !== null; m = clipPattern.exec(prefab)) {
    const raw = m[1]!.trim()
    const name = raw.startsWith("'") ? raw.slice(1, -1).replace(/''/g, "'") : raw
    clips.push({ name, firstFrame: Number(m[2]), intervals: Number(m[3]), duration: Number(m[4]), step: m[5] === '1' })
  }

  /** 着色器里的 VatTexel:cell = (u, 帧内第几行),取那一格的四个字节 */
  const texel = (cell: readonly [number, number], frame: number): [number, number, number, number] => {
    const x = Math.floor(cell[0] * image.width)
    const y = frame * rowsPerFrame + cell[1]
    // 贴图的 v 从下往上,PNG 的行从上往下
    const o = ((image.height - 1 - y) * image.width + x) * 4
    return [image.data[o]!, image.data[o + 1]!, image.data[o + 2]!, image.data[o + 3]!]
  }
  const position = (b: readonly number[]) => {
    const hold = b[0]! >= 128
    const x = ((b[0]! - (hold ? 128 : 0)) * 256 + b[1]!) / 32767
    const y = (b[2]! * 256 + b[3]!) / 65535
    return { hold, x: bounds[0]! + x * bounds[2]!, y: bounds[1]! + y * bounds[3]! }
  }

  // 顶点属于哪段子网格
  const submeshOfVertex = new Int32Array(mesh.vertices.length).fill(-1)
  mesh.submeshes.forEach((s, index) => { for (let i = s.start; i < s.start + s.count; i++) submeshOfVertex[mesh.triangles[i]!] = index })

  // 部件 = 共用同一个部件格子的顶点;先后按它在索引里第一次出现的位置。被遮罩裁的部件有几份几何,按各自的遮罩格子分开
  const partOfVertex = mesh.vertices.map((v) => `${v.cell[2]},${v.cell[3]}`)
  const partOrder: string[] = []
  const seen = new Set<string>()
  for (const index of mesh.triangles) {
    const id = partOfVertex[index]!
    if (!seen.has(id)) { seen.add(id); partOrder.push(id) }
  }
  const copiesOfPart = new Map<string, Map<string, number[]>>()
  mesh.vertices.forEach((v, i) => {
    const id = partOfVertex[i]!
    let copies = copiesOfPart.get(id)
    if (copies === undefined) { copies = new Map(); copiesOfPart.set(id, copies) }
    const key = `${v.clip[0]},${v.clip[1]}`
    copies.set(key, [...(copies.get(key) ?? []), i])
  })

  /**
   * 着色器里的 VatClip:这份几何这一刻被哪个凸块裁。'pass' = 不裁,'empty' = 这一块是空的(这份几何不画),否则是凸块的顶点。
   * 材质没开 _VAT_CLIP 的话着色器里这一支整个不编进去,一律不裁
   */
  const clipOf = (cell: readonly [number, number], enabled: boolean, frame0: number, frame1: number, blend: number): 'pass' | 'empty' | { x: number; y: number }[] => {
    if (!enabled || cell[0] < 0) return 'pass'
    const head = texel(cell, frame0)
    const count = head[0]
    if (count < 3) return head[1] >= 128 ? 'pass' : 'empty'
    const w = head[2] >= 128 ? 0 : blend
    return Array.from({ length: Math.min(count, 16) }, (_, i) => {
      const at: [number, number] = [cell[0] + (i + 1) * texelWidth, cell[1]]
      const p0 = position(texel(at, frame0))
      const p1 = position(texel(at, frame1))
      return { x: p0.x + (p1.x - p0.x) * w, y: p0.y + (p1.y - p0.y) * w }
    })
  }

  const drawnAt = (clipName: string | null, seconds: number, loop = false): VatDrawn[] => {
    const clip = clipName === null ? { firstFrame: 0, intervals: 0, duration: 0, step: false } : clips.find((c) => c.name === clipName)
    if (clip === undefined) throw new Error(`没有动画 ${clipName}`)
    let phase = clip.duration > 0 ? seconds / clip.duration : 0
    phase = loop ? phase - Math.floor(phase) : Math.min(1, Math.max(0, phase))
    const at = phase * clip.intervals
    const f0 = Math.min(Math.floor(at), clip.intervals)
    const f1 = Math.min(f0 + 1, clip.intervals)
    const blend = clip.step ? 0 : at - f0
    const out: VatDrawn[] = []
    for (const id of partOrder) {
      const copies = [...copiesOfPart.get(id)!.values()]
      const indices = copies[0]!
      const first = mesh.vertices[indices[0]!]!
      const cell: [number, number] = [first.cell[2], first.cell[3]]
      const c0 = texel(cell, clip.firstFrame + f0)
      const c1 = texel(cell, clip.firstFrame + f1)
      if (Math.max(...c0) === 0) continue
      const next = Math.max(...c1) > 0 ? blend : 0
      const color = [0, 1, 2, 3].map((k) => (c0[k]! + (c1[k]! - c0[k]!) * next) / 255) as [number, number, number, number]
      // 挂着但透明到不到半个灰阶的也不画
      if (color[3] < 0.5 / 255) continue
      const submesh = submeshOfVertex[indices[0]!]!
      // 每份几何各看各的凸块:空的那份不画;一份都不剩就整个不画
      const states = copies.map((copy) => clipOf(mesh.vertices[copy[0]!]!.clip, clipEnabled[submesh]!, clip.firstFrame + f0, clip.firstFrame + f1, blend))
      const pieces = states.filter((s): s is { x: number; y: number }[] => typeof s !== 'string')
      const passes = states.some((s) => s === 'pass')
      if (!passes && pieces.length === 0) continue
      const points = indices.map((i) => {
        const v = mesh.vertices[i]!
        const p0 = position(texel([v.cell[0], v.cell[1]], clip.firstFrame + f0))
        const p1 = position(texel([v.cell[0], v.cell[1]], clip.firstFrame + f1))
        const w = p0.hold ? 0 : blend
        return { x: p0.x + (p1.x - p0.x) * w, y: p0.y + (p1.y - p0.y) * w }
      })
      const material = blends[submesh]!
      out.push({
        part: id, points, uvs: indices.map((i) => ({ u: mesh.vertices[i]!.u, v: mesh.vertices[i]!.v })), color, page: first.page,
        blend: material === 'normal' && first.additive ? 'additive' : material, submesh, clip: passes ? null : pieces,
      })
    }
    return out
  }

  return {
    clips, vertexCount: mesh.vertices.length, triangleCount: mesh.triangles.length / 3, texture: { width: image.width, height: image.height },
    draws: mesh.submeshes.length, drawnAt,
  }
}
