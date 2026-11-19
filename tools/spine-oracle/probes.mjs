// 合成探针:真实骨架覆盖不到的情形,自己造骨架让 Spine 运行时算一遍,当标准答案(docs/CONSTRAINTS.md 第 1 节)。
// 约束求解器里和「非默认继承的骨骼」「运行时留下的局部值」有关的规则就是靠这些定的 —— 真实骨架里这类组合太少、凑不出对照组。
//
// 用法:
//   node tools/spine-oracle/probes.mjs res/spine-oracle-probes
//     → res/spine-oracle-probes/{41,38}/<探针>.json(Spine JSON,各带一个空图集)和 list41.txt / list38.txt(给 Program.cs 的清单)
//   dotnet run --project tools/spine-oracle --artifacts-path <临时目录> -p:SpineCSharp=<4.1 的 spine-csharp> -- res/spine-oracle-probes/41/out res/spine-oracle-probes/list41.txt
//   dotnet run --project tools/spine-oracle --artifacts-path <另一个临时目录> -p:SpineCSharp=<3.8 的 spine-csharp> -- res/spine-oracle-probes/38/out res/spine-oracle-probes/list38.txt
// 之后 src/spine-eval/constraints.probe.test.ts 会拿求解器对这些导出(res/ 不进版本库,本机才有;测试里另嵌了一小份摘出来的)。
//
// 约束在 setup 姿势下也作用,所以探针只有骨骼和约束、没有动画,看导出里的 setup 就够了。
// 每个小装置独立挂在 root 下,骨骼名 = <装置>|<继承模式>|<父骨骼的样子>|<变体>|<序号>|<角色>,测试按名字归组。
// 随机数是固定种子的线性同余,两次生成逐字节相同。
//
// ⚠️ 造的时候避开了「平局」:transform 约束混斜切时,受约束的骨骼和目标一个带镜像一个不带,两轴夹角正好差 180°,
// 往哪边转由 float32 的舍入定(运行时是 float 运算)—— 这种装置不开斜切的 mix,不然对照结果是抛硬币。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MODES = ['normal', 'onlyTranslation', 'noRotationOrReflection', 'noScale', 'noScaleOrReflection']

function rig(seedValue) {
  let seed = seedValue
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const pick = (lo, hi) => Math.round((lo + (hi - lo) * rnd()) * 1000) / 1000
  const bones = [{ name: 'root' }]
  const ik = []
  const transform = []
  let order = 0
  const add = (b) => { bones.push(b); return b.name }
  /** 父骨骼的几种样子:只转 / 不等比 / 镜像 / 祖父不等比(世界矩阵两根轴不垂直)。返回 [要挂上去的骨骼名, 世界矩阵带不带镜像] */
  const parents = {
    rot: (id) => [add({ name: `${id}|P`, parent: 'root', x: pick(-80, 80), y: pick(-80, 80), rotation: pick(-180, 180) }), false],
    non: (id) => [add({ name: `${id}|P`, parent: 'root', x: pick(-80, 80), y: pick(-80, 80), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) }), false],
    flip: (id) => {
      const sx = (rnd() < 0.5 ? -1 : 1) * pick(0.5, 2)
      return [add({ name: `${id}|P`, parent: 'root', x: pick(-80, 80), y: pick(-80, 80), rotation: pick(-180, 180), scaleX: sx, scaleY: -pick(0.5, 2) }), sx > 0]
    },
    shr: (id) => {
      const g = add({ name: `${id}|G`, parent: 'root', x: pick(-80, 80), y: pick(-80, 80), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) })
      return [add({ name: `${id}|P`, parent: g, x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) }), false]
    },
  }
  const locals = {
    plain: () => ({ x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180) }),
    scaled: () => ({ x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) }),
    neg: () => ({ x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180), scaleX: -pick(0.5, 2), scaleY: pick(0.5, 2) }),
    negY: () => ({ x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: -pick(0.5, 2) }),
    sheared: () => ({ x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2), shearX: pick(-30, 30), shearY: pick(-30, 30) }),
  }
  /** 骨骼的世界矩阵带不带镜像:默认继承 / 不继承缩放(noScale)跟着父骨骼,另外三种不跟 */
  const mirrored = (mode, parentMirrored, localKind) => ((mode === 'normal' || mode === 'noScale') && parentMirrored) !== (localKind === 'neg' || localKind === 'negY')
  const ikOf = (id, list, target, extra) => ik.push({ name: `${id}|ik`, order: order++, bones: list, target, ...extra })
  /** mixes:旋转、x、y、缩放 x、缩放 y、斜切(3.8 的位移 / 缩放各只有一个,取 x 那个) */
  const trOf = (id, tag, list, target, mixes, extra = {}) => transform.push({ name: `${id}|${tag}`, order: order++, bones: list, target, ...extra, __mixes: mixes })
  const json = (version) => {
    const is38 = version.startsWith('3.8')
    const tr = transform.map((c) => {
      const { __mixes: m, ...rest } = c
      return is38
        ? { ...rest, rotateMix: m[0], translateMix: m[1] !== 0 ? m[1] : m[2], scaleMix: m[3] !== 0 ? m[3] : m[4], shearMix: m[5] }
        : { ...rest, mixRotate: m[0], mixX: m[1], mixY: m[2], mixScaleX: m[3], mixScaleY: m[4], mixShearY: m[5] }
    })
    return JSON.stringify({ skeleton: { hash: 'probe', spine: version, x: 0, y: 0, width: 0, height: 0 }, bones, slots: [], ik, transform: tr, skins: [{ name: 'default' }], animations: {} }, null, 1)
  }
  return { rnd, pick, bones, add, parents, locals, mirrored, ikOf, trOf, json }
}

