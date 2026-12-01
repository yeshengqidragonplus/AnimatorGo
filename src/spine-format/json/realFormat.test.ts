import { describe, expect, it } from 'vitest'
import { fromJsonText } from './fromJson.ts'
import { toJson } from './toJson.ts'
import { readSkeletonPart } from '../binary/readSkeleton.ts'
import { writeSkeleton } from '../binary/writeSkeleton.ts'
import { convertSkeleton } from '../../spine-convert/skel/convert.ts'
import { rangeIn } from '../../spine-convert/clipping.ts'

/**
 * 真实 Spine 导出的 JSON 写法 —— 片段的形状取自真实文件,不是凭文档写的:
 *
 * - 4.1 的 attachment 时间轴、曲线、序列帧:Spine 官方示例 goblins.json / dragon.json(spine-unity 自带)
 * - 4.1 的约束 mix、path 时间轴、隐藏帧、事件:官方示例 spineboy-pro / spineboy-unity / mix-and-match-pro / goblins
 * - clipping 的 end:官方示例 spineboy-pro(4.1);3.8 手头没有带 clipping 的 JSON 导出,按 spine-csharp 3.8 读我们写出的 JSON 的结果定
 * - boundingbox / path / point / clipping 的 color:官方示例 spineboy-unity / hero-pro / spineboy-pro(4.1)
 * - 3.8 的曲线:BloomMatch1 里的 3.8.99 导出(`"curve":0.25,"c3":0.75`)
 * - 3.8 的约束 mix、path 时间轴、隐藏帧:手头的 3.8 导出里没有,按 spine-csharp 3.8 SkeletonJson 的读法写
 *
 * 此前的 JSON 测试只做「我们写 → 我们读」的自洽往返,三处写法错误(4.x 少一层 deform、
 * 4.x 曲线、3.8 曲线)全都过得去 —— 这里的每条都要求**与真实文件逐项相等**。
 */

const skeleton4 = (animations: Record<string, unknown>) =>
  JSON.stringify({
    skeleton: { hash: 'x', spine: '4.1.23', x: 0, y: 0, width: 10, height: 10 },
    bones: [{ name: 'root' }],
    slots: [
      { name: 'wing', bone: 'root', attachment: 'wing' },
      { name: 'cape', bone: 'root', attachment: 'cape' },
    ],
    skins: [
      {
        name: 'default',
        attachments: {
          wing: { wing: { width: 264, height: 589, sequence: { count: 9, digits: 2 } } },
          cape: { cape: { type: 'mesh', uvs: [0, 0, 1, 0, 0, 1], triangles: [0, 1, 2], vertices: [0, 0, 10, 0, 0, 10], hull: 3 } },
        },
      },
    ],
    animations,
  })

