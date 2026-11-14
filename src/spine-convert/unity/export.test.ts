import { existsSync, readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { readSkeletonPart, type BoneRecord, type SkeletonPart } from '../../spine-format/binary/readSkeleton.ts'
import type { Attachment } from '../../spine-format/binary/readSkins.ts'
import { fromJsonText } from '../../spine-format/json/fromJson.ts'
import { slotColorAt, unpackRgba } from '../../spine-eval/color.ts'
import { srgbToLinear } from '../../unity/colorSpace.ts'
import { parseAtlas } from '../../core/atlas.ts'
import { decodePng, type Image } from '../../unity/png.ts'
import { parseMesh } from '../../unity/writeMesh.ts'
import { applyPoint, poseAt, type Affine as EvalAffine } from '../../spine-eval/pose.ts'
import { drawOrderOf, layerOfSlot } from '../../spine-eval/drawOrder.ts'
import { sequenceFrameAt, sequenceRegionName, type SequenceKey } from '../../spine-eval/sequence.ts'
import { exportToUnity, type UnityFile } from './export.ts'
import { loadUnityScene } from '../unity-import/unityEval.ts'
import { list, map, parseUnityYaml, str } from '../../unity/yaml.ts'
import { attachmentVertices } from '../../spine-eval/vertices.ts'
import { slotAttachmentsAt } from '../../spine-eval/slots.ts'
import { lastPerProperty } from '../../spine-format/duplicateTimelines.ts'
import { clipDeformOf, clipGroups, clipPolygonAt } from '../clipping.ts'
import { IssueCollector } from '../types.ts'
import { BLEND_FACTORS, BLEND_SHADER_FILES, BLEND_SHADER_GUIDS, MASKED_MESH_SHADER_FILE, MASKED_MESH_SHADER_GUID, type SpineBlend } from '../../unity/writeMaterial.ts'
import { SPRITE_MATERIALS, type RenderPipeline } from '../../unity/writePrefab.ts'
import { prepareForEngine } from '../prepare.ts'

/**
 * 参照用的骨架 = 导出器实际导出的那份:约束烘成关键帧、3.8 的旋转展开成连续角度(spine-convert/prepare.ts)。
 * 烘得对不对由 prepare.test.ts / constraints.oracle.test.ts 管;导出器拿到它自己再做一遍是空操作。
 */
const loadPart = (file: string) => prepareForEngine(readSkeletonPart(new Uint8Array(readFileSync(file))), new IssueCollector())


/**
 * Spine → Unity 的**端到端校验**。
 *
 * 光看产物「像 Unity 文件」没有意义 —— 真正要回答的是:
 * **Unity 按它自己的规则导入之后,顶点会落在 Spine 算出来的同一个地方吗?**
 *
 * 所以这里把生成出来的 `.meta` 和 prefab **重新读回来**,照 Unity 的
 * `SpritePostProcess` + `SpriteSkin` 的算法算一遍,再和 Spine 自己的骨架求值比对。
 * 读回来而不是用内存里的中间结果,顺带把两个写入器也验了。
 *
 * Unity 侧的算法(取自 `com.unity.2d.animation` 的 `SpritePostProcess.cs`):
 * ```
 * 顶点   = (meta 顶点   - pivot × 矩形尺寸) / pixelsPerUnit
 * 根骨骼 = (meta 骨骼位置 - pivot × 矩形尺寸) / pixelsPerUnit
 * 世界顶点 = Σ 权重 × (场景骨骼世界矩阵 · 绑定姿势逆 · 顶点)
 * ```
 */

const SKELETON = 'res/spine/4.1/MX2_cat.skel.bytes'
const ATLAS = 'res/spine/4.1/MX2_cat.atlas.txt'
const PAGE = 'res/spine/4.1/MX2_cat.png'
const DEG = Math.PI / 180

const hasAssets = [SKELETON, ATLAS, PAGE].every(existsSync)

/** 二维仿射,和 Spine 的骨骼世界矩阵同构 */
interface Affine {
  x: number
  y: number
  a: number
  b: number
  c: number
  d: number
}

const apply = (m: Affine, x: number, y: number) => ({
  x: m.a * x + m.b * y + m.x,
  y: m.c * x + m.d * y + m.y,
})

/** Spine 像素 → Unity 单位(ppu 100) */
const toUnits = (m: EvalAffine): EvalAffine => ({ a: m.a, b: m.b, c: m.c, d: m.d, x: m.x / 100, y: m.y / 100 })

/** Spine 的 `Bone.UpdateWorldTransform`,绑定姿势版本 */
function setupPose(bones: readonly BoneRecord[]): Affine[] {
  const out: Affine[] = []
  bones.forEach((bone, i) => {
    const rotationY = bone.rotation + 90 + bone.shearY
    const la = Math.cos(DEG * (bone.rotation + bone.shearX)) * bone.scaleX
    const lb = Math.cos(DEG * rotationY) * bone.scaleY
    const lc = Math.sin(DEG * (bone.rotation + bone.shearX)) * bone.scaleX
    const ld = Math.sin(DEG * rotationY) * bone.scaleY
    const p = bone.parent < 0 ? null : out[bone.parent]!
    out[i] =
      p === null
        ? { x: bone.x, y: bone.y, a: la, b: lb, c: lc, d: ld }
        : {
            x: p.a * bone.x + p.b * bone.y + p.x,
            y: p.c * bone.x + p.d * bone.y + p.y,
            a: p.a * la + p.b * lc,
            b: p.a * lb + p.b * ld,
            c: p.c * la + p.d * lc,
            d: p.c * lb + p.d * ld,
          }
  })
  return out
}

// ─── 把自己写出来的文件读回来 ────────────────────────────────────────────────

interface MetaSpriteBack {
  name: string
  rect: { x: number; y: number; width: number; height: number }
  pivot: { x: number; y: number }
  vertices: { x: number; y: number }[]
  triangles: number[]
  bones: { name: string; x: number; y: number; rotation: number }[]
  weights: { weight: number[]; bone: number[] }[]
}

const pair = (line: string, kx: string, ky: string) => {
  const m = new RegExp(`${kx}: (-?[\\d.e+-]+), ${ky}: (-?[\\d.e+-]+)`).exec(line)
  if (m === null) throw new Error(`解析不出 ${kx}/${ky}:${line}`)
  return { x: Number(m[1]), y: Number(m[2]) }
}

function readMeta(text: string): { pixelsPerUnit: number; sprites: MetaSpriteBack[] } {
  const sprites: MetaSpriteBack[] = []
  let pixelsPerUnit = 100
  let cur: MetaSpriteBack | null = null
  let list: 'bones' | 'vertices' | 'weights' | 'rect' | null = null

  for (const line of text.split('\n')) {
    const t = line.trim()
    if (line.startsWith('  spritePixelsToUnits:')) pixelsPerUnit = Number(t.slice(21))
    else if (line.startsWith('    - serializedVersion: 2')) {
      cur = {
        name: '',
        rect: { x: 0, y: 0, width: 0, height: 0 },
        pivot: { x: 0, y: 0 },
        vertices: [],
        triangles: [],
        bones: [],
        weights: [],
      }
      sprites.push(cur)
      list = null
    } else if (cur === null) continue
    else if (line.startsWith('      name: ')) cur.name = t.slice(6)
    else if (line.startsWith('      rect:')) list = 'rect'
    else if (list === 'rect' && line.startsWith('        x: ')) cur.rect.x = Number(t.slice(3))
    else if (list === 'rect' && line.startsWith('        y: ')) cur.rect.y = Number(t.slice(3))
    else if (line.startsWith('        width: ')) cur.rect.width = Number(t.slice(7))
    else if (line.startsWith('        height: ')) cur.rect.height = Number(t.slice(8))
    else if (line.startsWith('      pivot: ')) cur.pivot = pair(t, 'x', 'y')
    else if (line.startsWith('      bones:')) list = 'bones'
    else if (line.startsWith('      vertices:')) list = 'vertices'
    else if (line.startsWith('      weights:')) list = 'weights'
    else if (line.startsWith('      indices: ')) {
      const hex = t.slice(9)
      for (let i = 0; i + 8 <= hex.length; i += 8) {
        // 小端 uint32
        const b = hex.slice(i, i + 8)
        cur.triangles.push(parseInt(b.slice(6, 8) + b.slice(4, 6) + b.slice(2, 4) + b.slice(0, 2), 16))
      }
    } else if (list === 'vertices' && line.startsWith('      - {x: ')) {
      cur.vertices.push(pair(t, 'x', 'y'))
    } else if (list === 'bones' && line.startsWith('      - name: ')) {
      cur.bones.push({ name: t.slice(8), x: 0, y: 0, rotation: 0 })
    } else if (list === 'bones' && line.startsWith('        position: ')) {
      Object.assign(cur.bones[cur.bones.length - 1]!, pair(t, 'x', 'y'))
    } else if (list === 'bones' && line.startsWith('        rotation: ')) {
      const q = pair(t, 'z', 'w')
      cur.bones[cur.bones.length - 1]!.rotation = (2 * Math.atan2(q.x, q.y)) / DEG
    } else if (list === 'weights' && t.startsWith("- 'weight[0]'")) {
      cur.weights.push({ weight: [Number(t.split(': ')[1])], bone: [] })
    } else if (list === 'weights' && /^'weight\[[123]]'/.test(t)) {
      cur.weights[cur.weights.length - 1]!.weight.push(Number(t.split(': ')[1]))
    } else if (list === 'weights' && /^'boneIndex\[\d]'/.test(t)) {
      cur.weights[cur.weights.length - 1]!.bone.push(Number(t.split(': ')[1]))
    }
  }
  return { pixelsPerUnit, sprites }
}

interface PrefabBack {
  /** 物体名 → 该 Transform 的 fileID(重名取最先出现的,骨骼排在挂图节点之前) */
  byName: Map<string, string>
  /** Transform 的 fileID → 物体名。挂图节点常和骨骼同名,只能靠父节点区分 */
  nameOf: Map<string, string>
  transforms: Map<string, { father: string; x: number; y: number; rotation: number; sx: number; sy: number }>
  /** Transform 的 fileID → 物体的 m_IsActive(皮肤那一维) */
  activeOf: Map<string, boolean>
  /** Transform 的 fileID → 该物体上渲染器(SpriteRenderer / SkinnedMeshRenderer)的 m_Enabled(换图那一维);没有渲染器的物体不在表里 */
  enabledOf: Map<string, boolean>
  skinCount: number
}

/**
 * 挂图节点的名字:一个 slot 挂多个 attachment 时要带上键名区分,
 * 与导出器里的 `claimName` 保持一致。
 */
const attachmentNodeName = (slotName: string, key: string) =>
  key === slotName ? slotName : `${slotName}__${key}`

/** 在某个父节点下按名字找子节点 —— 挂图节点和骨骼重名时必须这样找 */
function childNamed(prefab: PrefabBack, father: string, name: string): string {
  for (const [id, tr] of prefab.transforms) {
    if (tr.father === father && prefab.nameOf.get(id) === name) return id
  }
  throw new Error(`${father} 下没有叫 "${name}" 的子物体`)
}

function readPrefab(text: string): PrefabBack {
  const transforms = new Map<string, { father: string; x: number; y: number; rotation: number; sx: number; sy: number }>()
  const goName = new Map<string, string>()
  const goActive = new Map<string, boolean>()
  const goEnabled = new Map<string, boolean>()
  const goOfTransform = new Map<string, string>()
  let skinCount = 0

  for (const doc of text.split(/^--- /m).slice(1)) {
    const head = /^!u!(\d+) &(\d+)/.exec(doc)
    if (head === null) continue
    const [, cls, id] = head
    const go = /m_GameObject: \{fileID: (\d+)}/.exec(doc)?.[1]

    if (cls === '1') {
      goName.set(id!, /m_Name: (.*)/.exec(doc)![1]!.trim())
      goActive.set(id!, /m_IsActive: (\d)/.exec(doc)![1] === '1')
    } else if (cls === '212' || cls === '137') {
      goEnabled.set(go!, /m_Enabled: (\d)/.exec(doc)![1] === '1')
    } else if (cls === '4') {
      const rot = pair(/m_LocalRotation: .*/.exec(doc)![0], 'z', 'w')
      const pos = pair(/m_LocalPosition: .*/.exec(doc)![0], 'x', 'y')
      const scl = pair(/m_LocalScale: .*/.exec(doc)![0], 'x', 'y')
      transforms.set(id!, {
        father: /m_Father: \{fileID: (\d+)}/.exec(doc)![1]!,
        x: pos.x,
        y: pos.y,
        rotation: (2 * Math.atan2(rot.x, rot.y)) / DEG,
        sx: scl.x,
        sy: scl.y,
      })
      goOfTransform.set(id!, go!)
    } else if (cls === '114') skinCount++
  }

  const byName = new Map<string, string>()
  const nameOf = new Map<string, string>()
  const activeOf = new Map<string, boolean>()
  const enabledOf = new Map<string, boolean>()
  for (const id of transforms.keys()) {
    const go = goOfTransform.get(id)!
    const name = goName.get(go)!
    nameOf.set(id, name)
    activeOf.set(id, goActive.get(go) ?? true)
    const enabled = goEnabled.get(go)
    if (enabled !== undefined) enabledOf.set(id, enabled)
    if (!byName.has(name)) byName.set(name, id)
  }
  return { byName, nameOf, transforms, activeOf, enabledOf, skinCount }
}

/** `.anim` 里某个属性(精确匹配)的单值曲线:path → 关键帧 */
function curveMap(text: string, attribute: string): Map<string, { time: number; value: number }[]> {
  return new Map(
    readFloatCurves(text, attribute)
      .filter((c) => c.attribute === attribute)
      .map((c) => [c.path, c.keys] as const),
  )
}

/** controller 里某一层的默认 state 名 */
function defaultStateOf(controller: string, layerName: string): string | null {
  const docs = controller.split(/^--- /m).slice(1)
  const machine = docs.find((d) => d.startsWith('!u!1107') && new RegExp(`^\\s{2}m_Name: ${layerName}$`, 'm').test(d))
  const defaultId = machine === undefined ? undefined : /m_DefaultState: \{fileID: (-?\d+)}/.exec(machine)?.[1]
  if (defaultId === undefined) return null
  const state = docs.find((d) => d.startsWith(`!u!1102 &${defaultId}`))
  return state === undefined ? null : (/^\s{2}m_Name: (.*)$/m.exec(state)?.[1]?.trim() ?? null)
}

function worldOf(prefab: PrefabBack, id: string, cache: Map<string, Affine>): Affine {
  const cached = cache.get(id)
  if (cached !== undefined) return cached

  const tr = prefab.transforms.get(id)
  if (tr === undefined) throw new Error(`prefab 里没有 fileID ${id}`)
  const cos = Math.cos(DEG * tr.rotation)
  const sin = Math.sin(DEG * tr.rotation)
  const la = cos * tr.sx
  const lb = -sin * tr.sy
  const lc = sin * tr.sx
  const ld = cos * tr.sy

  let out: Affine
  if (tr.father === '0') out = { x: tr.x, y: tr.y, a: la, b: lb, c: lc, d: ld }
  else {
    const p = worldOf(prefab, tr.father, cache)
    out = {
      x: p.a * tr.x + p.b * tr.y + p.x,
      y: p.c * tr.x + p.d * tr.y + p.y,
      a: p.a * la + p.b * lc,
      b: p.a * lb + p.b * ld,
      c: p.c * la + p.d * lc,
      d: p.c * lb + p.d * ld,
    }
  }
  cache.set(id, out)
  return out
}

/** `.anim` 里的单值曲线:属性、路径、classID、关键帧(时间 → 值)。只取属性名以 prefix 开头的 */
function readFloatCurves(text: string, prefix: string): { attribute: string; path: string; classID: number; keys: { time: number; value: number }[] }[] {
  const out: { attribute: string; path: string; classID: number; keys: { time: number; value: number }[] }[] = []
  for (const block of text.split('  - serializedVersion: 2\n    curve:').slice(1)) {
    const attribute = /^\s{4}attribute: (\S+)/m.exec(block)?.[1]
    // 节点名可以带空格(Female staff 的 `head_take offence`),取整行
    const path = /^\s{4}path: (.*)$/m.exec(block)?.[1]?.trim() ?? ''
    const classID = Number(/^\s{4}classID: (\d+)/m.exec(block)?.[1] ?? 0)
    if (attribute === undefined || !attribute.startsWith(prefix)) continue
    const keys = [...block.matchAll(/time: (\S+)\n\s+value: (\S+)/g)].map((m) => ({ time: Number(m[1]), value: Number(m[2]) }))
    out.push({ attribute, path, classID, keys })
  }
  return out
}

function readBlendShapeCurves(text: string): { shape: string; path: string; keys: { time: number; value: number }[] }[] {
  return readFloatCurves(text, 'blendShape.').map((c) => ({ shape: c.attribute.slice('blendShape.'.length), path: c.path, keys: c.keys }))
}

/** prefab 里的 SkinnedMeshRenderer:挂在哪个物体、引用哪个 Mesh、骨骼 Transform 的 fileID 顺序 */
function readSkinnedRenderers(text: string): { name: string; meshGuid: string; materialGuid: string; bones: string[] }[] {
  const goName = new Map<string, string>()
  const docs = text.split(/^--- /m).slice(1)
  for (const doc of docs) {
    const head = /^!u!(\d+) &(\d+)/.exec(doc)
    if (head?.[1] === '1') goName.set(head[2]!, /m_Name: (.*)/.exec(doc)![1]!.trim())
  }
  const out: { name: string; meshGuid: string; materialGuid: string; bones: string[] }[] = []
  for (const doc of docs) {
    const head = /^!u!(\d+) &(\d+)/.exec(doc)
    if (head?.[1] !== '137') continue
    const go = /m_GameObject: \{fileID: (\d+)}/.exec(doc)![1]!
    const bonesBlock = /m_Bones:\n((?:  - \{fileID: \d+}\n)*)/.exec(doc)?.[1] ?? ''
    out.push({
      name: goName.get(go)!,
      meshGuid: /m_Mesh: \{fileID: 4300000, guid: ([0-9a-f]+)/.exec(doc)![1]!,
      materialGuid: /m_Materials:\n  - \{fileID: 2100000, guid: ([0-9a-f]+)/.exec(doc)![1]!,
      bones: [...bonesBlock.matchAll(/fileID: (\d+)/g)].map((m) => m[1]!),
    })
  }
  return out
}

const BLEND_OF_MODE: readonly (SpineBlend | null)[] = [null, 'additive', 'multiply', 'screen']

/**
 * 混合模式:逐个渲染器(SpriteRenderer / SkinnedMeshRenderer)查它的材质是不是它那个 slot 该用的 ——
 * normal 的 SpriteRenderer 挂管线的默认材质、SkinnedMeshRenderer 挂图集页的材质(不写混合因子);
 * 别的模式挂自带着色器的材质(被遮的 SkinnedMeshRenderer 在 URP 下用 AnimatorGoMaskedMesh),`_SrcBlend` / `_DstBlend`
 * 是 Spine 的因子,SkinnedMeshRenderer 的要带贴图、SpriteRenderer 的不带。返回每个 slot 查过的渲染器数
 */
function checkBlendMaterials(part: SkeletonPart, files: readonly UnityFile[], prefabPath: string, rp: RenderPipeline): { checked: Map<string, number>; runtime: Set<string>; shadersOf: Map<string, Set<string>> } {
  const text = (path: string) => files.find((f) => f.path === path)!.content as string
  const matOfGuid = new Map<string, string>()
  for (const f of files) if (f.path.endsWith('.mat.meta')) matOfGuid.set(/guid: (\w+)/.exec(f.content as string)![1]!, f.path.slice(0, -'.meta'.length))
  const docs = text(prefabPath).split(/^--- /m).slice(1)
  const goName = new Map<string, string>()
  for (const d of docs) if (d.startsWith('!u!1 ')) goName.set(/^!u!1 &(\d+)/.exec(d)![1]!, /m_Name: (.*)/.exec(d)![1]!.trim())
  const sanitize = (n: string) => n.replace(/[\\/:*?"<>|]/g, '_')
  const slotOfNode = (name: string) => part.slots.map((s, i) => ({ n: sanitize(s.name), i }))
    .filter(({ n }) => name === n || name.startsWith(`${n}__`) || name.startsWith(`${n}#`) || name.startsWith(`${n}@`) || name.startsWith(`${n}_`))
    .sort((x, y) => y.n.length - x.n.length)[0]?.i
  const checked = new Map<string, number>()
  /** 混合材质用到的着色器 → 它在 tools/unity/runtime/ 的文件名(产物的 runtime 必须带上) */
  const runtime = new Set<string>()
  /** slot 名 → 它的渲染器用到的着色器文件(info 里要报的就是这些) */
  const shadersOf = new Map<string, Set<string>>()
  for (const d of docs) {
    const cls = /^!u!(212|137) &/.exec(d)?.[1]
    if (cls === undefined) continue
    const go = goName.get(/m_GameObject: \{fileID: (\d+)}/.exec(d)![1]!)!
    const slot = slotOfNode(go)
    if (slot === undefined) continue
    const blend = BLEND_OF_MODE[part.slots[slot]!.blendMode] ?? null
    const matRef = /m_Materials:\n {2}- (\{[^}]*})/.exec(d)?.[1] ?? ''
    const label = `${go}(${cls === '212' ? 'SpriteRenderer' : 'SkinnedMeshRenderer'},${blend ?? 'normal'})`
    if (cls === '212' && blend === null) {
      expect(matRef, label).toBe(SPRITE_MATERIALS[rp])
    } else {
      const mat = matOfGuid.get(/guid: (\w+)/.exec(matRef)?.[1] ?? '')
      expect(mat, label).toBeDefined()
      const matText = text(mat!)
      const src = /_SrcBlend: (\d+)/.exec(matText)?.[1]
      const dst = /_DstBlend: (\d+)/.exec(matText)?.[1]
      const shader = /m_Shader: \{fileID: \d+, guid: (\w+)/.exec(matText)![1]
      const masked = /m_MaskInteraction: 1/.test(d) && rp === 'urp'
      if (blend === null) {
        expect([src, dst], label).toEqual([undefined, undefined])
      } else {
        expect([Number(src), Number(dst)], label).toEqual([BLEND_FACTORS[blend].src, BLEND_FACTORS[blend].dst])
        expect(shader, label).toBe(cls === '137' && masked ? MASKED_MESH_SHADER_GUID : BLEND_SHADER_GUIDS[rp])
        const file = cls === '137' && masked ? MASKED_MESH_SHADER_FILE : BLEND_SHADER_FILES[rp]
        runtime.add(file)
        shadersOf.set(part.slots[slot]!.name, (shadersOf.get(part.slots[slot]!.name) ?? new Set()).add(file))
        // SpriteRenderer 自己塞纹理,材质不带;SkinnedMeshRenderer 不会,材质必须带
        expect(/_MainTex:\n\s+m_Texture: \{fileID: (\d+)/.exec(matText)![1], label).toBe(cls === '137' ? '2800000' : '0')
      }
    }
    checked.set(part.slots[slot]!.name, (checked.get(part.slots[slot]!.name) ?? 0) + 1)
  }
  return { checked, runtime, shadersOf }
}

// ─── 用例 ────────────────────────────────────────────────────────────────────
//
// ⚠️ 样本一律在 beforeAll 里读,不能放在 describe 体里:skip 掉的 suite 收集用例时 describe 体照样执行,
// 样本不在(res/ 是 gitignore 掉的,worktree 里没有;MergeCooking2 等是本机的)就 ENOENT,整个文件「no tests」,
// 别的用例全被盖住。跳过的 suite 不跑 beforeAll。

function exportCat() {
  const part = loadPart(SKELETON)
  const atlas = parseAtlas(readFileSync(ATLAS, 'utf8'))
  const sources = new Map<string, Image>([['MX2_cat.png', decodePng(new Uint8Array(readFileSync(PAGE)))]])
  const result = exportToUnity(part, atlas, sources, { name: 'MX2_cat', pixelsPerUnit: 100, renderPipeline: 'urp' })

  const fileOf = (suffix: string): UnityFile =>
    result.files.find((f) => f.path.endsWith(suffix)) ?? (() => { throw new Error(`没产出 ${suffix}`) })()
  const textOf = (suffix: string) => fileOf(suffix).content as string
  return { part, atlas, sources, result, fileOf, textOf }
}

describe.skipIf(!hasAssets)('Spine → Unity 端到端', () => {
  let cat: ReturnType<typeof exportCat>
  beforeAll(() => {
    cat = exportCat()
  })

  it('产出一整套 Unity 资源,每个都带 .meta', () => {
    const { result } = cat
    const paths = result.files.map((f) => f.path).sort()
    expect(paths).toContain('MX2_cat.png')
    expect(paths).toContain('MX2_cat.prefab')
    expect(paths).toContain('MX2_cat.controller')
    expect(paths).toContain('MX2_cat@idle.anim')
    expect(paths).toContain('MX2_cat@swim.anim')
    for (const path of paths) {
      if (path.endsWith('.meta')) continue
      expect(paths).toContain(`${path}.meta`)
    }
  })

  it('每个 attachment 都有 sprite 或 Mesh 资产,没有漏图', () => {
    const { result, textOf } = cat
    const meta = readMeta(textOf('.png.meta'))
    // 3 个 region(bubble 共用)+ 15 个 mesh,region 去重后一共 16 个;
    // 其中 eyelid 有 deform,走 SkinnedMeshRenderer,是一个 .asset 而不是 sprite
    const meshAssets = result.files.filter((f) => f.path.endsWith('.asset')).map((f) => f.path)
    expect(meshAssets).toEqual(['MX2_cat@eyelid.asset'])
    expect(meta.sprites.length + meshAssets.length).toBe(16)
    for (const sprite of meta.sprites) {
      expect(sprite.rect.width).toBeGreaterThan(0)
      expect(sprite.rect.height).toBeGreaterThan(0)
    }
  })

  it('每个加权网格都有一个 SpriteSkin', () => {
    const { textOf } = cat
    const prefab = readPrefab(textOf('.prefab'))
    expect(prefab.skinCount).toBe(14)
  })

  it('权重归一化,骨骼下标不越界', () => {
    const { textOf } = cat
    const meta = readMeta(textOf('.png.meta'))
    for (const sprite of meta.sprites) {
      if (sprite.weights.length === 0) continue
      expect(sprite.weights.length).toBe(sprite.vertices.length)
      for (const w of sprite.weights) {
        // Unity 在权重和小于 0.999 时会警告
        expect(w.weight.reduce((n, v) => n + v, 0)).toBeCloseTo(1, 3)
        // 没有骨骼的 sprite(region、不加权网格)里权重只是占位 —— 它不挂
        // SpriteSkin,这些数值不参与任何计算,骨骼下标无从校验
        if (sprite.bones.length === 0) continue
        for (let i = 0; i < 4; i++) {
          if (w.weight[i]! > 0) expect(w.bone[i]!).toBeLessThan(sprite.bones.length)
        }
      }
    }
  })

  /**
   * ⚠️ **一个 sprite 的 vertices / indices 为空,会把它后面所有 sprite 的
   * 网格数据一起带塌。** 实测:16 个 sprite 里空的那个(region attachment)排第 3,
   * 结果第 1、2 个正常拿到自定义网格,第 3 个之后全被 Unity 用 alpha 轮廓重新生成,
   * 连带 12 个 SpriteSkin 报 InvalidBoneWeights。
   *
   * 所以 region 也要写一个铺满矩形的四顶点网格。
   */
  it('⭐ 没有任何 sprite 的顶点为空(空的会连累后面所有 sprite)', () => {
    const { textOf } = cat
    const text = textOf('.png.meta')
    // sprite 条目缩进 6 空格;缩进 4 空格的那条是「单图模式」的默认块,在最后,无害
    expect(text).not.toMatch(/^ {6}vertices: \[]$/m)
    expect(text).not.toMatch(/^ {6}indices: *$/m)

    const meta = readMeta(text)
    for (const sprite of meta.sprites) {
      expect(sprite.vertices.length, `${sprite.name} 顶点为空`).toBeGreaterThanOrEqual(3)
      expect(sprite.triangles.length, `${sprite.name} 没有三角形`).toBeGreaterThanOrEqual(3)
    }
  })

  /**
   * ⚠️ **有顶点就必须有等量的 weights,哪怕这个 sprite 没有骨骼。**
   * Unity 的加载器只要 `m_Vertices` 非空就无条件读 `m_Weights[0]`,空数组直接 NRE,
   * 而抛出来的异常会中断整个 sprite 循环 —— **排在后面的 sprite 全部拿不到网格**。
   * 实测:不加权的 `eyelid` 排第 4,它一抛,#4~#16 全废。
   */
  it('⭐ 每个有顶点的 sprite 都有等量 weights(空数组会让 Unity 抛异常中断)', () => {
    const { textOf } = cat
    const meta = readMeta(textOf('.png.meta'))
    for (const sprite of meta.sprites) {
      if (sprite.vertices.length === 0) continue
      expect(sprite.weights.length, `${sprite.name} 权重条数`).toBe(sprite.vertices.length)
    }
  })

  it('三角形下标不越界', () => {
    const { textOf } = cat
    const meta = readMeta(textOf('.png.meta'))
    for (const sprite of meta.sprites) {
      expect(sprite.triangles.length % 3).toBe(0)
      for (const index of sprite.triangles) expect(index).toBeLessThan(sprite.vertices.length)
    }
  })

  /**
   * 这条是整个 Unity 导出的**总验收**:
   * 按 Unity 的规则把产物算一遍,顶点必须落在 Spine 算出来的同一个位置。
   */
  it('Unity 按自己的规则导入后,顶点与 Spine 的求值一致(亚像素)', () => {
    const { part, textOf } = cat
    const meta = readMeta(textOf('.png.meta'))
    const prefab = readPrefab(textOf('.prefab'))
    const pose = setupPose(part.bones)
    const cache = new Map<string, Affine>()

    let worst = 0
    let worstAt = ''
    let checked = 0

    for (const skin of part.skins) {
      for (const entry of skin.slots) {
        for (const attachment of entry.attachments) {
          if (attachment.type !== 'mesh') continue
          const verts = attachment.data['vertices'] as {
            weighted: boolean
            weights: { bone: number; x: number; y: number; weight: number }[][]
          }
          if (!verts.weighted) continue

          const sprite = meta.sprites.find((s) => s.name === attachment.name)
          expect(sprite, `没找到 ${attachment.name} 的 sprite`).toBeDefined()

          const pivotX = sprite!.rect.width * sprite!.pivot.x
          const pivotY = sprite!.rect.height * sprite!.pivot.y
          const ppu = meta.pixelsPerUnit

          verts.weights.forEach((influences, i) => {
            // Spine 自己算:绑定姿势下顶点的骨架空间位置,换成 Unity 世界单位
            let sx = 0
            let sy = 0
            for (const w of influences) {
              const p = apply(pose[w.bone]!, w.x, w.y)
              sx += (p.x * w.weight) / 100
              sy += (p.y * w.weight) / 100
            }

            // Unity 算:Σ 权重 ×(场景骨骼世界矩阵 · 绑定姿势逆 · 顶点)
            const vx = (sprite!.vertices[i]!.x - pivotX) / ppu
            const vy = (sprite!.vertices[i]!.y - pivotY) / ppu
            let ux = 0
            let uy = 0
            for (let j = 0; j < 4; j++) {
              const weight = sprite!.weights[i]!.weight[j]!
              if (weight === 0) continue
              const bone = sprite!.bones[sprite!.weights[i]!.bone[j]!]!
              const bx = vx - (bone.x - pivotX) / ppu
              const by = vy - (bone.y - pivotY) / ppu
              const cos = Math.cos(-DEG * bone.rotation)
              const sin = Math.sin(-DEG * bone.rotation)
              const local = { x: cos * bx - sin * by, y: sin * bx + cos * by }
              const world = apply(worldOf(prefab, prefab.byName.get(bone.name)!, cache), local.x, local.y)
              ux += world.x * weight
              uy += world.y * weight
            }

            checked++
            // 换回像素来看误差
            const off = Math.hypot(ux - sx, uy - sy) * 100
            if (off > worst) {
              worst = off
              worstAt = `${attachment.name} 第 ${i} 个顶点`
            }
          })
        }
      }
    }

    expect(checked).toBeGreaterThan(300)
    expect(worst, `最大偏差在 ${worstAt}`).toBeLessThan(1)
  })

  /**
   * 不加权的网格走的是另一条路:没有 SpriteSkin,靠节点自己的变换摆位,
   * 拟合出的平移进 pivot、旋转由节点反着转回来。这条路错了只有那几张图会歪。
   */
  it('不加权网格:节点变换 + pivot 摆位后与 Spine 一致', () => {
    const { part, result, textOf } = cat
    const meta = readMeta(textOf('.png.meta'))
    const prefab = readPrefab(textOf('.prefab'))
    const pose = setupPose(part.bones)
    const cache = new Map<string, Affine>()
    let checked = 0
    let skinnedUnweighted = 0

    for (const skin of part.skins) {
      for (const entry of skin.slots) {
        for (const attachment of entry.attachments) {
          if (attachment.type !== 'mesh') continue
          const verts = attachment.data['vertices'] as { weighted: boolean; positions: number[] }
          if (verts.weighted) continue
          // 走 SkinnedMeshRenderer 的没有 sprite,另有专门的用例
          if (result.files.some((f) => f.path === `MX2_cat@${attachment.name}.asset`)) {
            skinnedUnweighted++
            continue
          }

          const sprite = meta.sprites.find((s) => s.name === attachment.name)!
          const slot = part.slots[entry.slot]!
          const slotBone = pose[slot.bone]!
          // 不加权网格的节点是 slot 骨骼的子物体,名字是 slot 名
          const node = worldOf(
            prefab,
            childNamed(
              prefab,
              prefab.byName.get(part.bones[slot.bone]!.name)!,
              attachmentNodeName(slot.name, attachment.key),
            ),
            cache,
          )
          const pivotX = sprite.rect.width * sprite.pivot.x
          const pivotY = sprite.rect.height * sprite.pivot.y

          sprite.vertices.forEach((v, i) => {
            const spine = apply(slotBone, verts.positions[i * 2]!, verts.positions[i * 2 + 1]!)
            const unity = apply(node, (v.x - pivotX) / meta.pixelsPerUnit, (v.y - pivotY) / meta.pixelsPerUnit)
            expect(Math.hypot(unity.x - spine.x / 100, unity.y - spine.y / 100) * 100).toBeLessThan(1)
            checked++
          })
        }
      }
    }
    // MX2_cat 唯一的不加权网格 eyelid 有 deform,走了 SkinnedMeshRenderer —— 这里就没得查,由专门的用例覆盖
    expect(checked + skinnedUnweighted).toBeGreaterThan(0)
  })

  /**
   * region attachment 的四角。Spine 的 `RegionAttachment.UpdateRegion` 把裁剪
   * (offset / originalWidth)算进了四角偏移;我们这边是靠 pivot 加节点缩放表达的,
   * 两条路必须落在同一个地方。
   */
  it('region attachment:四角与 Spine 的 UpdateRegion 一致', () => {
    const { part, atlas, textOf } = cat
    const meta = readMeta(textOf('.png.meta'))
    const prefab = readPrefab(textOf('.prefab'))
    const pose = setupPose(part.bones)
    const cache = new Map<string, Affine>()
    let checked = 0

    for (const skin of part.skins) {
      for (const entry of skin.slots) {
        for (const attachment of entry.attachments) {
          if (attachment.type !== 'region') continue
          const data = attachment.data as Record<string, number>
          const region = atlas.regions.get(attachment.name)!
          const sprite = meta.sprites.find((s) => s.name === attachment.name)!
          const slot = part.slots[entry.slot]!
          const node = worldOf(
            prefab,
            childNamed(
              prefab,
              prefab.byName.get(part.bones[slot.bone]!.name)!,
              attachmentNodeName(slot.name, attachment.key),
            ),
            cache,
          )
          const bone = pose[slot.bone]!

          // Spine 侧:UpdateRegion 的 localX / localY / localX2 / localY2
          const w = data['width']!
          const h = data['height']!
          const localX = (-w / 2 + (region.offsetX / region.originalWidth) * w) * data['scaleX']!
          const localY = (-h / 2 + (region.offsetY / region.originalHeight) * h) * data['scaleY']!
          const localX2 =
            (w / 2 - ((region.originalWidth - region.offsetX - region.width) / region.originalWidth) * w) * data['scaleX']!
          const localY2 =
            (h / 2 - ((region.originalHeight - region.offsetY - region.height) / region.originalHeight) * h) * data['scaleY']!

          const cos = Math.cos(DEG * data['rotation']!)
          const sin = Math.sin(DEG * data['rotation']!)
          const corner = (lx: number, ly: number) =>
            apply(bone, lx * cos - ly * sin + data['x']!, ly * cos + lx * sin + data['y']!)

          // Unity 侧:sprite 矩形的四角,减 pivot、除 ppu,再走节点的世界变换
          const pivotX = sprite.rect.width * sprite.pivot.x
          const pivotY = sprite.rect.height * sprite.pivot.y
          const unityCorner = (rx: number, ry: number) =>
            apply(node, (rx - pivotX) / meta.pixelsPerUnit, (ry - pivotY) / meta.pixelsPerUnit)

          const pairs: [readonly [number, number], readonly [number, number]][] = [
            [[localX, localY], [0, 0]],
            [[localX2, localY], [sprite.rect.width, 0]],
            [[localX, localY2], [0, sprite.rect.height]],
            [[localX2, localY2], [sprite.rect.width, sprite.rect.height]],
          ]
          for (const [[lx, ly], [rx, ry]] of pairs) {
            const spine = corner(lx, ly)
            const unity = unityCorner(rx, ry)
            expect(Math.hypot(unity.x - spine.x / 100, unity.y - spine.y / 100) * 100).toBeLessThan(1)
            checked++
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  /**
   * 走 SkinnedMeshRenderer 的网格(MX2_cat 里是有 deform 的 eyelid)。
   *
   * 把写出来的 Mesh 资产、prefab、`.anim` 全部读回来,照 Unity 自己的规则算:
   * ```
   * 顶点 = 网格顶点 + Σ 权重ₖ/100 × 形变目标ₖ 的增量        ← 加完再蒙皮(实测)
   * 世界 = Σ wᵢ × 骨骼ᵢ世界矩阵 · 绑定矩阵ᵢ · 顶点
   * ```
   * 权重取 `.anim` 里 blendShape 曲线在关键帧时刻的键值,再与 Spine 的 deform 求值比对。
   */
  it('⭐ SkinnedMeshRenderer:按 Unity 的规则蒙皮 + Blend Shape 后,顶点与 Spine 的 deform 一致(关键帧时刻)', () => {
    const { part, textOf } = cat
    const renderers = readSkinnedRenderers(textOf('.prefab'))
    expect(renderers.map((r) => r.name)).toEqual(['eyelid'])
    const smr = renderers[0]!
    // 引用得对:Mesh 资产的 .meta 带这个 guid,材质引用图集页
    expect(textOf('@eyelid.asset.meta')).toContain(`guid: ${smr.meshGuid}`)
    expect(textOf('.mat.meta')).toContain(`guid: ${smr.materialGuid}`)
    expect(textOf('.mat')).toContain(`_MainTex:\n        m_Texture: {fileID: 2800000, guid: ${/guid: ([0-9a-f]+)/.exec(textOf('.png.meta'))![1]}`)

    const mesh = parseMesh(textOf('@eyelid.asset'))
    const prefab = readPrefab(textOf('.prefab'))
    const boneNames = smr.bones.map((id) => prefab.nameOf.get(id)!)
    const boneIndices = boneNames.map((n) => part.bones.findIndex((b) => b.name === n))
    expect(boneIndices.length).toBe(mesh.bindposes.length)
    expect(boneIndices.every((i) => i >= 0)).toBe(true)

    let found: { slot: number; positions: number[] } | null = null
    for (const skin of part.skins) {
      for (const entry of skin.slots) {
        for (const attachment of entry.attachments) {
          if (attachment.name !== 'eyelid') continue
          const verts = attachment.data['vertices'] as { weighted: boolean; positions: number[] }
          expect(verts.weighted).toBe(false)
          found = { slot: entry.slot, positions: verts.positions }
        }
      }
    }
    expect(found).not.toBeNull()
    const { slot, positions } = found!
    expect(mesh.vertexCount).toBe(positions.length / 2)
    const slotBone = part.slots[slot]!.bone
    expect(boneIndices).toEqual([slotBone])
    // 绑定矩阵 · 骨骼绑定时刻的世界矩阵 = 单位:顶点在 setup 下原样落回
    const setupUnits = toUnits(poseAt(part, part.animations[0]!, -1)[slotBone]!)
    for (let j = 0; j < mesh.vertexCount; j++) {
      const p = mesh.positions[j]!
      const local = applyPoint(mesh.bindposes[0]!, p.x, p.y)
      const back = applyPoint(setupUnits, local.x, local.y)
      const spine = applyPoint(poseAt(part, part.animations[0]!, -1)[slotBone]!, positions[j * 2]!, positions[j * 2 + 1]!)
      expect(Math.hypot(back.x * 100 - spine.x, back.y * 100 - spine.y)).toBeLessThan(0.05)
    }

    let checked = 0
    let keysWithShape = 0
    for (const anim of part.animations) {
      const curves = readBlendShapeCurves(textOf(`@${anim.name}.anim`)).filter((c) => c.path === 'eyelid')
      for (const t of anim.timelines) {
        if (t.kind !== 'deform' || t.owner !== slot) continue
        const d = t.frames[0] as unknown as { attachment: string; frames: Record<string, unknown>[] }
        if (d.attachment !== 'eyelid') continue
        for (const frame of d.frames) {
          const time = frame['time'] as number
          const offsets = new Array<number>(positions.length).fill(0)
          const vs = (frame['vertices'] as number[] | undefined) ?? []
          const start = Number(frame['start'] ?? 0)
          vs.forEach((v, i) => (offsets[start + i] = v))

          // 关键帧时刻,曲线正好落在键上:该帧的目标 100,相邻目标 0,其余没有键
          const weights = new Map<string, number>()
          for (const c of curves) {
            const k = c.keys.find((kk) => Math.abs(kk.time - time) < 1e-6)
            if (k !== undefined) weights.set(c.shape, k.value)
          }
          const active = [...weights.values()].filter((v) => v > 1e-6)
          const deformed = offsets.some((o) => Math.abs(o) > 1e-9)
          expect(active).toEqual(deformed ? [100] : [])
          if (deformed) keysWithShape++

          const spinePose = poseAt(part, anim, time)[slotBone]!
          const unityPose = toUnits(poseAt(part, anim, time, { unityCompatible: true })[slotBone]!)
          for (let j = 0; j < mesh.vertexCount; j++) {
            const spine = applyPoint(spinePose, positions[j * 2]! + offsets[j * 2]!, positions[j * 2 + 1]! + offsets[j * 2 + 1]!)
            let vx = mesh.positions[j]!.x
            let vy = mesh.positions[j]!.y
            for (const s of mesh.blendShapes) {
              const w = (weights.get(s.name) ?? 0) / 100
              if (w === 0) continue
              const delta = s.deltas.find((dd) => dd.index === j)
              if (delta !== undefined) {
                vx += w * delta.x
                vy += w * delta.y
              }
            }
            const local = applyPoint(mesh.bindposes[0]!, vx, vy)
            const world = applyPoint(unityPose, local.x, local.y)
            expect(Math.hypot(world.x * 100 - spine.x, world.y * 100 - spine.y)).toBeLessThan(0.5)
            checked++
          }
        }
      }
    }
    expect(keysWithShape).toBeGreaterThan(0)
    expect(checked).toBeGreaterThan(100)
    expect(mesh.blendShapes.length).toBe(keysWithShape)
  })

  /**
   * setup pose 的显隐:一个 slot 下只有 `attachmentName` 那一个亮着,其余灭。
   *
   * 之前所有挂图节点都是 `m_IsActive: 1` —— 没有 attachment 时间轴的动画里,
   * 表情变体会全部叠在一起(blackrichwoman 的 `stand` 里五套眼睛同时出现)。
   */
  /**
   * 两个显隐开关各管一维:渲染器 m_Enabled 是换图(setup pose 只亮 attachmentName 那一个,
   * attachment 时间轴驱动它),GameObject m_IsActive 是皮肤(单皮肤骨架全亮)。
   */
  it('⭐ 挂图节点的初始显隐按 setup pose:同一 slot 只亮一个(渲染器 m_Enabled),皮肤那一维全亮', () => {
    const { part, result, textOf } = cat
    const prefab = readPrefab(textOf('.prefab'))
    // 期望:每个可渲染 attachment 一个节点,key ≠ slot.attachmentName 的渲染器必须是灭的
    const expected = new Map<string, boolean>()
    for (const skin of part.skins) {
      for (const entry of skin.slots) {
        const slot = part.slots[entry.slot]!
        for (const a of entry.attachments) {
          if (a.type !== 'region' && a.type !== 'mesh') continue
          expected.set(attachmentNodeName(slot.name, a.key), a.key === slot.attachmentName)
        }
      }
    }
    const disabledExpected = [...expected.values()].filter((v) => !v).length
    expect(disabledExpected).toBeGreaterThan(0) // MX2_cat 有表情变体,否则这条用例没意义

    let disabledFound = 0
    for (const [id, enabled] of prefab.enabledOf) {
      const name = prefab.nameOf.get(id)!
      if (!enabled) {
        disabledFound++
        expect(expected.get(name)).toBe(false)
      }
    }
    expect(disabledFound).toBe(disabledExpected)
    // 只有一套皮肤:GameObject 全部激活,没有皮肤层,贴图也只有一张
    expect([...prefab.activeOf.values()].every((a) => a)).toBe(true)
    expect(result.files.some((f) => f.path.includes('@skin@'))).toBe(false)
    expect(result.files.filter((f) => f.path.endsWith('.png')).map((f) => f.path)).toEqual(['MX2_cat.png'])
    expect(textOf('.controller')).not.toContain('m_Name: Skin')

    // 换图时间轴打在渲染器的 m_Enabled 上,不碰 m_IsActive
    const anims = result.files.filter((f) => f.path.endsWith('.anim')).map((f) => f.content as string)
    expect(anims.some((a) => a.includes('attribute: m_Enabled'))).toBe(true)
    expect(anims.some((a) => a.includes('attribute: m_IsActive'))).toBe(false)
  })

  /**
   * 逐帧绘制顺序 → 每个挪过位的 slot 一条 m_SortingOrder 阶梯曲线。
   * 关键帧时刻的值 = 按 Spine 规则铺出的完整顺序里该 slot 的层号;没有 drawOrder 的动画写 setup 值。
   */
  it('⭐ 逐帧绘制顺序:m_SortingOrder 曲线在每个关键帧上等于 Spine 铺出的层号', () => {
    const { part, textOf } = cat
    const affected = new Set<number>()
    for (const anim of part.animations) {
      for (const t of anim.timelines) {
        if (t.kind !== 'drawOrder') continue
        for (const f of t.frames) {
          layerOfSlot(drawOrderOf(part.slots.length, f['offsets'] as { slot: number; offset: number }[])).forEach((l, s) => {
            if (l !== s) affected.add(s)
          })
        }
      }
    }
    expect(affected.size).toBeGreaterThan(0) // MX2_cat 的 swim 有 drawOrder

    let checked = 0
    for (const anim of part.animations) {
      const curves = readFloatCurves(textOf(`@${anim.name}.anim`), 'm_SortingOrder')
      const timeline = anim.timelines.find((t) => t.kind === 'drawOrder')
      for (const slot of affected) {
        const slotName = part.slots[slot]!.name
        const mine = curves.filter((c) => c.path.split('/').pop()!.startsWith(slotName))
        expect(mine.length).toBeGreaterThan(0)
        for (const c of mine) {
          expect([212, 137]).toContain(c.classID)
          // 0 处一定有键:setup 顺序
          expect(c.keys[0]!.time).toBe(0)
          if (timeline === undefined) {
            expect(c.keys).toEqual([{ time: 0, value: slot }])
            continue
          }
          for (const f of timeline.frames) {
            const time = f['time'] as number
            const expected = layerOfSlot(drawOrderOf(part.slots.length, f['offsets'] as { slot: number; offset: number }[]))[slot]!
            const k = c.keys.find((kk) => Math.abs(kk.time - time) < 1e-6)
            expect(k?.value).toBe(expected)
            checked++
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  /**
   * Spine 导出的图集是预乘 alpha(MX2_cat 也是),Unity 的 sprite 材质要直通 alpha。
   * 烘焙后的图必须已经还原:半透明像素里要有 RGB 大于 alpha 的。
   */
  it('⭐ 预乘 alpha 的图集烘焙后是直通 alpha', () => {
    const { sources, result, fileOf } = cat
    const source = sources.get('MX2_cat.png')!
    let semi = 0
    let over = 0
    for (let i = 0; i < source.data.length; i += 4) {
      const a = source.data[i + 3]!
      if (a === 0 || a === 255) continue
      semi++
      if (Math.max(source.data[i]!, source.data[i + 1]!, source.data[i + 2]!) > a + 2) over++
    }
    expect(semi).toBeGreaterThan(1000)
    expect(over).toBe(0) // 源图确实是预乘的

    const baked = decodePng(fileOf('.png').content as Uint8Array)
    let bakedOver = 0
    for (let i = 0; i < baked.data.length; i += 4) {
      const a = baked.data[i + 3]!
      if (a === 0 || a === 255) continue
      if (Math.max(baked.data[i]!, baked.data[i + 1]!, baked.data[i + 2]!) > a + 2) bakedOver++
    }
    expect(bakedOver).toBeGreaterThan(100)
    expect(result.issues.some((i) => i.level === 'info' && i.message.includes('预乘'))).toBe(true)
  })

  it('有损的地方都报出来了,不静默', () => {
    const { result } = cat
    const kinds = result.issues.map((i) => `${i.level}:${i.path}`)
    // deform 转成 Blend Shape、逐帧绘制顺序转成 m_SortingOrder 曲线,都不再是 loss
    expect(kinds.some((k) => k.startsWith('loss:') && k.includes('deform'))).toBe(false)
    expect(kinds).toContain('info:skinnedMesh')
    expect(kinds.some((k) => k.startsWith('loss:') && k.includes('drawOrder'))).toBe(false)
    // 网格绑定姿势现在是逐骨骼解出来的,不该再有「对不齐」这类近似
    expect(result.issues.filter((i) => i.level === 'approximated').length).toBeLessThan(3)
  })

  /**
   * 同一份动画的 3.8 与 4.1 导出,转出来的缓动应当一样。
   *
   * ⚠️ 3.8 的贝塞尔控制点是归一化的百分比,4.x 是绝对时间/取值。当成同一种处理时,
   * 3.8 的 `cx` 永远在 [0,1],减去段起始时间往往是负数,于是被当成
   * 「控制点贴在端点上」退化成线性 —— 46 条时间轴,而 4.1 是 0 条。
   * **这个数字的反常是唯一的报警信号**,曲线本身错了是看不出来的。
   */
  it('⭐ 3.8 输入不会退化成线性(两版控制点的坐标系不同)', () => {
    const skel38 = 'res/spine/3.8/MX2_cat.skel.bytes'
    const atlas38 = 'res/spine/3.8/MX2_cat.atlas.txt'
    const page38 = 'res/spine/3.8/MX2_cat.png'
    if (![skel38, atlas38, page38].every(existsSync)) return

    const part38 = loadPart(skel38)
    const out = exportToUnity(
      part38,
      parseAtlas(readFileSync(atlas38, 'utf8')),
      new Map([['MX2_cat.png', decodePng(new Uint8Array(readFileSync(page38)))]]),
      { name: 'MX2_cat', pixelsPerUnit: 100, renderPipeline: 'urp' },
    )
    const degraded = out.issues.filter((i) => i.message.includes('退化为线性'))
    expect(degraded).toEqual([])
  })

  it('⭐ 混合模式:每个渲染器挂它那个 slot 该用的材质,因子是 Spine 的;没有 loss,运行时带上着色器(URP / 内置)', () => {
    const { part, atlas, sources, result } = cat
    expect(part.slots.every((s) => s.blendMode === 0)).toBe(true)
    // 全是 normal:不写混合材质、不带混合着色器
    expect(result.files.some((f) => /@(additive|multiply|screen)\.mat$/.test(f.path))).toBe(false)
    expect(result.runtime.some((r) => r.startsWith('AnimatorGoBlend'))).toBe(false)
    // slot 轮流改成 normal / additive / multiply / screen —— SpriteRenderer 和 SkinnedMeshRenderer 都轮得到
    const blended = { ...part, slots: part.slots.map((s, i) => ({ ...s, blendMode: i % 4 })) }
    for (const rp of ['urp', 'builtin'] as const) {
      const out = exportToUnity(blended, atlas, sources, { name: 'MX2_cat', pixelsPerUnit: 100, renderPipeline: rp, skipImages: true })
      const { checked, runtime } = checkBlendMaterials(blended, out.files, 'MX2_cat.prefab', rp)
      for (const r of runtime) expect(out.runtime).toContain(r)
      const prefab = out.files.find((f) => f.path === 'MX2_cat.prefab')!.content as string
      expect(prefab.split('!u!137 ').length - 1, '样本里要有 SkinnedMeshRenderer').toBeGreaterThan(0)
      for (const mode of [1, 2, 3]) {
        const slots = blended.slots.filter((s) => s.blendMode === mode && checked.has(s.name))
        expect(slots.length, `${rp} ${BLEND_OF_MODE[mode]}`).toBeGreaterThan(0)
        for (const s of slots) {
          const issue = out.issues.find((i) => i.path === `slot.${s.name}`)
          expect(issue?.level, s.name).toBe('info')
          expect(issue!.message).toContain(BLEND_OF_MODE[mode])
        }
      }
      expect(out.issues.some((i) => i.level === 'loss' && i.path.startsWith('slot.'))).toBe(false)
      expect(runtime).toContain(BLEND_SHADER_FILES[rp])
    }
  })

  it('两次导出逐字节相同 —— 否则 Unity 里的引用会断', () => {
    const { part, atlas, sources, result } = cat
    const again = exportToUnity(part, atlas, sources, { name: 'MX2_cat', pixelsPerUnit: 100, renderPipeline: 'urp' })
    expect(again.files.length).toBe(result.files.length)
    again.files.forEach((file, i) => {
      const first = result.files[i]!
      expect(file.path).toBe(first.path)
      if (typeof file.content === 'string') expect(file.content).toBe(first.content)
      else expect([...file.content]).toEqual([...(first.content as Uint8Array)])
    })
  })

  /**
   * 同一属性的重复时间轴(3.8 很常见)只取最后一条 —— Spine 播放时后一条本来就整条盖掉前一条。
   * 两条都写的话 deform 的 Blend Shape 会叠成两倍:实测 MergeCooking2 的 Juicer,`work` 里
   * 5 个网格各有 `work_0` 与 `work_0_2` 两个目标同时满权重。
   */
  it('⭐ 重复的 deform 时间轴不会叠成两倍 Blend Shape:产物与没有重复时逐字节相同,并报 approximated', () => {
    const { part, atlas, sources, result } = cat
    let inserted = 0
    const withDuplicates = {
      ...part,
      animations: part.animations.map((a) => {
        const d = a.timelines.find((t) => t.kind === 'deform')
        if (d === undefined) return a
        // 前面插一条同属性、内容不同(顶点偏移 ×3)的时间轴
        const wrapper = d.frames[0] as { frames: Record<string, unknown>[] }
        const frames = wrapper.frames.map((f) => ({ ...f, vertices: (f['vertices'] as number[]).map((v) => v * 3) }))
        inserted++
        return { ...a, timelines: [{ ...d, frames: [{ ...wrapper, frames }] }, ...a.timelines] }
      }),
    }
    expect(inserted).toBeGreaterThan(0)

    const out = exportToUnity(withDuplicates, atlas, sources, { name: 'MX2_cat', pixelsPerUnit: 100, renderPipeline: 'urp' })
    expect(out.files.map((f) => f.path)).toEqual(result.files.map((f) => f.path))
    out.files.forEach((file, i) => {
      const first = result.files[i]!
      if (typeof file.content === 'string') expect(file.content, file.path).toBe(first.content)
      else expect([...file.content], file.path).toEqual([...(first.content as Uint8Array)])
    })
    const reported = out.issues.filter((i) => i.level === 'approximated' && i.message.includes('只保留最后一条'))
    expect(reported).toHaveLength(inserted)
    expect(reported[0]!.path).toMatch(/deform\[eyelid\//)
  })
})

// ─── 皮肤:MergeCooking2 的本地样本(不在库里,存在才跑)─────────────────────────

const MC2_BRW = 'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Spine/NewSpine/Customer11/blackrichwoman.skel.bytes'

/**
 * blackrichwoman 有 default + 5 套换装皮肤(3rd_anniversary / Christmas_day / Pirate / Valentines_day / WestCowboy)。
 * Spine 一次只有一套生效;之前全部导出,海盗帽上叠着生日帽和圣诞围巾。
 */
function loadBrw() {
  const dir = MC2_BRW.slice(0, MC2_BRW.lastIndexOf('/'))
  const part = loadPart(MC2_BRW)
  const atlas = parseAtlas(readFileSync(`${dir}/blackrichwoman.atlas.txt`, 'utf8'))
  const sources = new Map<string, Image>()
  for (const page of atlas.pages) sources.set(page.name, decodePng(new Uint8Array(readFileSync(`${dir}/${page.name}`))))
  return { part, atlas, sources }
}

describe.skipIf(!existsSync(MC2_BRW))('皮肤:全部导进一个 prefab,皮肤层切(MergeCooking2 本地样本)', () => {
  let brw: ReturnType<typeof loadBrw>
  beforeAll(() => {
    brw = loadBrw()
  })

  const textIn = (result: ReturnType<typeof exportToUnity>, suffix: string) =>
    result.files.find((f) => f.path.endsWith(suffix))!.content as string
  const prefabOf = (result: ReturnType<typeof exportToUnity>) => readPrefab(textIn(result, '.prefab'))
  const isOn = (prefab: PrefabBack, name: string) => prefab.activeOf.get(prefab.byName.get(name)!)
  const isEnabled = (prefab: PrefabBack, name: string) => prefab.enabledOf.get(prefab.byName.get(name)!)

  // 6 套皮肤:default(本体)+ 5 套换装。具名皮肤的节点带 @皮肤名;同一个 slot 的围巾在三套皮肤里各一个节点
  const PIRATE_HAT = 'Pirate_hat@Pirate'
  const PARTY_HAT = '3rd_anniversary_mz1__3rd_anniversary@3rd_anniversary'
  const SCARVES = ['WestCowboy_scarf@Christmas_day', 'WestCowboy_scarf@Valentines_day', 'WestCowboy_scarf@WestCowboy']

  it('默认初始:所有皮肤的节点都在,只有默认皮肤的亮;表情变体靠渲染器 m_Enabled 灭', () => {
    const { part, atlas, sources } = brw
    const result = exportToUnity(part, atlas, sources, { name: 'brw', pixelsPerUnit: 100, renderPipeline: 'urp' })
    const prefab = prefabOf(result)
    const all = [...prefab.nameOf.values()]
    for (const costume of [PIRATE_HAT, PARTY_HAT, ...SCARVES]) {
      expect(all).toContain(costume)
      expect(isOn(prefab, costume)).toBe(false)
    }
    // 皮肤那一维:默认皮肤全亮(连表情变体也亮,它们靠换图那一维灭)
    expect(isOn(prefab, 'eye')).toBe(true)
    expect(isOn(prefab, 'eye__eye4')).toBe(true)
    expect(isEnabled(prefab, 'eye')).toBe(true)
    expect(isEnabled(prefab, 'eye__eye4')).toBe(false)
    expect(isEnabled(prefab, 'mouth__mouth1')).toBe(true) // slot mouth 的 setup 是 mouth1
    expect(isEnabled(prefab, 'mouth__mouth2')).toBe(false)

    // 皮肤层:6 条静态 clip,controller 多一层,默认 state 是 default
    const skinClips = result.files.filter((f) => f.path.includes('@skin@') && f.path.endsWith('.anim')).map((f) => f.path)
    expect(skinClips.sort()).toEqual(
      ['3rd_anniversary', 'Christmas_day', 'Pirate', 'Valentines_day', 'WestCowboy', 'default'].map((s) => `brw@skin@${s}.anim`).sort(),
    )
    const controller = textIn(result, '.controller')
    expect(controller).toContain('m_Name: Skin')
    expect(defaultStateOf(controller, 'Skin')).toBe('default')
    expect(defaultStateOf(controller, 'Base Layer')).toBe('brw@angry')

    // 皮肤 clip 只写 m_IsActive:Pirate 的 clip 亮海盗帽、灭其他皮肤的件、默认皮肤的件保持亮
    const pirate = curveMap(textIn(result, '@skin@Pirate.anim'), 'm_IsActive')
    const at = (path: string) => pirate.get(path)![0]!.value
    expect(at(PIRATE_HAT)).toBe(1)
    expect(at(PARTY_HAT)).toBe(0)
    for (const s of SCARVES) expect(at(s)).toBe(0)
    expect(at('head')).toBe(1)
    expect(curveMap(textIn(result, '@skin@Pirate.anim'), 'm_Enabled').size).toBe(0)

    // 动画 clip 只动渲染器 m_Enabled,不碰 m_IsActive —— 三条围巾共用同一条曲线,由皮肤层决定谁真的显示
    const angry = textIn(result, '@angry.anim')
    expect(curveMap(angry, 'm_IsActive').size).toBe(0)
    expect(curveMap(angry, 'm_Enabled').has('eye__eye4')).toBe(true)

    expect(result.issues.find((i) => i.path === 'skin')?.message).toContain('animator.Play')

    // 贴图按皮肤拆:本体一张,每套具名皮肤各一张;海盗帽只在海盗那张里
    const pngs = result.files.filter((f) => f.path.endsWith('.png')).map((f) => f.path).sort()
    expect(pngs).toEqual(
      ['brw.png', ...['3rd_anniversary', 'Christmas_day', 'Pirate', 'Valentines_day', 'WestCowboy'].map((s) => `brw@skin@${s}.png`)].sort(),
    )
    // 牛仔帽是 region → 牛仔那张贴图的 sprite 表里有它,本体那张没有
    expect(textIn(result, 'brw@skin@WestCowboy.png.meta')).toContain('name: WestCowboy-hat')
    expect(textIn(result, 'brw.png.meta')).not.toContain('name: WestCowboy-hat')
    expect(textIn(result, 'brw.png.meta')).toContain('name: hair-b')
    // 海盗三件都走 SkinnedMeshRenderer(非刚性),它们的材质引用的是海盗那张贴图
    const pirateGuid = /guid: ([0-9a-f]+)/.exec(textIn(result, 'brw@skin@Pirate.png.meta'))![1]!
    expect(textIn(result, 'brw@skin@Pirate.mat')).toContain(`m_Texture: {fileID: 2800000, guid: ${pirateGuid}`)
    const pirateMatGuid = /guid: ([0-9a-f]+)/.exec(textIn(result, 'brw@skin@Pirate.mat.meta'))![1]!
    expect(readSkinnedRenderers(textIn(result, '.prefab')).find((r) => r.name === PIRATE_HAT)?.materialGuid).toBe(pirateMatGuid)
  })

  it('--skin Pirate:初始皮肤是海盗 —— 海盗三件亮,别的皮肤灭,皮肤层默认 state 是 Pirate', () => {
    const { part, atlas, sources } = brw
    const result = exportToUnity(part, atlas, sources, { name: 'brw', pixelsPerUnit: 100, renderPipeline: 'urp', skin: 'Pirate' })
    const prefab = prefabOf(result)
    expect(isOn(prefab, PIRATE_HAT)).toBe(true)
    expect(isOn(prefab, 'Pirate_waistband@Pirate')).toBe(true)
    expect(isOn(prefab, PARTY_HAT)).toBe(false)
    for (const s of SCARVES) expect(isOn(prefab, s)).toBe(false)
    expect(isOn(prefab, 'head')).toBe(true)
    expect(defaultStateOf(textIn(result, '.controller'), 'Skin')).toBe('Pirate')
    // 产物名不再带皮肤后缀 —— 一个 prefab 装全部皮肤
    expect(result.files.some((f) => f.path === 'brw.prefab')).toBe(true)
  })

  /**
   * 带脚本模式:换装件的 sprite / 材质不硬引用,由 AnimatorGoSkins 组件按软引用(路径 + GUID)切到时加载。
   * 没有皮肤层、没有皮肤 clip;本体的 sprite 照旧硬引用。
   */
  it('--skins script:根节点挂 AnimatorGoSkins,换装件的 sprite 与材质留空、写成软引用', () => {
    const { part, atlas, sources } = brw
    const result = exportToUnity(part, atlas, sources, {
      name: 'brw',
      pixelsPerUnit: 100,
      renderPipeline: 'urp',
      skins: 'script',
      assetFolder: 'Assets/AnimatorGo/brw',
    })
    expect(result.files.some((f) => f.path.includes('@skin@') && f.path.endsWith('.anim'))).toBe(false)
    expect(textIn(result, '.controller')).not.toContain('m_Name: Skin')
    // 贴图和材质照常产出(组件要加载它们),只是 prefab 不再引用换装件的那些
    expect(result.files.some((f) => f.path === 'brw@skin@Pirate.png')).toBe(true)
    expect(result.files.some((f) => f.path === 'brw@skin@Pirate.mat')).toBe(true)

    const prefabText = textIn(result, '.prefab')
    const docs = prefabText.split(/^--- /m)
    const component = docs.find((d) => d.includes('guid: 4f1a4e2b9c3d4a5e8b7c6d5e4f3a2b10'))
    expect(component).toBeDefined()
    expect(component).toContain('  defaultSkin: default')
    expect(component).toContain('  initialSkin: default')
    expect(component).toContain('    spriteAsset: Assets/AnimatorGo/brw/brw@skin@WestCowboy.png')
    expect(component).toContain('    spriteName: WestCowboy-hat')
    expect(component).toContain('    materialAsset: Assets/AnimatorGo/brw/brw@skin@Pirate.mat')
    expect(component).toContain('  - name: Pirate')

    // 牛仔帽(region)的 SpriteRenderer 没有 sprite;海盗帽(SkinnedMesh)没有材质;本体的头发还硬引用着
    const prefab = readPrefab(prefabText)
    const goOf = (name: string) => docs.find((d) => d.startsWith('!u!1 ') && d.includes(`m_Name: ${name}\n`))!.match(/^!u!1 &(\d+)/)![1]
    const rendererOf = (cls: string, goId: string) => docs.find((d) => d.startsWith(`!u!${cls}`) && d.includes(`m_GameObject: {fileID: ${goId}}`))!
    expect(rendererOf('212', goOf('WestCowboy_hat@WestCowboy')!)).toContain('m_Sprite: {fileID: 0}')
    expect(rendererOf('137', goOf(PIRATE_HAT)!)).toContain('m_Materials: []')
    expect(rendererOf('212', goOf('hair-b')!)).toMatch(/m_Sprite: \{fileID: -?\d+, guid: [0-9a-f]+, type: 3\}/)
    // 皮肤那一维的初始状态照旧:换装件灭、本体亮
    expect(prefab.activeOf.get(prefab.byName.get(PIRATE_HAT)!)).toBe(false)
    expect(prefab.activeOf.get(prefab.byName.get('hair-b')!)).toBe(true)
    expect(result.issues.find((i) => i.path === 'skin')?.message).toContain('AnimatorGoSkins')
  })

  it('不存在的皮肤名当场报错,并列出有哪些', () => {
    const { part, atlas, sources } = brw
    expect(() => exportToUnity(part, atlas, sources, { name: 'brw', pixelsPerUnit: 100, renderPipeline: 'urp', skin: 'Nope' })).toThrow(/Pirate/)
  })

  /**
   * 跨度 < 64px 的网格不看「缩放」判据 —— 小图的比值被整数裁剪框量化主导。之前担心这几个缩放差 50% 的
   * 换装小件因此留在 SpriteSkin;实测它们的绑定残差 5~19 像素,一直是被「非刚性」判据分流的。
   */
  it('跨度 < 64px、缩放差 50% 的换装小件照样走 SkinnedMeshRenderer(由绑定残差判据分流)', () => {
    const { part, atlas, sources } = brw
    const result = exportToUnity(part, atlas, sources, { name: 'brw', pixelsPerUnit: 100, renderPipeline: 'urp' })
    for (const n of ['Valentines_flower1', 'Valentines_flower2', 'WestCowboy-sign', 'Christmas_bg_flower']) {
      expect(result.files.some((f) => f.path === `brw@${n}.asset`), n).toBe(true)
      expect(result.issues.some((i) => i.path === `mesh.${n}` && i.message.includes('绑定姿势非刚性')), n).toBe(true)
    }
  })

  /**
   * 工程 Quality 的 Skin Weights 是 SkinnedMeshRenderer 的上限,渲染器写 Bone4 也盖不过(实测)。
   * 换装件走 SkinnedMeshRenderer、是多骨骼加权的 —— 截到它们的档位要报出来,够的档位不报。
   */
  it('工程 Quality 有档位的 Skin Weights 不够:报出来是哪几档;都够就不报', () => {
    const { part, atlas, sources } = brw
    const quality = (levels: { name: string; skinWeights: number }[]) =>
      exportToUnity(part, atlas, sources, { name: 'brw', pixelsPerUnit: 100, renderPipeline: 'urp', skipImages: true, qualityLevels: levels })
        .issues.filter((i) => i.message.includes('Skin Weights'))

    const short = quality([{ name: 'Very Low', skinWeights: 1 }, { name: 'Medium', skinWeights: 2 }, { name: 'Ultra', skinWeights: 255 }])
    expect(short).toHaveLength(1)
    expect(short[0]!.level).toBe('approximated')
    expect(short[0]!.message).toContain('Very Low(1 根)')
    expect(short[0]!.message).not.toContain('Ultra')

    expect(quality([{ name: 'High', skinWeights: 4 }, { name: 'Ultra', skinWeights: 255 }])).toEqual([])
    // 不给就不查 —— 不知道产物进哪个工程
    const unknown = exportToUnity(part, atlas, sources, { name: 'brw', pixelsPerUnit: 100, renderPipeline: 'urp', skipImages: true })
    expect(unknown.issues.filter((i) => i.message.includes('Skin Weights'))).toEqual([])
  })
})

// ─── 加权网格上的 deform:MergeCooking2 的本地样本(不在库里,存在才跑)────────────

const MC2_CUSTOMER = 'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Spine/NewSpine/Customer1/customer_1.skel.bytes'

/**
 * 加权网格的 deform 是这条路线里最绕的一步:Spine 的偏移是逐影响、在各自骨骼局部空间存的,
 * Unity 的增量是网格空间里一个向量。导出器按关键帧时刻的姿势反解增量 —— 这里照 Unity 的规则
 * (顶点流里前 4 根归一后的权重、加完增量再蒙皮)把写出来的文件算一遍,与 Spine 比对。
 */
function exportCustomer() {
  const dir = MC2_CUSTOMER.slice(0, MC2_CUSTOMER.lastIndexOf('/'))
  const part = loadPart(MC2_CUSTOMER)
  const atlas = parseAtlas(readFileSync(`${dir}/customer_1.atlas.txt`, 'utf8'))
  const sources = new Map<string, Image>()
  for (const page of atlas.pages) sources.set(page.name, decodePng(new Uint8Array(readFileSync(`${dir}/${page.name}`))))
  const result = exportToUnity(part, atlas, sources, { name: 'customer_1', pixelsPerUnit: 100, renderPipeline: 'urp' })
  const textOf = (suffix: string) => result.files.find((f) => f.path.endsWith(suffix))!.content as string
  return { part, result, textOf }
}

describe.skipIf(!existsSync(MC2_CUSTOMER))('加权网格的 deform → Blend Shape(MergeCooking2 本地样本)', () => {
  let customer: ReturnType<typeof exportCustomer>
  beforeAll(() => {
    customer = exportCustomer()
  })

  it('⭐ 加权网格:按 Unity 的规则(前 4 根归一 + 加完再蒙皮)算出的顶点,关键帧时刻与 Spine 一致', () => {
    const { part, result, textOf } = customer
    const prefab = readPrefab(textOf('.prefab'))
    const renderers = readSkinnedRenderers(textOf('.prefab'))
    expect(renderers.length).toBeGreaterThan(0)
    const curvesByAnim = new Map(part.animations.map((a) => [a.name, readBlendShapeCurves(textOf(`@${a.name}.anim`))]))

    let checked = 0
    let weightedMeshes = 0
    let worst = 0
    for (const r of renderers) {
      // Mesh 资产按 guid 找 —— 资产名是 attachment 名,节点名是 slot 名,不一定相同
      const metaFile = result.files.find((f) => f.path.endsWith('.asset.meta') && (f.content as string).includes(`guid: ${r.meshGuid}`))!
      const mesh = parseMesh(result.files.find((f) => f.path === metaFile.path.replace(/\.meta$/, ''))!.content as string)

      // 节点名 → slot 与键名(与导出器的 claimName 约定一致;带重名后缀的这里不管)
      let slotIndex = -1
      let key = ''
      part.slots.forEach((s, i) => {
        if (r.name === s.name) {
          slotIndex = i
          key = s.name
        } else if (r.name.startsWith(`${s.name}__`)) {
          slotIndex = i
          key = r.name.slice(s.name.length + 2)
        }
      })
      if (slotIndex < 0) continue
      const attachment = part.skins.flatMap((s) => s.slots).filter((e) => e.slot === slotIndex).flatMap((e) => e.attachments).find((a) => a.key === key && a.type === 'mesh')
      if (attachment === undefined) continue
      const verts = attachment.data['vertices'] as { weighted: boolean; weights: { bone: number; x: number; y: number; weight: number }[][] }
      if (!verts.weighted) continue
      weightedMeshes++

      const boneIdx = r.bones.map((id) => part.bones.findIndex((b) => b.name === prefab.nameOf.get(id)))
      expect(boneIdx.length).toBe(mesh.bindposes.length)
      expect(boneIdx.every((i) => i >= 0)).toBe(true)
      const flatLength = verts.weights.reduce((n, w) => n + w.length * 2, 0)

      for (const anim of part.animations) {
        const curves = curvesByAnim.get(anim.name)!.filter((c) => c.path === r.name)
        for (const t of anim.timelines) {
          if (t.kind !== 'deform' || t.owner !== slotIndex) continue
          const d = t.frames[0] as unknown as { attachment: string; frames: Record<string, unknown>[] }
          if (d.attachment !== key) continue

          for (const frame of d.frames) {
            const time = frame['time'] as number
            const flat = new Array<number>(flatLength).fill(0)
            const vs = (frame['vertices'] as number[] | undefined) ?? []
            const start = Number(frame['start'] ?? 0)
            vs.forEach((v, i) => (flat[start + i] = v))
            const weights = new Map<string, number>()
            for (const c of curves) {
              const k = c.keys.find((kk) => Math.abs(kk.time - time) < 1e-6)
              if (k !== undefined) weights.set(c.shape, k.value)
            }

            const poseS = poseAt(part, anim, time)
            const poseU = poseAt(part, anim, time, { unityCompatible: true }).map(toUnits)
            let idx = 0
            for (let j = 0; j < mesh.vertexCount; j++) {
              // Spine:每个影响在自己骨骼的局部空间加偏移,再按权重混合
              let sx = 0
              let sy = 0
              for (const w of verts.weights[j]!) {
                const p = applyPoint(poseS[w.bone]!, w.x + flat[idx]!, w.y + flat[idx + 1]!)
                sx += w.weight * p.x
                sy += w.weight * p.y
                idx += 2
              }
              // Unity:网格顶点加上形变目标的增量,再用顶点流里的(前 4 根归一)权重蒙皮
              let vx = mesh.positions[j]!.x
              let vy = mesh.positions[j]!.y
              for (const s of mesh.blendShapes) {
                const w = (weights.get(s.name) ?? 0) / 100
                if (w === 0) continue
                const delta = s.deltas.find((dd) => dd.index === j)
                if (delta !== undefined) {
                  vx += w * delta.x
                  vy += w * delta.y
                }
              }
              let ux = 0
              let uy = 0
              for (const w of mesh.streamWeights[j]!) {
                const local = applyPoint(mesh.bindposes[w.bone]!, vx, vy)
                const world = applyPoint(poseU[boneIdx[w.bone]!]!, local.x, local.y)
                ux += w.weight * world.x
                uy += w.weight * world.y
              }
              worst = Math.max(worst, Math.hypot(ux * 100 - sx, uy * 100 - sy))
              checked++
            }
          }
        }
      }
    }
    expect(weightedMeshes).toBeGreaterThan(0)
    expect(checked).toBeGreaterThan(0)
    // 顶点超过 4 根骨骼的会被截到 4 根(与 SpriteSkin 一致),那部分差异在这个样本里是亚像素的
    expect(worst).toBeLessThan(0.5)
  })
})

// ─── linkedmesh:MergeCooking2 的本地样本(不在库里,存在才跑)─────────────────────
//
// Female staff 的 `head_ordinary` 是挂在 `head_take offence` 上的 linkedmesh(inheritTimelines),
// 父网格有 deform —— 同一条时间轴要同时驱动父网格和它。

const MC2_FEMALE = 'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Spine/NewSpine/Customer12/Female staff.skel.bytes'

function exportFemale() {
  const dir = MC2_FEMALE.slice(0, MC2_FEMALE.lastIndexOf('/'))
  const part = loadPart(MC2_FEMALE)
  const atlas = parseAtlas(readFileSync(`${dir}/Female staff.atlas.txt`, 'utf8'))
  const sources = new Map<string, Image>()
  for (const page of atlas.pages) sources.set(page.name, decodePng(new Uint8Array(readFileSync(`${dir}/${page.name}`))))
  const result = exportToUnity(part, atlas, sources, { name: 'female', pixelsPerUnit: 100, renderPipeline: 'urp' })
  const textOf = (path: string) => result.files.find((f) => f.path === path)!.content as string

  const slot = part.slots.findIndex((s) => s.name === 'head_take offence')
  const defaultSkin = part.skins.find((s) => s.name === 'default')!
  const inSlot = defaultSkin.slots.find((e) => e.slot === slot)!.attachments
  const parentAttachment = inSlot.find((a) => a.key === 'head_take offence')!
  const linkedAttachment = inSlot.find((a) => a.key === 'head_ordinary')!
  return { part, result, textOf, slot, parentAttachment, linkedAttachment }
}

describe.skipIf(!existsSync(MC2_FEMALE))('linkedmesh 展开(MergeCooking2 本地样本)', () => {
  let female: ReturnType<typeof exportFemale>
  beforeAll(() => {
    female = exportFemale()
  })

  it('样本的形状符合预期:父网格有 deform,linkedmesh 继承时间轴', () => {
    const { result, parentAttachment, linkedAttachment } = female
    expect(parentAttachment.type).toBe('mesh')
    expect(linkedAttachment.type).toBe('linkedmesh')
    expect(linkedAttachment.data['parent']).toBe('head_take offence')
    expect(linkedAttachment.data['inheritTimelines']).toBe(true)
    expect(result.issues.some((i) => i.level === 'loss' && i.path.includes('head_ordinary'))).toBe(false)
  })

  it('几何与父网格相同,UV 换成自己的图', () => {
    const { result, textOf } = female
    const linked = parseMesh(textOf('female@head_ordinary.asset'))
    const meshes = result.files
      .filter((f) => f.path.endsWith('.asset') && f.path !== 'female@head_ordinary.asset')
      .map((f) => parseMesh(f.content as string))
    // 父网格:同样的三角形、同样的顶点位置
    const parent = meshes.find(
      (m) =>
        m.vertexCount === linked.vertexCount &&
        m.triangles.every((t, i) => t === linked.triangles[i]) &&
        m.positions.every((p, i) => Math.hypot(p.x - linked.positions[i]!.x, p.y - linked.positions[i]!.y) < 1e-6),
    )
    expect(parent).toBeDefined()
    const uvDiff = linked.uvs.reduce((n, uv, i) => Math.max(n, Math.hypot(uv.u - parent!.uvs[i]!.u, uv.v - parent!.uvs[i]!.v)), 0)
    expect(uvDiff).toBeGreaterThan(1e-3)
  })

  it('⭐ 继承的 deform:按 Unity 的规则算出的顶点,关键帧时刻与 Spine 一致', () => {
    const { part, result, textOf, slot, parentAttachment } = female
    const prefab = readPrefab(textOf('female.prefab'))
    const meta = result.files.find((f) => f.path === 'female@head_ordinary.asset.meta')!.content as string
    const renderer = readSkinnedRenderers(textOf('female.prefab')).find((r) => meta.includes(`guid: ${r.meshGuid}`))!
    expect(renderer).toBeDefined()
    const mesh = parseMesh(textOf('female@head_ordinary.asset'))
    const boneIdx = renderer.bones.map((id) => part.bones.findIndex((b) => b.name === prefab.nameOf.get(id)))
    expect(boneIdx.every((i) => i >= 0)).toBe(true)

    // Spine 那边:linkedmesh 用父网格的顶点,吃打在父网格上的 deform
    const verts = parentAttachment.data['vertices'] as {
      weighted: boolean
      positions: number[]
      weights: { bone: number; x: number; y: number; weight: number }[][]
    }
    const flatLength = verts.weighted ? verts.weights.reduce((n, w) => n + w.length * 2, 0) : verts.positions.length
    const slotBone = part.slots[slot]!.bone

    let checked = 0
    let deformedKeys = 0
    let worst = 0
    for (const anim of part.animations) {
      const curves = readBlendShapeCurves(textOf(`female@${anim.name}.anim`)).filter((c) => c.path === renderer.name)
      for (const t of anim.timelines) {
        if (t.kind !== 'deform' || t.owner !== slot) continue
        const d = t.frames[0] as unknown as { attachment: string; frames: Record<string, unknown>[] }
        if (d.attachment !== 'head_take offence') continue
        expect(curves.length).toBeGreaterThan(0)

        for (const frame of d.frames) {
          const time = frame['time'] as number
          const flat = new Array<number>(flatLength).fill(0)
          const vs = (frame['vertices'] as number[] | undefined) ?? []
          const start = Number(frame['start'] ?? 0)
          vs.forEach((v, i) => (flat[start + i] = v))
          if (flat.some((v) => Math.abs(v) > 1e-9)) deformedKeys++
          const weights = new Map<string, number>()
          for (const c of curves) {
            const k = c.keys.find((kk) => Math.abs(kk.time - time) < 1e-6)
            if (k !== undefined) weights.set(c.shape, k.value)
          }

          const poseS = poseAt(part, anim, time)
          const poseU = poseAt(part, anim, time, { unityCompatible: true }).map(toUnits)
          let idx = 0
          for (let j = 0; j < mesh.vertexCount; j++) {
            let sx = 0
            let sy = 0
            if (verts.weighted) {
              for (const w of verts.weights[j]!) {
                const p = applyPoint(poseS[w.bone]!, w.x + flat[idx]!, w.y + flat[idx + 1]!)
                sx += w.weight * p.x
                sy += w.weight * p.y
                idx += 2
              }
            } else {
              const p = applyPoint(poseS[slotBone]!, verts.positions[j * 2]! + flat[j * 2]!, verts.positions[j * 2 + 1]! + flat[j * 2 + 1]!)
              sx = p.x
              sy = p.y
            }
            let vx = mesh.positions[j]!.x
            let vy = mesh.positions[j]!.y
            for (const s of mesh.blendShapes) {
              const w = (weights.get(s.name) ?? 0) / 100
              const delta = w === 0 ? undefined : s.deltas.find((dd) => dd.index === j)
              if (delta !== undefined) {
                vx += w * delta.x
                vy += w * delta.y
              }
            }
            let ux = 0
            let uy = 0
            for (const w of mesh.streamWeights[j]!) {
              const local = applyPoint(mesh.bindposes[w.bone]!, vx, vy)
              const world = applyPoint(poseU[boneIdx[w.bone]!]!, local.x, local.y)
              ux += w.weight * world.x
              uy += w.weight * world.y
            }
            worst = Math.max(worst, Math.hypot(ux * 100 - sx, uy * 100 - sy))
            checked++
          }
        }
      }
    }
    expect(deformedKeys).toBeGreaterThan(0)
    expect(checked).toBeGreaterThan(0)
    expect(mesh.blendShapes.length).toBeGreaterThan(0)
    expect(worst).toBeLessThan(0.5)
  })
})

// ─── 4.1 序列帧:本地真实样本(不在库里,存在才跑)─────────────────────────────────
//
// 每帧一个节点,渲染器 m_Enabled =「换图时间轴说这个键名亮着」且「sequence 时间轴说是这一帧」。
// 把导出的 prefab 和 .anim 读回来,照 Unity 的规则(阶梯曲线取最后一个 time ≤ t 的键;这条动画没这条
// 曲线就是 prefab 初值 —— Write Defaults)在每个采样时刻算出哪一帧亮着,与 Spine 的规则比。

const SEQUENCE_SAMPLES = [
  // region 序列帧,loop(马车轮)
  'E:/UnityProject/Cooking11/Cooking11/Assets/AssetsExports/CookingGame/Map/City11/spine/map11_damache.skel.bytes',
  // 加权 mesh 序列帧,loopReverse,从 index 3 起
  'E:/UnityProject/Cooking11/Cooking11/Assets/AssetsExports/CookingGame/Map/City8/spine/huache3.skel.bytes',
  // setup 时不显示、换图时间轴点亮;先 hold 再 once
  'E:/UnityProject/Cooking12/Cooking12/Assets/Export/Hospital/Effect/Spine/icon_clock.skel.bytes',
  // 不加权 mesh 序列帧,6 套具名皮肤
  'E:/UnityProject/FindTM1/Assets/Res/FindTM/Spines/Transportation/Boat_001/boat_1.skel.bytes',
]

function exportSequenceSample(file: string, base: string) {
  const dir = file.slice(0, file.lastIndexOf('/'))
  const part = loadPart(file)
  const atlas = parseAtlas(readFileSync(`${dir}/${base}.atlas.txt`, 'utf8'))
  const sources = new Map<string, Image>()
  for (const page of atlas.pages) sources.set(page.name, decodePng(new Uint8Array(readFileSync(`${dir}/${page.name}`))))
  const result = exportToUnity(part, atlas, sources, { name: base, pixelsPerUnit: 100, renderPipeline: 'urp', skipImages: true })
  const textOf = (path: string) => result.files.find((f) => f.path === path)?.content as string | undefined
  const prefab = readPrefab(textOf(`${base}.prefab`)!)
  const defaultSkin = part.skins.find((s) => s.name === 'default') ?? part.skins[0]!

  /** 每个序列帧 attachment:它的各帧节点(fileID)、帧号 */
  const groups = part.skins.flatMap((skin) =>
    skin.slots.flatMap((entry) =>
      entry.attachments
        .filter((a) => a.sequence !== null)
        .map((a) => {
          const slot = part.slots[entry.slot]!
          const nodeOf = (i: number) => {
            let name = `${attachmentNodeName(slot.name, a.key)}#${sequenceRegionName('', a.sequence!, i)}`
            if (skin !== defaultSkin) name += `@${skin.name}`
            return name
          }
          const nodes = Array.from({ length: a.sequence!.count }, (_, i) => {
            const id = [...prefab.nameOf].find(([, n]) => n === nodeOf(i))?.[0]
            return { index: i, name: nodeOf(i), id }
          })
          return { skin: skin.name, slot: entry.slot, key: a.key, seq: a.sequence!, nodes }
        }),
    ),
  )
  return { part, result, textOf, prefab, groups }
}

for (const file of SEQUENCE_SAMPLES) {
  const base = file.slice(file.lastIndexOf('/') + 1).replace(/\.skel\.bytes$/, '')
  describe.skipIf(!existsSync(file))(`4.1 序列帧 → 每帧一个节点(本地样本 ${base})`, () => {
    let sample: ReturnType<typeof exportSequenceSample>
    beforeAll(() => {
      sample = exportSequenceSample(file, base)
    })

    it('样本里确实有序列帧,每帧都有节点,且没有缺图', () => {
      const { result, groups } = sample
      expect(groups.length).toBeGreaterThan(0)
      for (const g of groups) for (const n of g.nodes) expect(n.id, n.name).toBeDefined()
      expect(result.issues.filter((i) => i.level === 'loss' && i.message.includes('图集里没有'))).toEqual([])
    })

    it('setup:只有 setup 那一帧的渲染器亮(且该 attachment 本来就是 setup 显示的)', () => {
      const { part, prefab, groups } = sample
      for (const g of groups) {
        const shown = part.slots[g.slot]!.attachmentName === g.key
        const setup = sequenceFrameAt(undefined, g.seq, 0)
        for (const n of g.nodes) expect(prefab.enabledOf.get(n.id!), n.name).toBe(shown && n.index === setup)
      }
    })

    it('⭐ 每个采样时刻,Unity 亮着的恰好是 Spine 在那一刻显示的那一帧', () => {
      const { part, textOf, prefab, groups } = sample
      const stepAt = (keys: { time: number; value: number }[], t: number) => {
        let v = keys[0]!.value
        for (const k of keys) if (k.time <= t) v = k.value
        return v
      }
      let checked = 0
      for (const anim of part.animations) {
        const clip = textOf(`${base}@${anim.name}.anim`)!
        const curves = curveMap(clip, 'm_Enabled')
        const curveOf = (name: string) => [...curves].find(([p]) => p === name || p.endsWith(`/${name}`))?.[1]
        const duration = Math.max(0, ...[...curves.values()].flatMap((ks) => ks.map((k) => k.time)))
        for (const g of groups) {
          const seqT = anim.timelines.find((t) => {
            const w = t.frames[0] as { skin?: number; attachment?: string } | undefined
            return t.kind === 'sequence' && t.owner === g.slot && w?.attachment === g.key && part.skins[w.skin!]?.name === g.skin
          })
          const keys = seqT === undefined ? undefined : (seqT.frames[0] as unknown as { frames: SequenceKey[] }).frames
          const attT = anim.timelines.find((t) => t.kind === 'attachment' && t.owner === g.slot)
          for (let t = 0; t < duration; t += 0.0137) {
            // Spine:换图时间轴决定亮不亮,sequence 时间轴决定哪一帧
            let visible = part.slots[g.slot]!.attachmentName === g.key
            for (const f of attT?.frames ?? []) if ((f['time'] as number) <= t) visible = f['name'] === g.key
            const expected = visible ? [sequenceFrameAt(keys, g.seq, t)] : []
            // Unity:每帧节点各自的 m_Enabled 曲线;这条动画没写就是 prefab 初值
            const lit = g.nodes
              .filter((n) => {
                const c = curveOf(n.name)
                return c === undefined ? prefab.enabledOf.get(n.id!) === true : stepAt(c, t) === 1
              })
              .map((n) => n.index)
            expect(lit, `${anim.name} ${g.skin}/${g.key} @${t.toFixed(4)}s`).toEqual(expected)
            checked++
          }
        }
      }
      expect(checked).toBeGreaterThan(50)
    })
  })
}

/**
 * 绑定姿势不一致的加权网格(绑完又在别的姿势下改过顶点)。以前一律按 setup 绑,一动就偏(female_lead 75 像素、
 * Oldwoman_sit 44 像素)。现在同一根骨骼在 m_Bones 里可以重复出现、各带一个 bindpose,每个影响的局部坐标原样表达;
 * deform 帧间分歧大的走逐帧修正。参照物是 Unity 的规则(unityEval),每个 SkinnedMeshRenderer 网格 30 fps 逐帧
 * 与 Spine 比(避开关键帧那一瞬 —— 阶梯跳变在 0.1 毫秒内完成)。
 *
 * 两种蒙皮质量各验一遍:
 * - `auto`(Unity 用完整权重):只验绑定本身。实测最大 0.47 像素(wave,deform 帧间),其余 ≤ 0.04
 * - `bone4`(默认):这几个网格都有顶点超过 4 根骨骼,另外验截断拟合(挑留哪 4 根 + 拟合局部坐标)。
 *   不拟合时 female_lead 的 nvzhu_st1 差 10.9 像素,拟合后 1.1。
 *   ⚠️ wave 单独放宽到 10 像素:它的十根骨骼是 path 约束摆的,烘成关键帧以后骨骼之间真的在相对运动(以前约束没转,
 *   十根骨骼一起平移,截成 4 根不亏),每顶点最多 8 根截成 4 根,导出器自己报的最大偏差是 8.8 像素
 */
const MC2_ROOT = 'E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/Spine/NewSpine'
const BIND_SAMPLES = ['MapCharacters/female_lead/female_lead', 'MapCharacters/Oldwoman_sit/Oldwoman_sit', 'wave/wave', 'PetMerge/checkerboard_cat']
const BONE4_TOLERANCE: Record<string, number> = { 'wave/wave': 10 }
for (const rel of BIND_SAMPLES) {
  const skel = `${MC2_ROOT}/${rel}.skel.bytes`
  const atlasPath = `${MC2_ROOT}/${rel}.atlas.txt`
  describe.skipIf(!existsSync(skel) || !existsSync(atlasPath))(`绑定姿势不一致的网格:逐帧与 Spine 一致(${rel.replace(/^.*\//, '')})`, () => {
    it.each([
      ['auto', 1],
      ['bone4', 1.5],
    ] as const)('⭐ 每个 SkinnedMeshRenderer 网格 30 fps 逐帧,按 Unity 的规则算出的顶点与 Spine 一致(蒙皮质量 %s,差 < %s 像素)', (skinQuality, usual) => {
      const tolerance = skinQuality === 'bone4' ? BONE4_TOLERANCE[rel] ?? usual : usual
      const part = loadPart(skel)
      const atlas = parseAtlas(readFileSync(atlasPath, 'utf8'))
      const dir = atlasPath.slice(0, atlasPath.lastIndexOf('/'))
      const sources = new Map<string, Image>(atlas.pages.map((p) => [p.name, decodePng(new Uint8Array(readFileSync(`${dir}/${p.name}`)))]))
      const unity = exportToUnity(part, atlas, sources, { name: 'x', pixelsPerUnit: 100, renderPipeline: 'urp', skinQuality, skipImages: true })
      const scene = loadUnityScene(new Map(unity.files.map((f) => [f.path, f.content])))
      const defaultSkin = (part.skins.find((s) => s.name === 'default') ?? part.skins[0])!.name
      let checked = 0
      for (const anim of part.animations) {
        let end = 0
        for (const tl of anim.timelines) {
          const frames = tl.kind === 'deform' ? (tl.frames[0] as { frames: Record<string, unknown>[] }).frames : tl.frames
          for (const f of frames) end = Math.max(end, Number(f['time'] ?? 0))
        }
        for (let t = 0; t <= end + 1e-9; t += 1 / 30) {
          const time = Math.min(end, t + 1e-4)
          const pose = poseAt(part, anim, time)
          for (const [path, v] of scene.verticesAt(`x@${anim.name}`, time)) {
            if (v.sprite !== null) continue
            // 挂图节点名 <slot>[__键名][@皮肤]
            const node = path.replace(/^.*\//, '')
            const at = node.lastIndexOf('@')
            const skinName = at > 0 ? node.slice(at + 1) : defaultSkin
            const rest = at > 0 ? node.slice(0, at) : node
            const sep = rest.indexOf('__')
            const slot = part.slots.findIndex((s) => s.name === (sep > 0 ? rest.slice(0, sep) : rest))
            const key = sep > 0 ? rest.slice(sep + 2) : rest
            const att = part.skins.find((s) => s.name === skinName)?.slots.find((e) => e.slot === slot)?.attachments.find((a) => a.key === key)
            if (att === undefined || att.type !== 'mesh') continue
            const spine = attachmentVertices(part, atlas, att, skinName, slot, pose, anim, time)
            v.points.forEach((q, i) => {
              expect(Math.hypot(q.x * 100 - spine[i]!.x, q.y * 100 - spine[i]!.y), `${node} 第 ${i} 个顶点 @${anim.name} ${time.toFixed(4)}`).toBeLessThan(tolerance)
            })
            checked++
          }
        }
      }
      expect(checked).toBeGreaterThan(50)

      // ⚠️ 写出时刻(7 位有效数字)相同的两个键,Unity 不跳过零长度的段 —— 斜率 1e10 的曲线一算就飞(实测权重 -3e18,
      // 网格铺满屏)。参照物跳过零长度段看不出来,所以单独查
      for (const f of unity.files) {
        if (!f.path.endsWith('.anim')) continue
        const clip = parseUnityYaml(f.content as string).find((o) => o.type === 'AnimationClip')!.data
        for (const field of ['m_FloatCurves', 'm_PositionCurves', 'm_EulerCurves', 'm_ScaleCurves']) {
          for (const entry of list(clip[field]).map(map)) {
            const times = list(map(entry['curve'])['m_Curve']).map((k) => Number(str(map(k)['time'])))
            times.forEach((t, k) => {
              if (k > 0) expect(t, `${f.path} ${field} ${str(entry['path'])} ${str(entry['attribute'])} 第 ${k} 个键`).toBeGreaterThan(times[k - 1]!)
            })
          }
        }
      }
    })
  })
}

// ─── clipping 遮罩 → SpriteMask:MergeCooking2 的本地样本(不在库里,存在才跑)───────────────────────
//
// ⚠️ 实测(UNITY-2D.md 第 17 节):SpriteMask 的 m_Sprite / 排序范围、渲染器的 m_MaskInteraction 都不能被动画驱动,
// 只有 m_Enabled 能。所以每种形状一个 SpriteMask 物体、外加一个铺满的「不遮」,同一时刻只亮一个

const CLIP_SAMPLES = [
  ['Easter_card(deform + 开关)', `${MC2_ROOT}/CardCollectMain/Easter_card`],
  ['clown_npc(两个遮罩)', `${MC2_ROOT}/CardJokerShop/clown_npc`],
  ['Stage_rewards(setup 里关着,每条动画换形状)', `${MC2_ROOT}/../../Activity/StageReward/Spine/Stage_rewards`],
  ['race_haibao(范围里 20 个走 SkinnedMeshRenderer)', `${MC2_ROOT}/SpeedRaceStart/race_haibao`],
] as const

function exportClipSample(stem: string) {
  const dir = stem.slice(0, stem.lastIndexOf('/'))
  const part = loadPart(`${stem}.skel.bytes`)
  const atlas = parseAtlas(readFileSync(`${stem}.atlas.txt`, 'utf8'))
  const sources = new Map<string, Image>()
  for (const page of atlas.pages) sources.set(page.name, decodePng(new Uint8Array(readFileSync(`${dir}/${page.name}`))))
  const result = exportToUnity(part, atlas, sources, { name: 'c', pixelsPerUnit: 100, renderPipeline: 'urp' })
  const textOf = (path: string) => result.files.find((f) => f.path === path)!.content as string
  const groups = clipGroups(part, new IssueCollector())

  // prefab:GameObject 名 / 父子 / Transform,SpriteMask 与渲染器的关键字段
  const docs = textOf('c.prefab').split(/^--- /m).slice(1)
  const goName = new Map<string, string>()
  const trOfGo = new Map<string, string>()
  const trs = new Map<string, { go: string; father: string; pos: { x: number; y: number }; scl: { x: number; y: number } }>()
  const masks = new Map<string, { enabled: boolean; sprite: string; back: number; front: number }>()
  const interaction = new Map<string, { cls: string; value: number; material: string }>()
  for (const doc of docs) {
    const [, cls, id] = /^!u!(\d+) &(\d+)/.exec(doc)!
    const go = /m_GameObject: \{fileID: (\d+)}/.exec(doc)?.[1]
    if (cls === '1') goName.set(id!, /m_Name: (.*)/.exec(doc)![1]!.trim())
    else if (cls === '4') {
      trOfGo.set(go!, id!)
      trs.set(id!, { go: go!, father: /m_Father: \{fileID: (\d+)}/.exec(doc)![1]!, pos: pair(/m_LocalPosition: .*/.exec(doc)![0], 'x', 'y'), scl: pair(/m_LocalScale: .*/.exec(doc)![0], 'x', 'y') })
    } else if (cls === '331') {
      masks.set(go!, {
        enabled: /m_Enabled: (\d)/.exec(doc)![1] === '1',
        sprite: /m_Sprite: \{fileID: (-?\d+)/.exec(doc)![1]!,
        back: Number(/m_BackSortingOrder: (-?\d+)/.exec(doc)![1]),
        front: Number(/m_FrontSortingOrder: (-?\d+)/.exec(doc)![1]),
      })
      expect(/m_IsCustomRangeActive: 1/.test(doc)).toBe(true)
    } else if (cls === '212' || cls === '137') {
      interaction.set(go!, { cls: cls!, value: Number(/m_MaskInteraction: (\d)/.exec(doc)![1]), material: /m_Materials:\n {2}- \{fileID: \d+, guid: (\w+)/.exec(doc)?.[1] ?? '' })
    }
  }
  /** 物体的动画路径(相对根物体) */
  const pathOf = (go: string): string => {
    const names: string[] = []
    for (let tr = trOfGo.get(go)!; trs.get(tr)!.father !== '0'; tr = trs.get(tr)!.father) names.unshift(goName.get(trs.get(tr)!.go)!)
    return names.join('/')
  }
  const meta = readMeta(textOf('c@clip.png.meta'))
  const internalIds = [...textOf('c@clip.png.meta').matchAll(/internalID: (-?\d+)/g)].map((m) => m[1]!)
  return { part, result, textOf, groups, goName, trOfGo, trs, masks, interaction, pathOf, meta, internalIds }
}

for (const [label, stem] of CLIP_SAMPLES) {
describe.skipIf(!existsSync(`${stem}.skel.bytes`))(`clipping → SpriteMask(${label})`, () => {
  let sample: ReturnType<typeof exportClipSample>
  beforeAll(() => {
    sample = exportClipSample(stem)
  })

  it('被遮的 slot 的渲染器都「只在遮罩里显示」,别的都不是;被遮的 SkinnedMeshRenderer 用自带着色器', () => {
    const { part, result, textOf, groups, goName, interaction } = sample
    const clipped = new Set(groups.flatMap((g) => g.clipped.map((s) => part.slots[s]!.name)))
    const slotOfNode = (name: string) => part.slots.map((s) => s.name).filter((n) => name === n || name.startsWith(`${n}__`) || name.startsWith(`${n}#`) || name.startsWith(`${n}@`)).sort((x, y) => y.length - x.length)[0]
    let checked = 0
    let skinned = 0
    for (const [go, r] of interaction) {
      const slot = slotOfNode(goName.get(go)!)
      if (slot === undefined) continue
      expect(r.value, goName.get(go)).toBe(clipped.has(slot) ? 1 : 0)
      checked++
      if (r.cls === '137' && clipped.has(slot)) {
        skinned++
        const mat = result.files.find((f) => f.path.endsWith('.mat.meta') && (f.content as string).includes(`guid: ${r.material}`))!
        expect(textOf(mat.path.slice(0, -'.meta'.length))).toContain(`guid: ${MASKED_MESH_SHADER_GUID}`)
      }
    }
    expect(checked).toBeGreaterThan(0)
    expect(result.runtime.includes(MASKED_MESH_SHADER_FILE)).toBe(skinned > 0)
  })

  it('⭐ 每个遮罩:范围 = (遮罩 slot, 最后一个被遮的 slot];逐时刻只亮一个 SpriteMask,开关和形状与 Spine 一致', () => {
    const { part, textOf, groups, goName, trOfGo, trs, masks, pathOf, meta, internalIds } = sample
    for (const g of groups) {
      const slot = part.slots[g.slot]!
      const base = g.key === slot.name ? slot.name : `${slot.name}__${g.key}`
      const own = [...masks.keys()].filter((go) => goName.get(go) === base || goName.get(go)!.startsWith(`${base} #`) || goName.get(go) === `${base} (off)`)
      const off = own.find((go) => goName.get(go) === `${base} (off)`)!
      expect(off, base).toBeDefined()
      for (const go of own) {
        expect(masks.get(go)!.back).toBe(g.slot)
        expect(masks.get(go)!.front).toBe(g.clipped[g.clipped.length - 1])
      }
      /** 形状物体在骨骼局部(Unity 单位)的多边形:节点 = 包围盒左下角 + 大小,sprite 顶点是包围盒里 0..16 的坐标 */
      const polygonOf = (go: string) => {
        const tr = trs.get(trOfGo.get(go)!)!
        const sprite = meta.sprites[internalIds.indexOf(masks.get(go)!.sprite)]!
        return sprite.vertices.map((v) => ({ x: tr.pos.x + (v.x / 16) * tr.scl.x, y: tr.pos.y + (v.y / 16) * tr.scl.y }))
      }
      for (const anim of [null, ...part.animations]) {
        const kept = anim === null ? [] : lastPerProperty(anim.timelines).kept
        const clip = anim === null ? '' : textOf(`c@${anim.name}.anim`)
        const curves = curveMap(clip, 'm_Enabled')
        const frames = clipDeformOf(part, g, kept)
        const times = new Set<number>([0])
        for (const tl of kept) {
          if (tl.owner !== g.slot || (tl.kind !== 'deform' && tl.kind !== 'attachment')) continue
          const fs = tl.kind === 'deform' ? (tl.frames[0] as { frames: Record<string, unknown>[] }).frames : tl.frames
          for (const f of fs) if (typeof f['time'] === 'number') times.add(f['time'] as number)
        }
        const sorted = [...times].sort((x, y) => x - y)
        for (const t of [...sorted, ...sorted.slice(1).map((x, i) => (x + sorted[i]!) / 2)]) {
          const enabled = own.filter((go) => {
            const keys = curves.get(pathOf(go))
            if (keys === undefined) return masks.get(go)!.enabled
            let v = keys[0]!.value
            for (const k of keys) if (k.time <= t + 1e-6) v = k.value
            return v === 1
          })
          const at = `${base} @${anim?.name ?? 'setup'} ${t.toFixed(3)}`
          expect(enabled.length, at).toBe(1)
          const on = slotAttachmentsAt(part, anim === null ? null : { ...anim, timelines: kept }, t)[g.slot] === g.key
          expect(enabled[0] === off, at).toBe(!on)
          if (!on) continue
          // 形状:关键帧之间按 30 fps 逐帧换,允许一帧的移动量
          const want = clipPolygonAt(part, g, frames, t).map((p) => ({ x: p.x / 100, y: p.y / 100 }))
          const got = polygonOf(enabled[0]!)
          expect(got.length, at).toBe(want.length)
          const worst = Math.max(...want.map((p, i) => Math.hypot(p.x - got[i]!.x, p.y - got[i]!.y))) * 100
          expect(worst, at).toBeLessThan(2)
        }
      }
    }
  })

  it('有损的地方都报了:没有「clipping 已丢弃」,每个遮罩一条说明', () => {
    const { part, result, groups } = sample
    expect(result.issues.some((i) => i.message.includes('clipping 遮罩的对应物'))).toBe(false)
    for (const g of groups) expect(result.issues.some((i) => i.path === `clipping.${part.slots[g.slot]!.name}/${g.key}` && i.message.includes('SpriteMask'))).toBe(true)
  })
})
}

// ─── slot 的混合模式:MergeCooking2 的本地样本(不在库里,存在才跑)─────────────────────────────────────

const BLEND_SAMPLES = [
  ['Easter_card(3 个 multiply 的影子,被遮的 SpriteRenderer)', `${MC2_ROOT}/CardCollectMain/Easter_card`, ['R2_shadow', 'R_shadow', 'M_shadow']],
  ['rukou_pet(multiply 的影子,被遮的 SkinnedMeshRenderer)', `${MC2_ROOT}/../../Activity/PetMerge/Spine/rukou_pet`, ['shadow']],
  ['34500(multiply 的整栋建筑影子)', `${MC2_ROOT}/../../World/Map7/Spine/34500`, ['shadow_F']],
  ['Multiple_Energy(24 个 additive 的粒子)', `${MC2_ROOT}/../../Public/System/MultipleEnergy/Spine/Multiple_Energy`, ['particle', 'particle24']],
] as const

/** 读一个混合模式样本,URP / 内置各导一遍;blended 是画得出东西、混合模式不是 normal 的 slot */
function exportBlendSample(stem: string) {
  const part = loadPart(`${stem}.skel.bytes`)
  const atlas = parseAtlas(readFileSync(`${stem}.atlas.txt`, 'utf8'))
  const dir = stem.slice(0, stem.lastIndexOf('/'))
  const sources = new Map<string, Image>()
  for (const page of atlas.pages) sources.set(page.name, decodePng(new Uint8Array(readFileSync(`${dir}/${page.name}`))))
  const drawn = (slot: number) => part.skins.some((s) => s.slots.some((e) => e.slot === slot && e.attachments.some((a) => a.type === 'region' || a.type === 'mesh')))
  const blended = part.slots.map((s, i) => ({ s, i })).filter(({ s, i }) => s.blendMode !== 0 && drawn(i))
  const exportWith = (rp: RenderPipeline) => exportToUnity(part, atlas, sources, { name: 'b', pixelsPerUnit: 100, renderPipeline: rp, skipImages: true })
  return { part, blended, results: { urp: exportWith('urp'), builtin: exportWith('builtin') } }
}

for (const [label, stem, expected] of BLEND_SAMPLES) {
describe.skipIf(!existsSync(`${stem}.skel.bytes`))(`混合模式(${label})`, () => {
  let sample: ReturnType<typeof exportBlendSample>
  beforeAll(() => {
    sample = exportBlendSample(stem)
  })

  for (const rp of ['urp', 'builtin'] as const) {
    it(`${rp}:每个画得出东西、混合模式不是 normal 的 slot 都报了 info(带 slot 名和模式名),normal 的不报`, () => {
      const { part, blended } = sample
      const result = sample.results[rp]
      for (const name of expected) expect(blended.map(({ s }) => s.name)).toContain(name)
      for (const { s } of blended) {
        const issue = result.issues.find((i) => i.path === `slot.${s.name}`)
        expect(issue?.level, s.name).toBe('info')
        expect(issue!.message).toContain(BLEND_OF_MODE[s.blendMode])
      }
      const normal = new Set(part.slots.filter((s) => s.blendMode === 0).map((s) => `slot.${s.name}`))
      expect(result.issues.some((i) => normal.has(i.path) && i.message.includes('混合'))).toBe(false)
    })

    it(`${rp}:⭐ 每个渲染器的材质与它的 slot 的混合模式对得上(被遮的 SkinnedMeshRenderer 在 URP 下用 AnimatorGoMaskedMesh)`, () => {
      const { part } = sample
      const result = sample.results[rp]
      const { checked, runtime, shadersOf } = checkBlendMaterials(part, result.files, 'b.prefab', rp)
      for (const name of expected) expect(checked.get(name), name).toBeGreaterThan(0)
      expect(runtime.size).toBeGreaterThan(0)
      for (const r of runtime) expect(result.runtime).toContain(r)
      // info 报的着色器就是它的渲染器真用的(被遮的 SkinnedMeshRenderer 在 URP 下是 AnimatorGoMaskedMesh)
      for (const [slot, files] of shadersOf) {
        const message = result.issues.find((i) => i.path === `slot.${slot}`)!.message
        for (const f of files) expect(message, slot).toContain(f)
      }
    })
  }
})
}

// ─── attachment 自己的颜色 ────────────────────────────────────────────────────

/**
 * 每个挂图节点在 Unity 里画出来的颜色(unityEval:SpriteRenderer 的 m_Color 曲线 / SkinnedMeshRenderer 的顶点色换回 sRGB),
 * 与 Spine 的 slot 颜色(各颜色时间轴按顺序套用)× attachment 自己的颜色逐时刻比。SkinnedMeshRenderer 的颜色动画报 loss,
 * 只比 setup。节点名 `<slot>[__键名]` —— 只用于没有皮肤 / 序列帧的骨架。返回比过的节点名
 */
function expectNodeColors(part: SkeletonPart, files: readonly UnityFile[], name: string, tolerance: { sprite: number; mesh: number }): Set<string> {
  const scene = loadUnityScene(new Map(files.map((f) => [f.path, f.content])))
  const prefab = files.find((f) => f.path === `${name}.prefab`)!.content as string
  const skinned = new Set(readSkinnedRenderers(prefab).map((r) => r.name))
  const is38 = part.header.major === '3.8'
  const byNode = new Map<string, { slot: number; attachment: Attachment }>()
  for (const e of part.skins[0]!.slots) for (const a of e.attachments) byNode.set(attachmentNodeName(part.slots[e.slot]!.name, a.key), { slot: e.slot, attachment: a })
  const isColor = (kind: string) => kind === 'color' || kind === 'twoColor' || kind.startsWith('slotColor')
  const checked = new Set<string>()
  for (const anim of [null, ...part.animations]) {
    let end = 0
    for (const tl of anim?.timelines ?? []) for (const f of tl.kind === 'deform' ? [] : tl.frames) end = Math.max(end, Number(f['time'] ?? 0))
    const times = [0]
    // 关键帧刚过去 0.1 毫秒 + 60 fps 网格:阶梯跳变那一瞬两边差的 1e-7 秒不算数
    for (let t = 1e-4; anim !== null && t <= end + 1e-9; t += 1 / 60) times.push(t)
    for (const tl of anim?.timelines ?? []) if (isColor(tl.kind)) for (const f of tl.frames) times.push(Number(f['time'] ?? 0) + 1e-4)
    const timelines = anim === null ? [] : lastPerProperty(anim.timelines).kept
    for (const t of times) {
      for (const [path, got] of scene.colorAt(anim === null ? null : `${name}@${anim.name}`, t)) {
        const node = path.replace(/^.*\//, '')
        const hit = byNode.get(node)
        if (hit === undefined || (skinned.has(node) && anim !== null)) continue
        const slotColor = slotColorAt(timelines.filter((tl) => tl.owner === hit.slot && isColor(tl.kind)), unpackRgba(part.slots[hit.slot]!.color), t, is38)
        const own = unpackRgba((hit.attachment.data['color'] as number | undefined) ?? -1)
        got.forEach((v, k) => {
          expect(Math.abs(v - slotColor[k]! * own[k]!), `${node} @${anim?.name ?? 'setup'} ${t.toFixed(4)} 通道 ${k}`).toBeLessThan(skinned.has(node) ? tolerance.mesh : tolerance.sprite)
        })
        checked.add(node)
      }
    }
  }
  return checked
}

describe('attachment 颜色:乘进节点颜色,颜色曲线按 attachment 颜色缩放', () => {
  // shadow:半透明黑的影子(MC2 race_haibao 的 AAyizi 就是 00000049),slot alpha 动画带贝塞尔
  // swap:同一 slot 两张图颜色不同,中途换图,rgb 动画
  // cloth:有 deform → SkinnedMeshRenderer,颜色烘进顶点色(颜色动画报 loss)
  const json = {
    skeleton: { hash: 'x', spine: '4.1.23', x: 0, y: 0, width: 64, height: 64 },
    bones: [{ name: 'root' }],
    slots: [
      { name: 'shadow', bone: 'root', attachment: 'shadow' },
      { name: 'swap', bone: 'root', attachment: 'a', color: 'ff8080ff' },
      { name: 'cloth', bone: 'root', attachment: 'cloth', color: 'c0c0c0ff' },
    ],
    skins: [{
      name: 'default',
      attachments: {
        shadow: { shadow: { color: '00000049', width: 16, height: 16 } },
        swap: { a: { color: 'ff000080', width: 16, height: 16 }, b: { color: '40c0ffff', x: 20, width: 16, height: 16 } },
        cloth: { cloth: { type: 'mesh', color: 'd1c1a4ff', uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], vertices: [0, 0, 16, 0, 16, 16, 0, 16], hull: 4, width: 16, height: 16 } },
      },
    }],
    animations: {
      blink: {
        slots: {
          shadow: {
            rgba: [
              { color: 'ffffffff', curve: [0.1, 1, 0.3, 1, 0.1, 1, 0.3, 1, 0.1, 1, 0.3, 1, 0.1, 0.9, 0.2, 0] },
              { time: 0.5, color: 'ffffff00', curve: 'stepped' },
              { time: 0.75, color: 'ffffff98' },
            ],
          },
          swap: {
            attachment: [{ time: 0.5, name: 'b' }],
            rgb: [{ time: 0.25, color: 'ffffff', curve: [0.3, 1, 0.4, 0.5, 0.3, 1, 0.4, 0.6, 0.3, 1, 0.4, 0.2] }, { time: 0.75, color: '20ff80' }],
          },
          cloth: { rgba: [{ color: 'ffffffff' }, { time: 1, color: 'ffffff00' }] },
        },
        attachments: { default: { cloth: { cloth: { deform: [{}, { time: 0.5, vertices: [3, 0] }, { time: 1 }] } } } },
      },
    },
  }
  const part = fromJsonText(JSON.stringify(json))
  const atlas = parseAtlas(['p.png', 'size: 64, 64', 'filter: Linear, Linear', 'shadow', '  bounds: 0, 0, 16, 16', 'a', '  bounds: 16, 0, 16, 16', 'b', '  bounds: 32, 0, 16, 16', 'cloth', '  bounds: 0, 16, 16, 16', ''].join('\n'))
  const sources = new Map<string, Image>([['p.png', { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(255) }]])
  const exportWith = (colorSpace?: 'linear' | 'gamma') =>
    exportToUnity(part, atlas, sources, { name: 'c', pixelsPerUnit: 100, renderPipeline: 'urp', ...(colorSpace === undefined ? {} : { colorSpace }) })
  const result = exportWith()
  const textOf = (path: string) => result.files.find((f) => f.path === path)!.content as string

  it('⭐ 每个节点、每个时刻:Unity 画出来的颜色 = Spine 的 slot 颜色 × attachment 颜色', () => {
    const checked = expectNodeColors(part, result.files, 'c', { sprite: 1e-4, mesh: 1.5 / 255 })
    expect([...checked].sort()).toEqual(['cloth', 'shadow', 'swap__a', 'swap__b'])
  })

  it('同一 slot 下颜色不同的两张图,各自一条按自己颜色缩放的曲线;半透明黑的影子 rgb 恒为 0', () => {
    const curves = readFloatCurves(textOf('c@blink.anim'), 'm_Color.')
    const of = (node: string, channel: string) => curves.find((c) => c.path.endsWith(node) && c.attribute === `m_Color.${channel}`)!.keys.map((k) => k.value)
    // swap 的 r:slot 1 → 0x20/255 的曲线,a 乘 1、b 乘 0x40/255
    const a = of('swap__a', 'r')
    const b = of('swap__b', 'r')
    expect(a.length).toBe(b.length)
    a.forEach((v, i) => expect(b[i]).toBeCloseTo((v * 0x40) / 255, 6))
    expect(Math.max(...of('shadow', 'r'), ...of('shadow', 'g'), ...of('shadow', 'b'))).toBe(0)
    expect(Math.max(...of('shadow', 'a'))).toBeCloseTo(0x49 / 255, 6)
  })

  it('⭐ SkinnedMeshRenderer:顶点色 = slot × attachment,Linear 工程换成线性值(Unity 不换算顶点色),Gamma 工程原样', () => {
    const tint = [0xc0 * 0xd1, 0xc0 * 0xc1, 0xc0 * 0xa4].map((v) => v / 255 / 255)
    const colorOf = (r: ReturnType<typeof exportWith>) => parseMesh(r.files.find((f) => f.path === 'c@cloth.asset')!.content as string).colors[0]!
    const linear = colorOf(result)
    const gamma = colorOf(exportWith('gamma'))
    const near = (got: number, want: number) => expect(Math.abs(got - want)).toBeLessThanOrEqual(0.5 / 255 + 1e-9)
    near(linear.r, srgbToLinear(tint[0]!))
    near(linear.g, srgbToLinear(tint[1]!))
    near(linear.b, srgbToLinear(tint[2]!))
    near(gamma.r, tint[0]!)
    near(gamma.g, tint[1]!)
    near(gamma.b, tint[2]!)
    expect(linear.a).toBe(1)
    expect(exportWith('linear').files.find((f) => f.path === 'c@cloth.asset')!.content).toBe(textOf('c@cloth.asset'))
  })

  it('有损的照报:SkinnedMeshRenderer 上的颜色动画 loss;带颜色的 SkinnedMeshRenderer 网格说明按哪种色彩空间写的,不知道就报近似', () => {
    const linear = exportWith('linear')
    expect(linear.issues.some((i) => i.level === 'loss' && i.path === 'color.cloth')).toBe(true)
    expect(linear.issues.some((i) => i.level === 'info' && i.path === 'skinnedMesh' && i.message.includes('Linear'))).toBe(true)
    expect(exportWith('gamma').issues.some((i) => i.level === 'info' && i.path === 'skinnedMesh' && i.message.includes('Gamma'))).toBe(true)
    // SpriteRenderer 上乘常数是精确的,不该多出近似
    expect(linear.issues.filter((i) => i.level === 'approximated')).toEqual([])
    // 不知道工程的色彩空间:按 Linear 写(产物与 linear 相同,上面查过),但要报出来
    expect(result.issues.filter((i) => i.level === 'approximated').map((i) => i.path)).toEqual(['skinnedMesh'])
  })
})

const ATTACHMENT_COLOR_SAMPLES = [
  // 半透明黑的影子(00000049),loop 里 slot alpha 闪烁;之前整块画成不透明的原图
  { rel: 'Spine/NewSpine/SpeedRaceStart/race_haibao', nodes: ['AAyizi1', 'AAyizi2', 'AAcheyi3'] },
  // 烟(ebe3beff),setup 时 slot alpha 0,first_confirm 里淡入淡出
  { rel: 'World/Map7/Spine/35701', nodes: ['Smoke_01', 'Smoke_1__Smoke_01'] },
]
for (const { rel, nodes } of ATTACHMENT_COLOR_SAMPLES) {
  const skel = `E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/${rel}.skel.bytes`
  const atlasPath = `E:/UnityProject/MergeCooking2/MergeCooking2/Assets/Export/${rel}.atlas.txt`
  describe.skipIf(!existsSync(skel) || !existsSync(atlasPath))(`attachment 颜色(MergeCooking2 本地样本 ${rel.replace(/^.*\//, '')})`, () => {
    it('⭐ 带颜色的件:每个时刻 Unity 画出来的颜色 = slot 颜色 × attachment 颜色', () => {
      const part = loadPart(skel)
      const atlas = parseAtlas(readFileSync(atlasPath, 'utf8'))
      const dir = atlasPath.slice(0, atlasPath.lastIndexOf('/'))
      const sources = new Map<string, Image>(atlas.pages.map((p) => [p.name, decodePng(new Uint8Array(readFileSync(`${dir}/${p.name}`)))]))
      const unity = exportToUnity(part, atlas, sources, { name: 'x', pixelsPerUnit: 100, renderPipeline: 'urp' })
      const checked = expectNodeColors(part, unity.files, 'x', { sprite: 1e-4, mesh: 1.5 / 255 })
      for (const n of nodes) expect(checked.has(n), n).toBe(true)
    })
  })
}