/** 继承模式本身:世界矩阵怎么由父骨骼的世界矩阵和自己的局部值得出(只有骨骼) */
function inheritProbe() {
  const r = rig(12345)
  const { pick, add, locals } = r
  const groups = {
    rot: () => ({ rotation: pick(-180, 180) }),
    uni: () => { const s = pick(0.4, 2.5); return { rotation: pick(-180, 180), scaleX: s, scaleY: s } },
    non: () => ({ rotation: pick(-180, 180), scaleX: pick(0.4, 2.5), scaleY: pick(0.4, 2.5) }),
    flipX: () => ({ rotation: pick(-180, 180), scaleX: -pick(0.4, 2.5), scaleY: pick(0.4, 2.5) }),
    flipY: () => ({ rotation: pick(-180, 180), scaleX: pick(0.4, 2.5), scaleY: -pick(0.4, 2.5) }),
    flipXY: () => ({ rotation: pick(-180, 180), scaleX: -pick(0.4, 2.5), scaleY: -pick(0.4, 2.5) }),
    shear: () => ({ rotation: pick(-180, 180), scaleX: pick(0.4, 2.5), scaleY: pick(0.4, 2.5), shearX: pick(-40, 40), shearY: pick(-40, 40) }),
    // 缩放为 0 的父骨骼:x 轴 / y 轴 / 两根都缩没,以及 x 轴只剩一点点(运行时在 0.01 上分支)
    sx0: () => ({ rotation: pick(-180, 180), scaleX: 0, scaleY: 1.5 }),
    sy0: () => ({ rotation: pick(-180, 180), scaleX: 1.5, scaleY: 0 }),
    both0: () => ({ rotation: pick(-180, 180), scaleX: 0, scaleY: 0 }),
    tinyX: () => ({ rotation: pick(-180, 180), scaleX: 0.000004, scaleY: 1.5 }),
    smallX: () => ({ rotation: pick(-180, 180), scaleX: 0.00004, scaleY: 1.5 }),
  }
  for (const [g, make] of Object.entries(groups)) {
    for (let i = 0; i < 3; i++) {
      for (const [lk, makeLocal] of Object.entries(locals)) {
        for (const mode of MODES) {
          const id = `inherit|${mode}|${g}|${lk}|${i}`
          const p = add({ name: `${id}|P`, parent: 'root', x: pick(-100, 100), y: pick(-100, 100), ...make() })
          add({ name: `${id}|B`, parent: p, transform: mode, ...makeLocal() })
          // 祖父有不等比缩放、父骨骼再转:父骨骼的世界矩阵两根轴不垂直。缩放为 0 的那几组不造 —— 父矩阵缩成一条线,
          // 带不带镜像(行列式的正负)由舍入定,不继承缩放的骨骼跟不跟着翻是抛硬币
          if (['sx0', 'sy0', 'both0', 'tinyX', 'smallX'].includes(g)) continue
          const q = add({ name: `inherit|${mode}|${g}+|${lk}|${i}|P`, parent: p, x: pick(-100, 100), y: pick(-100, 100), rotation: pick(-180, 180), scaleX: pick(0.4, 2.5), scaleY: pick(0.4, 2.5) })
          add({ name: `inherit|${mode}|${g}+|${lk}|${i}|B`, parent: q, transform: mode, ...makeLocal() })
        }
      }
    }
  }
  return r
}