describe('4.1 JSON', () => {
  // dragon.json 的 flying:第二帧省略了 delay(沿用 0.0667)和 mode(hold)
  const flying = {
    attachments: {
      default: {
        wing: {
          wing: {
            sequence: [
              { mode: 'loop', delay: 0.0667 },
              { time: 0.6 },
              { time: 0.7333, mode: 'loop', index: 1 },
              { time: 0.8, mode: 'loop', index: 2, delay: 0.0333 },
              { time: 0.9667, index: 7 },
            ],
          },
        },
        // goblins.json 的 dagger:deform 在 attachment 下面还有一层 "deform"
        cape: { cape: { deform: [{ offset: 2, vertices: [1, 2], curve: [0.125, 0, 0.375, 1] }, { time: 0.5 }] } },
      },
    },
    bones: { root: { rotate: [{ value: 10, curve: [0.25, 10, 0.75, 20] }, { time: 1, value: 20 }] } },
  }

  it('sequence 的 delay 缺省沿用上一帧,mode 缺省 hold', () => {
    const part = fromJsonText(skeleton4({ flying }))
    const t = part.animations[0]!.timelines.find((x) => x.kind === 'sequence')!
    const keys = (t.frames[0] as { frames: Record<string, unknown>[] }).frames
    expect(keys.map((k) => k['delay'])).toEqual([0.0667, 0.0667, 0.0667, 0.0333, 0.0333])
    expect(keys.map((k) => k['mode'])).toEqual(['loop', 'hold', 'loop', 'loop', 'hold'])
    expect(part.skins[0]!.slots.find((e) => e.slot === 0)!.attachments[0]!.sequence).toEqual({ count: 9, start: 1, digits: 2, setupIndex: 0 })
  })

  it('曲线是 "curve": [cx1, cy1, cx2, cy2],每个分量 4 个', () => {
    const part = fromJsonText(skeleton4({ flying }))
    const rotate = part.animations[0]!.timelines.find((x) => x.kind === 'rotate')!
    expect(rotate.frames[0]).toMatchObject({ curve: 'bezier', beziers: [[0.25, 10, 0.75, 20]] })
  })

  it('⭐ 写回的 animations 与原文件逐项相等(attachments 多一层 deform / sequence、曲线数组、省略缺省值)', () => {
    const out = toJson(fromJsonText(skeleton4({ flying }))) as { animations: Record<string, unknown> }
    expect(out.animations['flying']).toEqual(flying)
  })

  /**
   * 这一条的依据是运行时(黑盒):把我们写的 JSON 给 spine-csharp 4.1 读,驼峰的 "translateX" 直接报
   * `Invalid timeline type for a bone: translateX`,整个骨架加载不了;改成全小写就读得进,姿势和 .skel 的一致。
   * 骨骼**定义**里的 scaleX / shearX 是驼峰的,只有时间轴的名字是全小写。
   */
  it('⭐ 单轴时间轴的键是全小写的 translatex / scaley …(驼峰的运行时不认);以前写出的驼峰读的时候仍认', () => {
    const drift = {
      bones: {
        root: {
          translatex: [{ value: 3 }, { time: 1, value: 5 }],
          translatey: [{}, { time: 0.5, value: 50, curve: 'stepped' }, { time: 1 }],
          scaley: [{ value: 2 }, { time: 1 }],
          shearx: [{}, { time: 1, value: 10 }],
        },
      },
    }
    const part = fromJsonText(skeleton4({ drift }))
    expect(part.animations[0]!.timelines.map((t) => t.kind)).toEqual(['translateX', 'translateY', 'scaleY', 'shearX'])
    const out = toJson(part) as { animations: Record<string, unknown> }
    expect(out.animations['drift']).toEqual(drift)

    const camel = { bones: { root: { translateX: [{ value: 3 }, { time: 1, value: 5 }], scaleY: [{ value: 2 }, { time: 1 }] } } }
    expect(fromJsonText(skeleton4({ camel })).animations[0]!.timelines.map((t) => t.kind)).toEqual(['translateX', 'scaleY'])
  })

  it('sequence 时间轴能写进 .skel 再读回来(二进制:模式与帧号打包在一个 int 里)', () => {
    const part = fromJsonText(skeleton4({ flying }))
    const back = readSkeletonPart(writeSkeleton(part))
    expect(back.failure).toBeNull()
    const keysOf = (p: typeof part) =>
      (p.animations[0]!.timelines.find((x) => x.kind === 'sequence')!.frames[0] as { frames: Record<string, unknown>[] }).frames
    const a = keysOf(part)
    const b = keysOf(back)
    expect(b.map((k) => [k['mode'], k['index']])).toEqual(a.map((k) => [k['mode'], k['index']]))
    b.forEach((k, i) => {
      expect(k['time']).toBeCloseTo(a[i]!['time'] as number, 5) // .skel 里是 float32
      expect(k['delay']).toBeCloseTo(a[i]!['delay'] as number, 5)
    })
  })

  it('降级到 3.8:sequence 时间轴丢弃并报 loss,attachment 改用 setup 那一帧的图', () => {
    const part = readSkeletonPart(writeSkeleton(fromJsonText(skeleton4({ flying }))))
    const { part: down, issues } = convertSkeleton(part, '3.8')
    expect(down.animations[0]!.timelines.some((t) => t.kind === 'sequence')).toBe(false)
    expect(issues.some((i) => i.level === 'loss' && i.path.includes('sequence'))).toBe(true)

    // 写成 3.8 再读回来,区域名是 wing01 —— 不然 3.8 运行时找不到 "wing" 区域,直接加载失败
    const back = readSkeletonPart(writeSkeleton(down))
    const wing = back.skins[0]!.slots.find((e) => e.slot === 0)!.attachments[0]!
    expect(wing.sequence).toBeNull()
    expect(wing.data['path']).toBe('wing01')
  })
})

