import { fileId } from './ids.ts'
import { MATERIAL_FILE_ID, TEXTURE_FILE_ID } from './writeMaterial.ts'
import { MESH_FILE_ID } from './writeMesh.ts'
import type { RenderPipeline } from './writePrefab.ts'

/**
 * VAT(顶点动画贴图)在 Unity 里的几样资产:一张不带骨骼的网格、数据贴图和图集的 `.meta`、材质、prefab。
 * 数据怎么排、着色器怎么解见 docs/VAT.md;这里只管把它们写成 Unity 认的文件。
 *
 * 网格的顶点流(一个 stream,每顶点 52 字节):
 *
 * | 通道 | 内容 | 格式 |
 * |---|---|---|
 * | Position | setup 姿势的位置(没有着色器时也看得见、点得中;真正的位置在数据贴图里) | float32 × 3 |
 * | TexCoord0 | 图集 uv | float32 × 2 |
 * | TexCoord1 | 数据贴图里的格子:xy = 这个顶点的位置像素(u、帧内第几行),zw = 它所属部件的像素 | float32 × 4 |
 * | TexCoord2 | x = 图集第几页,y = 1 是 additive,zw = 裁它的那个遮罩凸块在数据贴图里的格子(u < 0 = 不裁) | float32 × 4 |
 *
 * 子网格:混合方式(normal + additive / multiply / screen)每换一次是一段,一段一个材质 —— 混合因子是渲染状态,
 * 一次绘制里只能有一组。
 */

/** 着色器 / 脚本在 tools/unity/runtime/ 里的文件名和固定 GUID(`.meta` 里写死的,prefab / 材质靠它认) */
export const VAT_SHADER_GUIDS: Record<RenderPipeline, string> = {
  urp: '7b3e9c1d5a2f4e68b0c4d7a9e1f23a55',
  builtin: '2c8f4a6e1b9d4c37a5e0f3b7d6c81e44',
}
export const VAT_SHADER_FILES: Record<RenderPipeline, string> = {
  urp: 'AnimatorGoVat.shader',
  builtin: 'AnimatorGoVatBuiltin.shader',
}
export const VAT_SCRIPT_GUID = '9e5d2b7a4c1f4b86a3d0e6c9f8b71d22'
export const VAT_SCRIPT_FILE = 'AnimatorGoVat.cs'

export interface VatVertex {
  /** setup 姿势(Unity 单位) */
  readonly x: number
  readonly y: number
  /** 图集 uv(原点左下) */
  readonly u: number
  readonly v: number
  /** 数据贴图里的格子:顶点的 (u, 行)、部件的 (u, 行) */
  readonly cell: readonly [number, number, number, number]
  readonly page: number
  readonly additive: boolean
  /** 裁它的遮罩凸块在数据贴图里的格子 (u, 行);不裁的 u 是 -1 */
  readonly clip: readonly [number, number]
}

/** 子网格:索引缓冲里的一段(从第几个索引起、多少个) */
export interface VatSubMesh {
  readonly start: number
  readonly count: number
}

export interface VatMesh {
  readonly name: string
  readonly vertices: readonly VatVertex[]
  readonly triangles: readonly number[]
  /** 按顺序排满整个索引缓冲;一段一个材质 */
  readonly submeshes: readonly VatSubMesh[]
  /** 全部动画里顶点到过的范围(Unity 单位)—— 网格的包围盒要盖住它,不然相机剔除会把还在画面里的角色剔掉 */
  readonly bounds: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number }
}

function num(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (Number.isInteger(value)) return String(value)
  return String(Number(value.toFixed(7)))
}