/** IK:一根骨骼(五种继承模式 × 压缩 / 拉伸 / uniform × mix)、两根骨骼(上面 / 下面那根是非默认继承;前臂原点落在上臂原点上) */
function ikProbe() {
  const r = rig(20261119)
  const { pick, add, parents, locals, ikOf } = r
  for (const mode of MODES) {
    for (const pc of Object.keys(parents)) {
      for (const mix of [1, 0.6]) {
        for (const flags of ['none', 'compress', 'stretch', 'stretchUniform']) {
          for (const lk of ['plain', 'scaled', 'neg', 'sheared']) {
            for (let i = 0; i < (lk === 'plain' ? 3 : 1); i++) {
              const id = `ik1|${mode}|${pc}|${flags}-${mix}-${lk}|${i}`
              const [p] = parents[pc](id)
              const b = add({ name: `${id}|B`, parent: p, transform: mode, length: 60, ...locals[lk]() })
              add({ name: `${id}|C`, parent: b, x: 60, y: 5, rotation: 20 })
              const far = flags.startsWith('stretch')
              const t = add({ name: `${id}|T`, parent: 'root', x: pick(-1, 1) * (far ? 400 : 60), y: pick(-1, 1) * (far ? 400 : 60) })
              ikOf(id, [b], t, { mix, compress: flags === 'compress', stretch: far, uniform: flags === 'stretchUniform' })
            }
          }
        }
      }
      for (const which of ['upper', 'lower']) {
        for (const variant of ['pos', 'neg', 'stretch']) {
          for (let i = 0; i < 3; i++) {
            const id = `ik2${which}|${mode}|${pc}|${variant}|${i}`
            const [p] = parents[pc](id)
            const u = add({ name: `${id}|U`, parent: p, ...(which === 'upper' ? { transform: mode } : {}), length: 70, x: pick(-30, 30), y: pick(-30, 30), rotation: pick(-180, 180) })
            const l = add({ name: `${id}|L`, parent: u, ...(which === 'lower' ? { transform: mode } : {}), length: 60, x: 70, y: 0, rotation: pick(-90, 90) })
            add({ name: `${id}|C`, parent: l, x: 60, y: 5, rotation: 20 })
            const reach = variant === 'stretch' ? 400 : 100
            const t = add({ name: `${id}|T`, parent: 'root', x: pick(-1, 1) * reach, y: pick(-1, 1) * reach })
            ikOf(id, [u, l], t, { mix: 1, bendPositive: variant !== 'neg', stretch: variant === 'stretch' })
          }
        }
      }
    }
  }
  // 前臂的原点(几乎)落在上臂的原点上;以及前臂长度是 0
  const offsets = { zero: [0, 0], tiny: [0.00005, 0], tinyY: [0, 0.00005], small: [0.001, 0], real: [0.5, 0] }
  for (const pc of ['rot', 'non']) {
    for (const [ok, off] of Object.entries(offsets)) {
      for (const mix of [1, 0.5]) {
        for (const stretch of ['plain', 'stretch']) {
          for (const upperLength of [0, 50]) {
            for (const bend of ['pos', 'neg']) {
              for (let i = 0; i < 2; i++) {
                const id = `ik2zero|normal|${pc}|${ok}-${mix}-${stretch}-${upperLength}-${bend}|${i}`
                const [p] = parents[pc](id)
                const u = add({ name: `${id}|U`, parent: p, length: upperLength, x: pick(-30, 30), y: pick(-30, 30), rotation: pick(-180, 180) })
                const l = add({ name: `${id}|L`, parent: u, length: 60, x: off[0], y: off[1], rotation: pick(-90, 90) })
                add({ name: `${id}|C`, parent: l, x: 60, y: 5, rotation: 20 })
                // 一半够得着、一半够不着
                const reach = i === 1 ? 300 : 40
                const t = add({ name: `${id}|T`, parent: 'root', x: pick(-1, 1) * reach, y: pick(-1, 1) * reach })
                ikOf(id, [u, l], t, { mix, bendPositive: bend === 'pos', stretch: stretch === 'stretch' })
              }
            }
          }
        }
      }
    }
    for (const bend of ['pos', 'neg']) {
      for (let i = 0; i < 4; i++) {
        const id = `ik2nolen|normal|${pc}|${bend}|${i}`
        const [p] = parents[pc](id)
        const u = add({ name: `${id}|U`, parent: p, length: 0, x: pick(-30, 30), y: pick(-30, 30), rotation: pick(-180, 180) })
        const l = add({ name: `${id}|L`, parent: u, length: 0, x: pick(40, 90), y: pick(-50, 50), rotation: pick(-90, 90), scaleX: pick(0.8, 1.2), scaleY: pick(0.8, 1.2) })
        add({ name: `${id}|C`, parent: l, x: 60, y: 5, rotation: 20 })
        const reach = i % 2 === 1 ? 300 : 40
        const t = add({ name: `${id}|T`, parent: 'root', x: pick(-1, 1) * reach, y: pick(-1, 1) * reach })
        ikOf(id, [u, l], t, { mix: 1, bendPositive: bend === 'pos' })
      }
    }
  }
  return r
}