describe('4.1 JSON:约束 mix 的连锁缺省、path 时间轴、隐藏帧、事件', () => {
  // spineboy-pro 的约束定义:写了 "mixX": 0,没写 mixY —— 4.1 里 mixY 缺省 = mixX
  const transformDef = {
    name: 'aim-front-arm-transform', order: 10, bones: ['front-upper-arm'], target: 'aim-constraint-target',
    rotation: -180, mixRotate: 0, mixX: 0, mixScaleX: 0, mixShearY: 0,
  }
  // spineboy-unity 的 path 约束
  const pathDef = {
    name: 'spinning guns', order: 2, bones: ['gun'], target: 'gunspath',
    spacingMode: 'percent', spacing: 0.335, mixRotate: 0, mixX: 0,
  }
  const animations = {
    // spineboy-pro 的 aim
    aim: { transform: { 'aim-front-arm-transform': [{ mixRotate: 0.784, mixX: 0, mixScaleX: 0, mixShearY: 0 }] } },
    // mix-and-match-pro 的 dress-up(leg-down-down):大部分帧 mixX/mixY 取缺省 1,个别帧写 mixX
    'dress-up': {
      transform: {
        'aim-front-arm-transform': [
          { mixScaleX: 0, mixShearY: 0 },
          { time: 0.0667, mixX: 0, mixScaleX: 0, mixShearY: 0 },
          { time: 0.3333, mixScaleX: 0, mixShearY: 0, curve: 'stepped' },
          { time: 1.3667, mixX: 0.774, mixScaleX: 0, mixShearY: 0 },
        ],
      },
    },
    // spineboy-unity 的 gun toss:position 的值叫 value;mix 缺 mixY
    'gun toss': {
      path: {
        'spinning guns': {
          position: [{ time: 0.6667 }, { time: 1.6667, value: 2.034 }],
          mix: [
            { time: 0.6667, mixRotate: 0, mixX: 0 },
            { time: 0.7333, curve: 'stepped' },
            { time: 1.5667 },
            { time: 1.6667, mixRotate: 0, mixX: 0 },
          ],
        },
      },
    },
    // goblins 的 walk:隐藏帧不写 name
    walk: { slots: { eyes: { attachment: [{ time: 0.7, name: 'eyes-closed' }, { time: 0.8 }] } } },
    // spineboy-pro 的 run:time 为 0 的事件不写 time
    run: { events: [{ name: 'footstep' }, { time: 0.3667, name: 'footstep' }] },
  }
  const text = JSON.stringify({
    skeleton: { hash: 'x', spine: '4.1.23', x: 0, y: 0, width: 10, height: 10 },
    bones: [
      { name: 'root' },
      { name: 'front-upper-arm', parent: 'root' },
      { name: 'aim-constraint-target', parent: 'root' },
      { name: 'gun', parent: 'root' },
    ],
    slots: [{ name: 'eyes', bone: 'root' }, { name: 'gunspath', bone: 'root' }],
    transform: [transformDef],
    path: [pathDef],
    skins: [{ name: 'default', attachments: {} }],
    events: { footstep: {} },
    animations,
  })
  type Frames = Record<string, unknown>[]
  const timeline = (part: ReturnType<typeof fromJsonText>, anim: string, kind: string) =>
    part.animations.find((a) => a.name === anim)!.timelines.find((t) => t.kind === kind)!.frames as Frames

  it('transform 时间轴:mixY 缺省 = mixX,mixScaleY 缺省 = mixScaleX,其余缺省 1', () => {
    const part = fromJsonText(text)
    expect(timeline(part, 'aim', 'transform')[0]).toMatchObject({
      mixRotate: 0.784, mixX: 0, mixY: 0, mixScaleX: 0, mixScaleY: 0, mixShearY: 0,
    })
    const dress = timeline(part, 'dress-up', 'transform')
    expect(dress.map((f) => [f['mixRotate'], f['mixX'], f['mixY']])).toEqual([[1, 1, 1], [1, 0, 0], [1, 1, 1], [1, 0.774, 0.774]])
    expect(dress.every((f) => f['mixScaleY'] === 0)).toBe(true)
  })

  it('path 时间轴:mix 的 mixY 缺省 = mixX;position / spacing 的值叫 value', () => {
    const part = fromJsonText(text)
    const mix = timeline(part, 'gun toss', 'path2')
    expect(mix.map((f) => [f['mixRotate'], f['mixX'], f['mixY']])).toEqual([[0, 0, 0], [1, 1, 1], [1, 1, 1], [0, 0, 0]])
    expect(timeline(part, 'gun toss', 'path0').map((f) => f['value'])).toEqual([0, 2.034])
  })

  it('约束本身的 mix 同样连锁缺省', () => {
    const part = fromJsonText(text)
    expect(part.transform[0]).toMatchObject({ mixRotate: 0, mixX: 0, mixY: 0, mixScaleX: 0, mixScaleY: 0, mixShearY: 0 })
    expect(part.path[0]).toMatchObject({ mixRotate: 0, mixX: 0, mixY: 0 })
  })

  it('⭐ 写回的 animations 与约束定义都与原文件逐项相等', () => {
    const out = toJson(fromJsonText(text)) as Record<string, unknown>
    expect(out['animations']).toEqual(animations)
    expect(out['transform']).toEqual([transformDef])
    expect(out['path']).toEqual([pathDef])
  })

  it('连锁缺省补出来的 0 写进 .skel 再读回来还是 0', () => {
    const back = readSkeletonPart(writeSkeleton(fromJsonText(text)))
    expect(back.failure).toBeNull()
    expect(back.transform[0]).toMatchObject({ mixY: 0, mixScaleY: 0 })
    expect(back.path[0]).toMatchObject({ mixY: 0 })
    expect(timeline(back, 'aim', 'transform')[0]).toMatchObject({ mixY: 0, mixScaleY: 0 })
  })

  it('本工具早期给 4.x path 写过 `"position": 值`,读的时候仍认', () => {
    const old = JSON.parse(text)
    old.animations = { a: { path: { 'spinning guns': { position: [{ time: 1, position: 5 }] } } } }
    expect(timeline(fromJsonText(JSON.stringify(old)), 'a', 'path0')[0]!['value']).toBe(5)
  })
})