function hex(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

const STRIDE = 52

export function writeVatMesh(mesh: VatMesh): string {
  const count = mesh.vertices.length
  if (count === 0) throw new Error(`Mesh "${mesh.name}" 没有顶点`)
  if (mesh.triangles.length % 3 !== 0) throw new Error(`Mesh "${mesh.name}" 的索引数不是 3 的倍数`)
  for (const i of mesh.triangles) if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error(`Mesh "${mesh.name}" 的三角形索引 ${i} 越界`)
  let covered = 0
  for (const s of mesh.submeshes) {
    if (s.start !== covered || s.count <= 0 || s.count % 3 !== 0) throw new Error(`Mesh "${mesh.name}" 的子网格没有按顺序排满索引缓冲`)
    covered += s.count
  }
  if (covered !== mesh.triangles.length) throw new Error(`Mesh "${mesh.name}" 的子网格没有按顺序排满索引缓冲`)

  const dataSize = (count * STRIDE + 15) & ~15
  const data = new Uint8Array(dataSize)
  const view = new DataView(data.buffer)
  mesh.vertices.forEach((v, i) => {
    const o = i * STRIDE
    view.setFloat32(o, v.x, true)
    view.setFloat32(o + 4, v.y, true)
    view.setFloat32(o + 8, 0, true)
    view.setFloat32(o + 12, v.u, true)
    view.setFloat32(o + 16, v.v, true)
    for (let k = 0; k < 4; k++) view.setFloat32(o + 20 + k * 4, v.cell[k]!, true)
    view.setFloat32(o + 36, v.page, true)
    view.setFloat32(o + 40, v.additive ? 1 : 0, true)
    view.setFloat32(o + 44, v.clip[0], true)
    view.setFloat32(o + 48, v.clip[1], true)
  })

  // 顶点不超过 65535 用 16 位索引,超了用 32 位
  const wide = count > 65535
  const index = new Uint8Array(mesh.triangles.length * (wide ? 4 : 2))
  const iv = new DataView(index.buffer)
  mesh.triangles.forEach((t, i) => (wide ? iv.setUint32(i * 4, t, true) : iv.setUint16(i * 2, t, true)))

  const b = mesh.bounds
  const aabb = (indent: string) => [
    `${indent}m_Center: {x: ${num((b.minX + b.maxX) / 2)}, y: ${num((b.minY + b.maxY) / 2)}, z: 0}`,
    `${indent}m_Extent: {x: ${num((b.maxX - b.minX) / 2)}, y: ${num((b.maxY - b.minY) / 2)}, z: 0}`,
  ]
  const channel = (offset: number, dimension: number) => ['    - stream: 0', `      offset: ${offset}`, '      format: 0', `      dimension: ${dimension}`]
  const unused = channel(0, 0)
  // 14 个槽位固定顺序:Position, Normal, Tangent, Color, TexCoord0..7, BlendWeight, BlendIndices
  const channels = [
    ...channel(0, 3),
    ...unused,
    ...unused,
    ...unused,
    ...channel(12, 2),
    ...channel(20, 4),
    ...channel(36, 4),
    ...unused,
    ...unused,
    ...unused,
    ...unused,
    ...unused,
    ...unused,
    ...unused,
  ]
  const emptyPacked = (name: string, ranged: boolean) => [
    `    ${name}:`,
    '      m_NumItems: 0',
    ...(ranged ? ['      m_Range: 0', '      m_Start: 0'] : []),
    '      m_Data: ',
    '      m_BitSize: 0',
  ]

  return [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    `--- !u!43 &${MESH_FILE_ID}`,
    'Mesh:',
    '  m_ObjectHideFlags: 0',
    '  m_CorrespondingSourceObject: {fileID: 0}',
    '  m_PrefabInstance: {fileID: 0}',
    '  m_PrefabAsset: {fileID: 0}',
    `  m_Name: ${mesh.name}`,
    '  serializedVersion: 12',
    '  m_SubMeshes:',
    ...mesh.submeshes.flatMap((s) => {
      // 这一段用到的顶点范围。包围盒每段都给整个角色的:真正的位置是着色器里算的,按 setup 的位置算出来的小盒子没有意义
      let first = count, last = 0
      for (let i = s.start; i < s.start + s.count; i++) {
        const v = mesh.triangles[i]!
        if (v < first) first = v
        if (v > last) last = v
      }
      return [
        '  - serializedVersion: 2',
        `    firstByte: ${s.start * (wide ? 4 : 2)}`,
        `    indexCount: ${s.count}`,
        '    topology: 0',
        '    baseVertex: 0',
        `    firstVertex: ${first}`,
        `    vertexCount: ${last - first + 1}`,
        '    localAABB:',
        ...aabb('      '),
      ]
    }),
    '  m_Shapes:',
    '    vertices: []',
    '    shapes: []',
    '    channels: []',
    '    fullWeights: []',
    '  m_BindPose: []',
    '  m_BoneNameHashes: ',
    '  m_RootBoneNameHash: 0',
    '  m_BonesAABB: []',
    '  m_VariableBoneCountWeights:',
    '    m_Data: ',
    '  m_MeshCompression: 0',
    '  m_IsReadable: 1',
    '  m_KeepVertices: 1',
    '  m_KeepIndices: 1',
    `  m_IndexFormat: ${wide ? 1 : 0}`,
    `  m_IndexBuffer: ${hex(index)}`,
    '  m_VertexData:',
    '    serializedVersion: 3',
    `    m_VertexCount: ${count}`,
    '    m_Channels:',
    ...channels,
    `    m_DataSize: ${dataSize}`,
    `    _typelessdata: ${hex(data)}`,
    '  m_CompressedMesh:',
    ...emptyPacked('m_Vertices', true),
    ...emptyPacked('m_UV', true),
    ...emptyPacked('m_Normals', true),
    ...emptyPacked('m_Tangents', true),
    ...emptyPacked('m_Weights', false),
    ...emptyPacked('m_NormalSigns', false),
    ...emptyPacked('m_TangentSigns', false),
    ...emptyPacked('m_FloatColors', true),
    ...emptyPacked('m_BoneIndices', false),
    ...emptyPacked('m_Triangles', false),
    '    m_UVInfo: 0',
    '  m_LocalAABB:',
    ...aabb('    '),
    '  m_MeshUsageFlags: 0',
    '  m_CookingOptions: 30',
    '  m_BakedConvexCollisionMesh: ',
    '  m_BakedTriangleCollisionMesh: ',
    "  'm_MeshMetrics[0]': 1",
    "  'm_MeshMetrics[1]': 1",
    '  m_MeshOptimizationFlags: 1',
    '  m_StreamData:',
    '    serializedVersion: 2',
    '    offset: 0',
    '    size: 0',
    '    path: ',
    '  m_MeshLodInfo:',
    '    serializedVersion: 2',
    '    m_LodSelectionCurve:',
    '      serializedVersion: 1',
    '      m_LodSlope: 0',
    '      m_LodBias: 0',
    '    m_NumLevels: 1',
    '    m_SubMeshes:',
    ...mesh.submeshes.flatMap(() => ['    - serializedVersion: 2', '      m_Levels:', '      - serializedVersion: 1', '        m_IndexStart: 0', '        m_IndexCount: 0']),
    '',
  ].join('\n')
}

/** 回读(测试用):按写出时的布局把顶点、索引和子网格取回来 */
export function parseVatMesh(yaml: string): { vertices: VatVertex[]; triangles: number[]; submeshes: VatSubMesh[] } {
  const field = (name: string) => new RegExp(`^\\s*${name}: (.*)$`, 'm').exec(yaml)?.[1]?.trim() ?? ''
  const bytes = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (h) => parseInt(h, 16))
  const count = Number(field('m_VertexCount'))
  const data = bytes(field('_typelessdata'))
  const view = new DataView(data.buffer)
  const vertices: VatVertex[] = []
  for (let i = 0; i < count; i++) {
    const o = i * STRIDE
    const f = (at: number) => view.getFloat32(o + at, true)
    vertices.push({ x: f(0), y: f(4), u: f(12), v: f(16), cell: [f(20), f(24), f(28), f(32)], page: f(36), additive: f(40) > 0.5, clip: [f(44), f(48)] })
  }
  const wide = field('m_IndexFormat') === '1'
  const index = bytes(field('m_IndexBuffer'))
  const iv = new DataView(index.buffer)
  const triangles: number[] = []
  for (let i = 0; i < index.length; i += wide ? 4 : 2) triangles.push(wide ? iv.getUint32(i, true) : iv.getUint16(i, true))
  const submeshes: VatSubMesh[] = []
  const pattern = /firstByte: (\d+)\n\s+indexCount: (\d+)/g
  for (let m = pattern.exec(yaml); m !== null; m = pattern.exec(yaml)) submeshes.push({ start: Number(m[1]) / (wide ? 4 : 2), count: Number(m[2]) })
  return { vertices, triangles, submeshes }
}