/** 世界空间的 transform 约束:直接作用在各种继承模式的骨骼上;作用完父骨骼又被改;作用完再对同一根骨骼做 IK;每项 mix 单独开(正 / 负、绝对 / relative) */
function transformProbe() {
  const r = rig(5151)
  const { pick, add, parents, locals, mirrored, ikOf, trOf } = r
  const targetOf = (id, name = 'T') => add({ name: `${id}|${name}`, parent: 'root', x: pick(-60, 60), y: pick(-60, 60), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) })
  /** 六个 mix;受约束的骨骼带镜像(目标不带)时不开斜切 —— 见文件开头的「平局」 */
  const mixesOf = (variant, tie) => {
    if (variant === 'rot') return [pick(0.2, 1), 0, 0, 0, 0, 0]
    if (variant === 'pos') return [0, pick(0.2, 1), pick(0.2, 1), 0, 0, 0]
    return [pick(0.2, 1), pick(0.2, 1), pick(0.2, 1), pick(0.2, 1), pick(0.2, 1), tie ? 0 : pick(0.2, 1)]
  }
  for (const mode of MODES) {
    for (const pc of Object.keys(parents)) {
      for (const variant of ['rot', 'all', 'allRel', 'pos']) {
        for (const lk of ['plain', 'sheared', 'neg']) {
          for (let i = 0; i < (lk === 'plain' ? 3 : 1); i++) {
            const id = `tr|${mode}|${pc}|${variant}-${lk}|${i}`
            const [p, parentMirrored] = parents[pc](id)
            const b = add({ name: `${id}|B`, parent: p, transform: mode, length: 60, ...locals[lk]() })
            add({ name: `${id}|C`, parent: b, x: 60, y: 5, rotation: 20 })
            const all = variant.startsWith('all')
            trOf(id, 'tr', [b], targetOf(id), mixesOf(variant, mirrored(mode, parentMirrored, lk)), {
              ...(variant === 'allRel' ? { relative: true } : {}),
              rotation: pick(-90, 90), x: pick(-20, 20), y: pick(-20, 20), scaleX: all ? pick(-0.2, 0.2) : 0, scaleY: all ? pick(-0.2, 0.2) : 0, shearY: all ? pick(-20, 20) : 0,
            })
          }
        }
      }
      // 先约束这根骨骼,后来它的父骨骼又被别的约束改了(4.x:由约束留下的局部值接到新的父矩阵上;3.8:由原始局部值重算)
      for (const variant of ['rot', 'all', 'pos']) {
        for (const lk of ['plain', 'sheared', 'neg']) {
          for (let i = 0; i < (lk === 'plain' ? 3 : 1); i++) {
            const id = `tr+p|${mode}|${pc}|${variant}-${lk}|${i}`
            const [p, parentMirrored] = parents[pc](id)
            const b = add({ name: `${id}|B`, parent: p, transform: mode, length: 60, ...locals[lk]() })
            add({ name: `${id}|C`, parent: b, x: 60, y: 5, rotation: 20 })
            trOf(id, 'tr', [b], targetOf(id), mixesOf(variant, mirrored(mode, parentMirrored, lk)), { rotation: pick(-90, 90), x: pick(-20, 20), y: pick(-20, 20) })
            trOf(id, 'tr2', [p], targetOf(id, 'T2'), [pick(0.3, 1), pick(0.3, 1), pick(0.3, 1), pick(0.3, 1), pick(0.3, 1), 0])
          }
        }
      }
      // 先 transform 约束、再对同一根骨骼做 IK(IK 读的是约束留下的局部值)
      for (const variant of ['rot', 'all', 'pos']) {
        for (const lk of ['plain', 'neg']) {
          for (let i = 0; i < (lk === 'plain' ? 3 : 1); i++) {
            const id = `tr+ik|${mode}|${pc}|${variant}-${lk}|${i}`
            const [p, parentMirrored] = parents[pc](id)
            const b = add({ name: `${id}|B`, parent: p, transform: mode, length: 60, ...locals[lk]() })
            add({ name: `${id}|C`, parent: b, x: 60, y: 5, rotation: 20 })
            trOf(id, 'tr', [b], targetOf(id), mixesOf(variant, mirrored(mode, parentMirrored, lk)), { rotation: pick(-90, 90), x: pick(-20, 20), y: pick(-20, 20) })
            const t2 = add({ name: `${id}|T2`, parent: 'root', x: pick(-150, 150), y: pick(-150, 150) })
            ikOf(id, [b], t2, { mix: 0.5, stretch: i === 1 })
          }
        }
      }
    }
  }
  // 每项 mix 单独开:正 / 负,绝对 / relative,目标带不带镜像 / 斜切(骨骼都是默认继承)
  const targets = {
    plain: () => ({ rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) }),
    mirrored: () => ({ rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: -pick(0.5, 2) }),
    sheared: () => ({ rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2), shearX: pick(-30, 30), shearY: pick(-30, 30) }),
  }
  const items = { rot: 0, x: 1, y: 2, sx: 3, sy: 4, shear: 5 }
  for (const space of ['absolute', 'relative']) {
    for (const pc of ['rot', 'non', 'flip']) {
      for (const [item, slot] of Object.entries(items)) {
        for (const sign of ['pos', 'neg']) {
          for (const tk of Object.keys(targets)) {
            for (let i = 0; i < 2; i++) {
              const id = `mix|${space}|${pc}|${item}-${sign}-${tk}|${i}`
              const [p, parentMirrored] = parents[pc](id)
              // 绝对的斜切:骨骼和目标一个带镜像一个不带就是平局,不造
              if (item === 'shear' && space === 'absolute' && parentMirrored !== (tk === 'mirrored')) continue
              const b = add({ name: `${id}|B`, parent: p, x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) })
              const t = add({ name: `${id}|T`, parent: 'root', x: pick(-60, 60), y: pick(-60, 60), ...targets[tk]() })
              const mixes = [0, 0, 0, 0, 0, 0]
              mixes[slot] = (sign === 'pos' ? 1 : -1) * pick(0.3, 0.9)
              trOf(id, 'tr', [b], t, mixes, { ...(space === 'relative' ? { relative: true } : {}), rotation: pick(-60, 60), x: pick(-20, 20), y: pick(-20, 20), scaleX: pick(-0.3, 0.3), scaleY: pick(-0.3, 0.3), shearY: pick(-25, 25) })
            }
          }
        }
      }
    }
  }
  return r
}