/**
 * clipping 的 `end` 在 JSON 里是 **slot 的名字**,模型里(和 .skel 一样)是 slot 下标。
 *
 * 片段是 spineboy-pro.json(4.1.23-beta,官方示例)的原样。
 * 以前读是 `num(j['end'], 0)`、写是把下标原样写出去,自洽往返一直是绿的:真实文件读成 0(遮罩一直裁到最后),
 * 写出的 JSON 运行时报 `Error reading attachment`、整个骨架加载不了。
 *
 * 运行时这边的依据(黑盒,`tools/spine-oracle --clips`,spine-csharp 3.8 和 4.1 各跑一遍):
 * - MergeCooking2 的 Easter_card / CardBundle_interface(3.8 的 .skel)写成 JSON、再读回写成 .skel,两版运行时读出来的 end slot
 *   都和原 .skel 一样;spineboy-pro.json 经过我们一读一写(JSON / .skel)也还是 dust
 * - 不写 end:读得进,end slot 是 null;名字找不到:整个文件读不进
 */
describe('clipping 的 end:JSON 里是 slot 的名字', () => {
  const clip = {
    type: 'clipping', end: 'dust', vertexCount: 9,
    vertices: [66.76, 509.48, 19.98, 434.54, 5.34, 336.28, 22.19, 247.93, 77.98, 159.54, 182.21, -97.56, 1452.26, -99.8, 1454.33, 843.61, 166.57, 841.02],
    color: 'ce3a3aff',
  }
  const text = (version: string, clipping: Record<string, unknown>) =>
    JSON.stringify({
      skeleton: { hash: 'x', spine: version, x: 0, y: 0, width: 10, height: 10 },
      bones: [{ name: 'root' }],
      slots: [
        { name: 'portal-bg', bone: 'root' },
        { name: 'clipping', bone: 'root', attachment: 'clipping' },
        { name: 'rear-foot', bone: 'root' },
        { name: 'dust', bone: 'root' },
        { name: 'muzzle', bone: 'root' },
      ],
      skins: [{ name: 'default', attachments: { clipping: { clipping } } }],
      animations: {},
    })
  const clipOf = (part: ReturnType<typeof fromJsonText>) => part.skins[0]!.slots[0]!.attachments[0]!
  const written = (part: ReturnType<typeof fromJsonText>) =>
    (toJson(part) as { skins: { attachments: Record<string, Record<string, unknown>> }[] }).skins[0]!.attachments['clipping']!['clipping']

  for (const version of ['4.1.23', '3.8.99']) {
    it(`⭐ ${version}:名字读成下标(dust = 3,不是 0),写回去与原文件逐项相等`, () => {
      const part = fromJsonText(text(version, clip))
      expect(clipOf(part).data['endSlot']).toBe(3)
      // 遮罩到 dust 为止;读成 0 的话(portal-bg 在遮罩前面)会一直裁到最后,把 muzzle 也裁了
      expect(rangeIn([0, 1, 2, 3, 4], 1, clipOf(part).data['endSlot'] as number)).toEqual([2, 3])
      expect(written(part)).toEqual(clip)
    })

    it(`${version}:过一遍 .skel(里面是下标)再写成 JSON 还是名字`, () => {
      const back = readSkeletonPart(writeSkeleton(fromJsonText(text(version, clip))))
      expect(back.failure).toBeNull()
      expect(clipOf(back).data['endSlot']).toBe(3)
      expect((written(back) as { end: unknown }).end).toBe('dust')
    })
  }

  it('本工具以前把下标写进了 JSON(运行时不认),读的时候仍认,写回去是名字', () => {
    const part = fromJsonText(text('4.1.23', { ...clip, end: 3 }))
    expect(clipOf(part).data['endSlot']).toBe(3)
    expect(written(part)).toEqual(clip)
  })

  it('不写 end = 一直裁到最后:记成遮罩自己所在的 slot(.skel 里必须有一个下标)', () => {
    const { end: _end, ...open } = clip
    const part = fromJsonText(text('4.1.23', open))
    expect(clipOf(part).data['endSlot']).toBe(1)
    expect(rangeIn([0, 1, 2, 3, 4], 1, 1)).toEqual([2, 3, 4])
    expect(clipOf(readSkeletonPart(writeSkeleton(part))).data['endSlot']).toBe(1)
  })

  it('end 的名字找不到:当场报错(运行时也拒绝这样的文件)', () => {
    expect(() => fromJsonText(text('4.1.23', { ...clip, end: 'no-such-slot' }))).toThrow(/no-such-slot/)
  })
})