/**
 * 普通贴图(不是 sprite)的 `.meta`。字段照 writeMeta.ts 里那份 Unity 6000.3 的真实样本,只改用途相关的几项。
 *
 * `data`:VAT 的数据贴图 —— 每个字节都是数据,任何「让图好看」的处理都会把它弄坏:
 * 不做 sRGB 解码(线性)、不压缩、不缩放到 2 的幂、不生成 mipmap、Point 采样、不做透明边缘的颜色扩散(alphaIsTransparency)。
 * `atlas`:图集页 —— 直通 alpha 的普通彩色贴图。
 */
export function writePlainTextureMeta(guid: string, kind: 'data' | 'atlas'): string {
  const data = kind === 'data'
  return [
    'fileFormatVersion: 2',
    `guid: ${guid}`,
    'TextureImporter:',
    '  internalIDToNameTable: []',
    '  externalObjects: {}',
    '  serializedVersion: 13',
    '  mipmaps:',
    '    mipMapMode: 0',
    '    enableMipMap: 0',
    `    sRGBTexture: ${data ? 0 : 1}`,
    '    linearTexture: 0',
    '    fadeOut: 0',
    '    borderMipMap: 0',
    '    mipMapsPreserveCoverage: 0',
    '    alphaTestReferenceValue: 0.5',
    '    mipMapFadeDistanceStart: 1',
    '    mipMapFadeDistanceEnd: 3',
    '  bumpmap:',
    '    convertToNormalMap: 0',
    '    externalNormalMap: 0',
    '    heightScale: 0.25',
    '    normalMapFilter: 0',
    '    flipGreenChannel: 0',
    '  isReadable: 0',
    '  streamingMipmaps: 0',
    '  streamingMipmapsPriority: 0',
    '  vTOnly: 0',
    '  ignoreMipmapLimit: 1',
    '  grayScaleToAlpha: 0',
    '  generateCubemap: 6',
    '  cubemapConvolution: 0',
    '  seamlessCubemap: 0',
    '  textureFormat: 1',
    '  maxTextureSize: 16384',
    '  textureSettings:',
    '    serializedVersion: 2',
    `    filterMode: ${data ? 0 : 1}`,
    '    aniso: 1',
    '    mipBias: 0',
    '    wrapU: 1',
    '    wrapV: 1',
    '    wrapW: 0',
    '  nPOTScale: 0',
    '  lightmap: 0',
    '  compressionQuality: 50',
    '  spriteMode: 0',
    '  spriteExtrude: 1',
    '  spriteMeshType: 1',
    '  alignment: 0',
    '  spritePivot: {x: 0.5, y: 0.5}',
    '  spritePixelsToUnits: 100',
    '  spriteBorder: {x: 0, y: 0, z: 0, w: 0}',
    '  spriteGenerateFallbackPhysicsShape: 1',
    '  alphaUsage: 1',
    `  alphaIsTransparency: ${data ? 0 : 1}`,
    '  spriteTessellationDetail: -1',
    '  textureType: 0',
    '  textureShape: 1',
    '  singleChannelComponent: 0',
    '  flipbookRows: 1',
    '  flipbookColumns: 1',
    '  maxTextureSizeSet: 0',
    '  compressionQualitySet: 0',
    '  textureFormatSet: 0',
    '  ignorePngGamma: 0',
    '  applyGammaDecoding: 0',
    '  swizzle: 50462976',
    '  cookieLightType: 0',
    '  platformSettings:',
    '  - serializedVersion: 4',
    '    buildTarget: DefaultTexturePlatform',
    '    maxTextureSize: 16384',
    '    resizeAlgorithm: 0',
    '    textureFormat: -1',
    `    textureCompression: ${data ? 0 : 1}`,
    '    compressionQuality: 50',
    '    crunchedCompression: 0',
    '    allowsAlphaSplitting: 0',
    '    overridden: 0',
    '    ignorePlatformSupport: 0',
    '    androidETC2FallbackOverride: 0',
    '    forceMaximumCompressionQuality_BC6H_BC7: 0',
    '  spriteSheet:',
    '    serializedVersion: 2',
    '    sprites: []',
    '    outline: []',
    '    customData: ',
    '    physicsShape: []',
    '    bones: []',
    '    spriteID: ',
    '    internalID: 0',
    '    vertices: []',
    '    indices: ',
    '    edges: []',
    '    weights: []',
    '    secondaryTextures: []',
    '    nameFileIdTable: {}',
    '  mipmapLimitGroupName: ',
    '  pSDRemoveMatte: 0',
    '  userData: ',
    '  assetBundleName: ',
    '  assetBundleVariant: ',
    '',
  ].join('\n')
}