/**
 * 世界空间的约束作用完之后,运行时给骨骼留下的局部值是什么。读法:另放一根挂在 root 下的骨骼 R,用一个**局部空间**的 transform 约束
 * 把 B 的局部值原样拷给它(六个 mix 都是 1)—— R 的世界矩阵就是「B 的局部值摆出来的矩阵」。前一个约束是 none 的那组是读法本身的对照
 * (局部空间的约束不拷 shearX,所以局部值带 shearX 的不放进对照组)。
 */
function appliedProbe() {
  const r = rig(777)
  const { pick, add, parents, locals, ikOf, trOf } = r
  const first = {
    none: null,
    pos: () => [0, pick(0.2, 1), pick(0.2, 1), 0, 0, 0],
    rot: () => [pick(0.2, 1), 0, 0, 0, 0, 0],
    scale: () => [pick(0.2, 1), pick(0.2, 1), pick(0.2, 1), pick(0.2, 1), pick(0.2, 1), 0],
    ik: 'ik',
  }
  const reader = (id, b) => trOf(id, 'read', [add({ name: `${id}|R`, parent: 'root' })], b, [1, 1, 1, 1, 1, 1], { local: true })
  for (const mode of MODES) {
    for (const pc of Object.keys(parents)) {
      for (const fk of Object.keys(first)) {
        for (const lk of Object.keys(locals)) {
          if (fk === 'none' && lk === 'sheared') continue
          for (let i = 0; i < 2; i++) {
            const id = `applied|${mode}|${pc}|${fk}-${lk}|${i}`
            const [p] = parents[pc](id)
            const b = add({ name: `${id}|B`, parent: p, transform: mode, length: 60, ...locals[lk]() })
            const t = add({ name: `${id}|T`, parent: 'root', x: pick(-60, 60), y: pick(-60, 60), rotation: pick(-180, 180), scaleX: pick(0.5, 2), scaleY: pick(0.5, 2) })
            if (first[fk] === 'ik') ikOf(id, [b], t, { mix: pick(0.3, 1) })
            else if (first[fk] !== null) trOf(id, 'tr', [b], t, first[fk](), { rotation: pick(-90, 90), x: pick(-20, 20), y: pick(-20, 20) })
            reader(id, b)
          }
        }
      }
    }
  }
  // 缩放为 0 的骨骼(x 轴缩没了走另一种拆法;阈值 1e-4)
  const zero = { sx0: { scaleX: 0, scaleY: 1.3 }, sx0n: { scaleX: 0, scaleY: -1.3 }, sy0: { scaleX: 1.4, scaleY: 0 }, both0: { scaleX: 0, scaleY: 0 }, tiny: { scaleX: 0.00005, scaleY: 1.2 } }
  for (const mode of ['normal', 'noRotationOrReflection', 'noScale']) {
    for (const pc of ['rot', 'non', 'flip']) {
      for (const fk of ['pos', 'rot']) {
        for (const [zk, scales] of Object.entries(zero)) {
          // x 轴缩没了的骨骼「现在朝哪儿」没有定义(atan2(0, ±0)),转它的约束结果由零的符号定;只剩一点点的转完长度在阈值两边都可能。不造
          if (fk === 'rot' && zk !== 'sy0') continue
          for (let i = 0; i < 2; i++) {
            const id = `applied0|${mode}|${pc}|${fk}-${zk}|${i}`
            const [p] = parents[pc](id)
            const b = add({ name: `${id}|B`, parent: p, transform: mode, length: 60, x: pick(-40, 40), y: pick(-40, 40), rotation: pick(-180, 180), ...scales })
            const t = add({ name: `${id}|T`, parent: 'root', x: pick(-60, 60), y: pick(-60, 60), rotation: pick(-180, 180) })
            trOf(id, 'tr', [b], t, fk === 'pos' ? [0, 0.5, 0.5, 0, 0, 0] : [0.6, 0, 0, 0, 0, 0], { rotation: pick(-90, 90), x: pick(-20, 20), y: pick(-20, 20) })
            reader(id, b)
          }
        }
      }
    }
  }
  return r
}

const out = process.argv[2]
if (out === undefined) {
  console.error('用法:node tools/spine-oracle/probes.mjs <输出目录>')
  process.exit(2)
}
const probes = { inherit: inheritProbe(), ik: ikProbe(), transform: transformProbe(), applied: appliedProbe() }
for (const [dir, version] of [['41', '4.1.23'], ['38', '3.8.99']]) {
  mkdirSync(join(out, dir), { recursive: true })
  const list = []
  for (const [name, probe] of Object.entries(probes)) {
    const file = join(out, dir, `${name}.json`)
    writeFileSync(file, probe.json(version))
    // Program.cs 要在骨架旁边找到同名的图集;探针没有图片,空的就行
    writeFileSync(join(out, dir, `${name}.atlas`), '')
    list.push(file.replace(/\\/g, '/'))
  }
  writeFileSync(join(out, `list${dir}.txt`), list.join('\n') + '\n')
}
for (const [name, probe] of Object.entries(probes)) console.log(`${name}:${probe.bones.length} 根骨骼`)