/**
 * boundingbox / path / point / clipping 的 `color`:编辑器里显示用的(nonessential),和 .skel 里 nonessential 的那个 int 是同一个东西。
 * 以前 JSON 这边不读不写:JSON → JSON 丢掉,JSON → 带 nonessential 的 .skel 写成 00000000(全透明的黑)。
 *
 * 片段原样取自官方示例(4.1.23-beta):spineboy-unity 的 gunspath(path,写了 color)、head(boundingbox)、
 * projectile source(point,没写);hero-pro 的 weapon-morningstar-path(加权的 path,没写);spineboy-pro 的 clipping。
 * ⚠️ 写不写不能按「等于缺省值就省略」猜 —— clipping 写的 ce3a3aff 正是缺省值。所以:写了的原样带着,没写的不补;
 * 要写带 nonessential 的 .skel 时才取缺省值(官方 JSON 格式文档的 "Assume … if omitted":boundingbox 60f000ff、
 * path ff7f00ff、point f1f100ff、clipping ce3a3aff;手头带 nonessential 的真实 .skel 里 clipping / path 也都是这两个值)。
 */
describe('boundingbox / path / point / clipping 的 color(编辑器显示用)', () => {
  const real = {
    gunspath: {
      gunspath: {
        type: 'path', closed: true, lengths: [559.93, 1219.46], vertexCount: 6,
        vertices: [169.43, -419.28, 139.24, -43.51, 111.84, 297.59, -220.3, -362.22, -282.74, -117.7, -400, 341.5],
        color: 'ffffffff',
      },
    },
    'head-bb': {
      head: {
        type: 'boundingbox', vertexCount: 6,
        vertices: [-19.14, -70.3, 40.8, -118.07, 257.77, -115.62, 285.16, 57.18, 120.77, 164.95, -5.07, 76.95],
        color: '60ef00ff',
      },
    },
    'projectile source': { 'projectile source': { type: 'point', x: 7.43, y: -0.34 } },
    'weapon-morningstar-path': {
      'weapon-morningstar-path': {
        type: 'path', lengths: [0, 0, 0, 0, 0], vertexCount: 15,
        vertices: [1, 40, -9.12, 0.07, 1, 1, 40, -0.02, 0, 1, 1, 40, 7.9, -0.06, 1, 2, 40, 8.01, 0, 0.5, 41, -7.93, 0, 0.5, 1, 41, -0.03, 0, 1, 1, 41, 8.03, 0.01, 1, 2, 41, 8.17, -0.01, 0.5, 42, -7.76, -0.01, 0.5, 1, 42, -0.05, 0, 1, 1, 42, 8.13, 0.01, 1, 2, 42, 8.26, 0.03, 0.5, 43, -7.68, 0.03, 0.5, 1, 42, 15.92, -0.02, 1, 1, 43, 8.11, -0.08, 1, 1, 43, 8.08, -0.08, 1, 1, 43, 15.13, 0, 1, 1, 40, 72.74, 0.11, 1],
      },
    },
    clipping: {
      clipping: {
        type: 'clipping', end: 'dust', vertexCount: 9,
        vertices: [66.76, 509.48, 19.98, 434.54, 5.34, 336.28, 22.19, 247.93, 77.98, 159.54, 182.21, -97.56, 1452.26, -99.8, 1454.33, 843.61, 166.57, 841.02],
        color: 'ce3a3aff',
      },
    },
  }
  // nonessential = 文件头里有 fps / images(带编辑器信息的导出)
  const text = (nonessential: boolean) =>
    JSON.stringify({
      skeleton: { hash: 'x', spine: '4.1.23', x: 0, y: 0, width: 10, height: 10, ...(nonessential ? { images: './images/', audio: '' } : {}) },
      // 加权的那条 path 引用到 43 号骨骼
      bones: Array.from({ length: 44 }, (_, i) => (i === 0 ? { name: 'root' } : { name: `b${i}`, parent: 'root' })),
      slots: [...Object.keys(real), 'dust'].map((name) => ({ name, bone: 'root' })),
      skins: [{ name: 'default', attachments: real }],
      animations: {},
    })
  type Part = ReturnType<typeof fromJsonText>
  const colors = (part: Part) =>
    Object.fromEntries(part.skins[0]!.slots.map((e) => {
      const c = e.attachments[0]!.data['color'] as number | undefined
      return [part.slots[e.slot]!.name, c === undefined ? null : (c >>> 0).toString(16).padStart(8, '0')]
    }))
  const writtenColors = (part: Part) => {
    const attachments = (toJson(part) as { skins: { attachments: Record<string, Record<string, { color?: string }>> }[] }).skins[0]!.attachments
    return Object.fromEntries(Object.entries(attachments).map(([slot, byKey]) => [slot, Object.values(byKey)[0]!.color ?? null]))
  }

  it('⭐ 写回的 attachments 与原文件逐项相等:写了 color 的照写,没写的不补', () => {
    for (const nonessential of [true, false]) {
      const out = toJson(fromJsonText(text(nonessential))) as { skins: { attachments: unknown }[] }
      // 过一遍 JSON 文本:值是 undefined 的键不算数
      expect(JSON.parse(JSON.stringify(out.skins[0]!.attachments))).toEqual(real)
    }
  })

  it('读进模型:写了的是那个值,没写的没有', () => {
    expect(colors(fromJsonText(text(true)))).toEqual({
      gunspath: 'ffffffff', 'head-bb': '60ef00ff', 'projectile source': null, 'weapon-morningstar-path': null, clipping: 'ce3a3aff',
    })
  })

  it('⭐ 写成带 nonessential 的 .skel:写了的原样,没写的取 Spine 的缺省值(以前全是 00000000)', () => {
    const back = readSkeletonPart(writeSkeleton(fromJsonText(text(true))))
    expect(back.failure).toBeNull()
    const expected = {
      gunspath: 'ffffffff', 'head-bb': '60ef00ff', 'projectile source': 'f1f100ff', 'weapon-morningstar-path': 'ff7f00ff', clipping: 'ce3a3aff',
    }
    expect(colors(back)).toEqual(expected)
    // .skel 里一定有这个颜色,再写成 JSON 就都写出来
    expect(writtenColors(back)).toEqual(expected)
  })

  it('不带 nonessential 的 .skel 里没有这个颜色:读回来没有,写成 JSON 也不写', () => {
    const back = readSkeletonPart(writeSkeleton(fromJsonText(text(false))))
    expect(back.failure).toBeNull()
    expect(Object.values(colors(back))).toEqual([null, null, null, null, null])
    expect(Object.values(writtenColors(back))).toEqual([null, null, null, null, null])
  })
})