export interface VatClip {
  readonly name: string
  readonly firstFrame: number
  /** 帧间隔数(帧数 − 1) */
  readonly intervals: number
  readonly duration: number
  /** 逐帧式的阶梯动画:两帧之间不插值 */
  readonly step: boolean
}

export interface VatMaterialOptions {
  readonly name: string
  readonly renderPipeline: RenderPipeline
  /** 图集页的贴图 GUID,最多 4 页 */
  readonly atlasGuids: readonly string[]
  readonly dataGuid: string
  /** Unity 单位:最小 x、最小 y、宽、高 */
  readonly bounds: readonly [number, number, number, number]
  readonly rowsPerFrame: number
  readonly textureWidth: number
  readonly textureHeight: number
  /** 材质上默认播的那条(没挂脚本、或脚本还没启用时就是它,循环) */
  readonly defaultClip: VatClip
  /** 这个材质画的那一段是什么混合:normal(additive 也在这一段里,靠 alpha 写 0)、multiply、screen */
  readonly blend: VatBlend
  /** 网格里有没有被遮罩裁的部件(开着色器里裁剪的那一支) */
  readonly clip: boolean
}

export type VatBlend = 'normal' | 'multiply' | 'screen'

/**
 * 混合因子(`UnityEngine.Rendering.BlendMode` 的取值),按预乘颜色写,取 Spine 自己的(和正常动画那边 writeMaterial.ts 的
 * BLEND_FACTORS 同一组)。normal 那一组 additive 也能用:预乘颜色照写、alpha 写 0,`One OneMinusSrcAlpha` 就成了 `One One`
 */
