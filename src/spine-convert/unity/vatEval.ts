import { decodePng } from '../../unity/png.ts'
import { parseVatMesh } from '../../unity/vatAssets.ts'

/**
 * 按着色器的规则(tools/unity/runtime/AnimatorGoVat.shader)把写出的 VAT 资产读回来求值:某条动画某一秒,
 * 画出来哪些部件、按什么先后、顶点在哪、什么颜色。端到端测试拿它和 Spine 的求值比。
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
  readonly additive: boolean
}

export interface VatScene {
  readonly clips: readonly VatClipInfo[]
  readonly vertexCount: number
  readonly triangleCount: number
  readonly texture: { readonly width: number; readonly height: number }
  /** 画出来的部件,按网格里三角形的先后(= 绘制顺序)。clip 为 null 是 setup(第 0 帧) */
  drawnAt(clip: string | null, seconds: number, loop?: boolean): VatDrawn[]
}

export function loadVatScene(files: ReadonlyMap<string, string | Uint8Array>): VatScene {
  const find = (suffix: string) => { for (const [p, c] of files) if (p.endsWith(suffix)) return c; throw new Error(`没有 ${suffix}`) }
  const text = (suffix: string) => { const c = find(suffix); return typeof c === 'string' ? c : new TextDecoder().decode(c) }
  const mesh = parseVatMesh(text('_vat.asset'))
  const image = decodePng(find('_vat_data.png') as Uint8Array)
  const material = text('_vat.mat')
  const vector = (name: string): number[] => {
    const m = new RegExp(`- ${name}: \\{r: ([^,]+), g: ([^,]+), b: ([^,]+), a: ([^}]+)\\}`).exec(material)
    if (m === null) throw new Error(`材质里没有 ${name}`)
    return m.slice(1, 5).map(Number)
  }
  const bounds = vector('_VatBounds')
  const layout = vector('_VatLayout')
  const rowsPerFrame = layout[0]!

  const clips: VatClipInfo[] = []
  const prefab = text('_vat.prefab')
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

  // 部件 = 共用同一个部件格子的顶点;先后按它在索引里第一次出现的位置
  const partOfVertex = mesh.vertices.map((v) => `${v.cell[2]},${v.cell[3]}`)
  const partOrder: string[] = []
  const seen = new Set<string>()
  for (const index of mesh.triangles) {
    const id = partOfVertex[index]!
    if (!seen.has(id)) { seen.add(id); partOrder.push(id) }
  }
  const verticesOfPart = new Map<string, number[]>()
  mesh.vertices.forEach((_, i) => verticesOfPart.set(partOfVertex[i]!, [...(verticesOfPart.get(partOfVertex[i]!) ?? []), i]))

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
      const indices = verticesOfPart.get(id)!
      const first = mesh.vertices[indices[0]!]!
      const cell: [number, number] = [first.cell[2], first.cell[3]]
      const c0 = texel(cell, clip.firstFrame + f0)
      const c1 = texel(cell, clip.firstFrame + f1)
      if (Math.max(...c0) === 0) continue
      const next = Math.max(...c1) > 0 ? blend : 0
      const color = [0, 1, 2, 3].map((k) => (c0[k]! + (c1[k]! - c0[k]!) * next) / 255) as [number, number, number, number]
      // 挂着但透明到不到半个灰阶的也不画
      if (color[3] < 0.5 / 255) continue
      const points = indices.map((i) => {
        const v = mesh.vertices[i]!
        const p0 = position(texel([v.cell[0], v.cell[1]], clip.firstFrame + f0))
        const p1 = position(texel([v.cell[0], v.cell[1]], clip.firstFrame + f1))
        const w = p0.hold ? 0 : blend
        return { x: p0.x + (p1.x - p0.x) * w, y: p0.y + (p1.y - p0.y) * w }
      })
      out.push({ part: id, points, uvs: indices.map((i) => ({ u: mesh.vertices[i]!.u, v: mesh.vertices[i]!.v })), color, page: first.page, additive: first.additive })
    }
    return out
  }

  return { clips, vertexCount: mesh.vertices.length, triangleCount: mesh.triangles.length / 3, texture: { width: image.width, height: image.height }, drawnAt }
}