describe('3.8 JSON', () => {
  const skeleton38 = (animations: Record<string, unknown>) =>
    JSON.stringify({
      skeleton: { hash: 'x', spine: '3.8.99', width: 10, height: 10 },
      bones: [{ name: 'root' }, { name: 'a', parent: 'root' }],
      slots: [{ name: 'eyes', bone: 'root' }, { name: 'track', bone: 'root' }],
      transform: [{ name: 't', bones: ['a'], target: 'root', rotateMix: 0, translateMix: 0.5 }],
      path: [{ name: 'p', bones: ['a'], target: 'track', translateMix: 0 }],
      events: { hit: {} },
      animations,
    })

  it('约束 mix 缺省都是 1、没有连锁;path 的值键名就是时间轴名;隐藏帧照写 "name": null', () => {
    const anim = {
      slots: { eyes: { attachment: [{ time: 0.5, name: null }] } },
      transform: { t: [{ rotateMix: 0, translateMix: 0.5 }, { time: 1, scaleMix: 0 }] },
      path: { p: { position: [{ position: 3 }, { time: 1 }], mix: [{ rotateMix: 0, translateMix: 0 }, { time: 1 }] } },
      events: [{ name: 'hit' }],
    }
    const part = fromJsonText(skeleton38({ a: anim }))
    const frames = (kind: string) => part.animations[0]!.timelines.find((t) => t.kind === kind)!.frames as Record<string, unknown>[]
    expect(frames('transform').map((f) => [f['mixRotate'], f['mixTranslate'], f['mixScale'], f['mixShear']]))
      .toEqual([[0, 0.5, 1, 1], [1, 1, 0, 1]])
    expect(frames('path0').map((f) => f['value'])).toEqual([3, 0])
    expect(frames('path2').map((f) => [f['mixRotate'], f['mixTranslate']])).toEqual([[0, 0], [1, 1]])
    expect(part.transform[0]).toMatchObject({ mixRotate: 0, mixX: 0.5, mixY: 0.5, mixScaleX: 1, mixScaleY: 1 })

    // 3.8 运行时是 `valueMap["name"]` 硬取 —— 省略 name 会让 3.8 加载时抛异常
    expect((toJson(part) as { animations: Record<string, unknown> }).animations['a']).toEqual(anim)
  })

  it('曲线是 "curve": cx1, "c2": cy1, "c3": cx2, "c4": cy2,缺省 c2=0 c3=1 c4=1', () => {
    // BloomMatch1 的真实写法:{"curve":0.25,"c3":0.75}
    const anim = { bones: { root: { rotate: [{ angle: 5, curve: 0.25, c3: 0.75 }, { time: 1, angle: 9 }] } } }
    const part = fromJsonText(skeleton38({ a: anim }))
    const rotate = part.animations[0]!.timelines.find((x) => x.kind === 'rotate')!
    expect(rotate.frames[0]).toMatchObject({ curve: 'bezier', beziers: [[0.25, 0, 0.75, 1]] })
    expect((toJson(part) as { animations: Record<string, unknown> }).animations['a']).toEqual(anim)
  })
})