export const VAT_BLEND_FACTORS: Record<VatBlend, { readonly src: number; readonly dst: number }> = {
  normal: { src: 1, dst: 10 }, // One, OneMinusSrcAlpha
  multiply: { src: 2, dst: 10 }, // DstColor, OneMinusSrcAlpha
  screen: { src: 1, dst: 6 }, // One, OneMinusSrcColor
}

export function writeVatMaterial(o: VatMaterialOptions): string {
  const tex = (guid: string | undefined) => (guid === undefined ? '{fileID: 0}' : `{fileID: ${TEXTURE_FILE_ID}, guid: ${guid}, type: 3}`)
  const texEnv = (name: string, texture: string) => [`    - ${name}:`, `        m_Texture: ${texture}`, '        m_Scale: {x: 1, y: 1}', '        m_Offset: {x: 0, y: 0}']
  const vec = (name: string, v: readonly number[]) => `    - ${name}: {r: ${num(v[0]!)}, g: ${num(v[1]!)}, b: ${num(v[2]!)}, a: ${num(v[3]!)}}`
  const multi = o.atlasGuids.length > 1
  const c = o.defaultClip
  const factors = VAT_BLEND_FACTORS[o.blend]
  const keywords = [...(o.clip ? ['_VAT_CLIP'] : []), ...(multi ? ['_VAT_MULTI_PAGE'] : [])]
  return [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    `--- !u!21 &${MATERIAL_FILE_ID}`,
    'Material:',
    '  serializedVersion: 6',
    '  m_ObjectHideFlags: 0',
    '  m_CorrespondingSourceObject: {fileID: 0}',
    '  m_PrefabInstance: {fileID: 0}',
    '  m_PrefabAsset: {fileID: 0}',
    `  m_Name: ${o.name}`,
    `  m_Shader: {fileID: 4800000, guid: ${VAT_SHADER_GUIDS[o.renderPipeline]}, type: 3}`,
    `  m_ShaderKeywords: ${keywords.join(' ')}`,
    '  m_LightmapFlags: 4',
    // 每个实例各播各的靠 MaterialPropertyBlock + GPU Instancing
    '  m_EnableInstancingVariants: 1',
    '  m_DoubleSidedGI: 0',
    '  m_CustomRenderQueue: -1',
    '  stringTagMap: {}',
    '  disabledShaderPasses: []',
    '  m_SavedProperties:',
    '    serializedVersion: 3',
    '    m_TexEnvs:',
    ...texEnv('_MainTex', tex(o.atlasGuids[0])),
    ...texEnv('_MainTex1', tex(o.atlasGuids[1])),
    ...texEnv('_MainTex2', tex(o.atlasGuids[2])),
    ...texEnv('_MainTex3', tex(o.atlasGuids[3])),
    ...texEnv('_VatTex', tex(o.dataGuid)),
    '    m_Ints: []',
    '    m_Floats:',
    `    - _DstBlend: ${factors.dst}`,
    `    - _SrcBlend: ${factors.src}`,
    `    - _VatClipOn: ${o.clip ? 1 : 0}`,
    `    - _VatMultiPage: ${multi ? 1 : 0}`,
    '    m_Colors:',
    '    - _Color: {r: 1, g: 1, b: 1, a: 1}',
    vec('_VatBounds', o.bounds),
    vec('_VatClip', [c.firstFrame, c.intervals, c.duration, 1 + (c.step ? 2 : 0)]),
    vec('_VatLayout', [o.rowsPerFrame, 1 / o.textureHeight, 1 / o.textureWidth, 0]),
    vec('_VatTime', [0, 1, 0, 0]),
    '  m_BuildTextureStacks: []',
    '',
  ].join('\n')
}

/** YAML 里的字符串:纯数字、带冒号 / 井号 / 引号、首尾有空格的都要加引号,不然 Unity 读成别的东西 */
function yamlString(s: string): string {
  if (s === '') return ''
  if (/^[A-Za-z_][A-Za-z0-9_ .\-]*$/.test(s) && !/\s$/.test(s) && !/^(true|false|null|yes|no|on|off)$/i.test(s)) return s
  return `'${s.replace(/'/g, "''")}'`
}

export interface VatPrefabOptions {
  readonly name: string
  /** 生成 fileID 的种子(每次导出要一样) */
  readonly seed: string
  readonly meshGuid: string
  /** 每个子网格一个材质,按子网格的顺序(同一个材质可以出现几次) */
  readonly materialGuids: readonly string[]
  readonly clips: readonly VatClip[]
  readonly initialClip: string
}

const COMMON_HEADER = ['  m_ObjectHideFlags: 0', '  m_CorrespondingSourceObject: {fileID: 0}', '  m_PrefabInstance: {fileID: 0}', '  m_PrefabAsset: {fileID: 0}']

/** 一个物体:MeshFilter + MeshRenderer + AnimatorGoVat(渲染器的字段照 writePrefab.ts 里 SkinnedMeshRenderer 那份真实样本) */
export function writeVatPrefab(o: VatPrefabOptions): string {
  const id = { go: fileId(`${o.seed}/go`), transform: fileId(`${o.seed}/tr`), filter: fileId(`${o.seed}/mf`), renderer: fileId(`${o.seed}/mr`), vat: fileId(`${o.seed}/vat`) }
  const docs = [
    [
      `--- !u!1 &${id.go}`,
      'GameObject:',
      ...COMMON_HEADER,
      '  serializedVersion: 6',
      '  m_Component:',
      `  - component: {fileID: ${id.transform}}`,
      `  - component: {fileID: ${id.filter}}`,
      `  - component: {fileID: ${id.renderer}}`,
      `  - component: {fileID: ${id.vat}}`,
      '  m_Layer: 0',
      `  m_Name: ${yamlString(o.name)}`,
      '  m_TagString: Untagged',
      '  m_Icon: {fileID: 0}',
      '  m_NavMeshLayer: 0',
      '  m_StaticEditorFlags: 0',
      '  m_IsActive: 1',
    ],
    [
      `--- !u!4 &${id.transform}`,
      'Transform:',
      ...COMMON_HEADER,
      `  m_GameObject: {fileID: ${id.go}}`,
      '  serializedVersion: 2',
      '  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}',
      '  m_LocalPosition: {x: 0, y: 0, z: 0}',
      '  m_LocalScale: {x: 1, y: 1, z: 1}',
      '  m_ConstrainProportionsScale: 0',
      '  m_Children: []',
      '  m_Father: {fileID: 0}',
      '  m_LocalEulerAnglesHint: {x: 0, y: 0, z: 0}',
    ],
    [
      `--- !u!33 &${id.filter}`,
      'MeshFilter:',
      ...COMMON_HEADER,
      `  m_GameObject: {fileID: ${id.go}}`,
      `  m_Mesh: {fileID: ${MESH_FILE_ID}, guid: ${o.meshGuid}, type: 2}`,
    ],
    [
      `--- !u!23 &${id.renderer}`,
      'MeshRenderer:',
      ...COMMON_HEADER,
      `  m_GameObject: {fileID: ${id.go}}`,
      '  m_Enabled: 1',
      '  m_CastShadows: 0',
      '  m_ReceiveShadows: 0',
      '  m_DynamicOccludee: 1',
      '  m_StaticShadowCaster: 0',
      '  m_MotionVectors: 1',
      '  m_LightProbeUsage: 0',
      '  m_ReflectionProbeUsage: 0',
      '  m_RayTracingMode: 0',
      '  m_RayTraceProcedural: 0',
      '  m_RayTracingAccelStructBuildFlagsOverride: 0',
      '  m_RayTracingAccelStructBuildFlags: 1',
      '  m_SmallMeshCulling: 1',
      '  m_ForceMeshLod: -1',
      '  m_MeshLodSelectionBias: 0',
      '  m_RenderingLayerMask: 1',
      '  m_RendererPriority: 0',
      '  m_Materials:',
      ...o.materialGuids.map((guid) => `  - {fileID: ${MATERIAL_FILE_ID}, guid: ${guid}, type: 2}`),
      '  m_StaticBatchInfo:',
      '    firstSubMesh: 0',
      '    subMeshCount: 0',
      '  m_StaticBatchRoot: {fileID: 0}',
      '  m_ProbeAnchor: {fileID: 0}',
      '  m_LightProbeVolumeOverride: {fileID: 0}',
      '  m_ScaleInLightmap: 1',
      '  m_ReceiveGI: 1',
      '  m_PreserveUVs: 0',
      '  m_IgnoreNormalsForChartDetection: 0',
      '  m_ImportantGI: 0',
      '  m_StitchLightmapSeams: 1',
      '  m_SelectedEditorRenderState: 3',
      '  m_MinimumChartSize: 4',
      '  m_AutoUVMaxDistance: 0.5',
      '  m_AutoUVMaxAngle: 89',
      '  m_LightmapParameters: {fileID: 0}',
      '  m_GlobalIlluminationMeshLod: 0',
      '  m_SortingLayerID: 0',
      '  m_SortingLayer: 0',
      '  m_SortingOrder: 0',
      '  m_AdditionalVertexStreams: {fileID: 0}',
    ],
    [
      `--- !u!114 &${id.vat}`,
      'MonoBehaviour:',
      ...COMMON_HEADER,
      `  m_GameObject: {fileID: ${id.go}}`,
      '  m_Enabled: 1',
      '  m_EditorHideFlags: 0',
      `  m_Script: {fileID: 11500000, guid: ${VAT_SCRIPT_GUID}, type: 3}`,
      '  m_Name: ',
      '  m_EditorClassIdentifier: ',
      ...(o.clips.length === 0
        ? ['  clips: []']
        : ['  clips:', ...o.clips.flatMap((c) => [`  - name: ${yamlString(c.name)}`, `    firstFrame: ${c.firstFrame}`, `    intervals: ${c.intervals}`, `    duration: ${num(c.duration)}`, `    step: ${c.step ? 1 : 0}`])]),
      `  initialClip: ${yamlString(o.initialClip)}`,
      '  loop: 1',
      '  m_Speed: 1',
      '  randomStart: 0',
    ],
  ]
  return `%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n${docs.map((d) => d.join('\n')).join('\n')}\n`
}
