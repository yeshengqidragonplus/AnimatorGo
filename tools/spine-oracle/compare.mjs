// 两份标准答案导出(Program.cs 的输出目录)逐骨骼比:同一个骨架 / 皮肤 / 动画 / 时刻,每根骨骼的世界坐标、朝向、矩阵的线性部分。
// 版本转换就是这么验的:原文件用它那个版本的运行时导一份,转出来的文件用目标版本的运行时导一份,两份拿来比
// (docs/CONSTRAINTS.md 5.1、docs/SPINE-BINARY.md 第 11 节)。
//
// 用法:node tools/spine-oracle/compare.mjs <参照目录> <被比目录> [--by-index] [--top N]
//   默认按导出文件名里的骨架名配对(两边的骨架同名、路径不同);
//   --by-index  两边的清单同序时用:按 index.json 里「第几个骨架 + 皮肤」配对(骨架重名也不怕)
//   --top N     每份导出列出差得最多的 N 组(动画 / 骨骼),默认 3
//
// ⚠️ **一边是 NaN / 无穷(导出里写成 null)算失败,不能跳过。** 跳过的话「约束的 mix 写成了 NaN、受约束的骨骼整个坏掉」
// 这种反而一声不响地通过 —— 中过(2026-11:rotate 那一轮的比对就是这么漏掉的)。两边都是 null 的才跳过。
// 没启用的骨骼(皮肤专属、当前皮肤里没有)运行时不更新,不比。
//
// ⚠️ 看结果时要知道两件和转换无关的事:
//   - 运行时把每条贝塞尔近似成 10 截折线。转换时拆过的曲线(一条变几条)在另一个版本里折线更细,两边差的是折线离真曲线的距离
//   - 两个版本的运行时对约束的更新顺序本来就不同(docs/CONSTRAINTS.md 第 2 节),带约束的骨架两边本来就对不齐
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const [refDir, otherDir] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--top')
const byIndex = args.includes('--by-index')
const top = args.includes('--top') ? Number(args[args.indexOf('--top') + 1]) || 3 : 3
if (refDir === undefined || otherDir === undefined) {
  console.error('用法:node tools/spine-oracle/compare.mjs <参照目录> <被比目录> [--by-index] [--top N]')
  process.exit(2)
}

/** 配对用的名字 → 导出 */
function load(dir) {
  const out = new Map()
  if (byIndex) {
    const order = new Map()
    for (const entry of JSON.parse(readFileSync(join(dir, 'index.json'), 'utf-8'))) {
      if (!order.has(entry.source)) order.set(entry.source, order.size)
      const stem = entry.source.split('/').pop().replace(/\.(skel\.bytes|skel|json)$/, '')
      out.set(`#${order.get(entry.source)} ${stem}${entry.skin === null ? '' : ` [${entry.skin}]`}`, JSON.parse(readFileSync(join(dir, entry.dump), 'utf-8')))
    }
    return out
  }
  for (const name of readdirSync(dir)) {
    // <骨架名>__<路径的哈希>[__skin<n>].json
    const m = /^(.*)__[0-9a-f]{8}(__skin\d+)?\.json$/.exec(name)
    if (m !== null) out.set(m[1] + (m[2] ?? ''), JSON.parse(readFileSync(join(dir, name), 'utf-8')))
  }
  return out
}

const DEG = 180 / Math.PI
const turn = (d) => {
  let r = d % 360
  if (r >= 180) r -= 360
  else if (r < -180) r += 360
  return r
}

const ref = load(refDir)
const other = load(otherDir)
let overallPosition = 0
let overallAngle = 0
let overallLinear = 0
let overallBroken = 0
let failed = 0
for (const [key, a] of ref) {
  const b = other.get(key)
  if (b === undefined) {
    console.log(`✗ ${key}:另一边没有`)
    failed++
    continue
  }
  const rows = []
  let worstPosition = 0
  let worstAngle = 0
  let worstLinear = 0
  let samples = 0
  let timeGap = 0
  let broken = 0
  let brokenWhere = ''
  const boneIndex = new Map(b.bones.map((name, i) => [name, i]))
  const animations = new Map(b.animations.map((x) => [x.name, x]))
  for (const animation of a.animations) {
    const twin = animations.get(animation.name)
    if (twin === undefined || twin.samples.length !== animation.samples.length) {
      console.log(`✗ ${key} / ${animation.name}:另一边${twin === undefined ? '没有这条动画' : `的时刻数不同(${animation.samples.length} / ${twin.samples.length})`}`)
      broken++
      continue
    }
    animation.samples.forEach((sample, k) => {
      const counterpart = twin.samples[k]
      timeGap = Math.max(timeGap, Math.abs(sample.time - counterpart.time))
      samples++
      sample.pose.forEach((p, i) => {
        if (a.active[i] !== 1) return
        const j = boneIndex.get(a.bones[i])
        if (j === undefined || b.active[j] !== 1) return
        const q = counterpart.pose[j]
        const badP = p.some((v) => v === null)
        const badQ = q.some((v) => v === null)
        if (badP !== badQ) {
          broken++
          if (brokenWhere === '') brokenWhere = `${animation.name} / ${a.bones[i]} t=${sample.time}`
          return
        }
        if (badP) return
        const position = Math.hypot(p[4] - q[4], p[5] - q[5])
        // x 轴的朝向(a, c);缩放为 0 的骨骼朝向没意义
        const lengthP = Math.hypot(p[0], p[2])
        const lengthQ = Math.hypot(q[0], q[2])
        const angle = lengthP < 1e-6 || lengthQ < 1e-6 ? 0 : Math.abs(turn((Math.atan2(p[2], p[0]) - Math.atan2(q[2], q[0])) * DEG))
        // 线性部分按 100 像素长折算,和位置的像素数可以放在一起看
        const linear = Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]), Math.abs(p[3] - q[3])) * 100
        worstPosition = Math.max(worstPosition, position)
        worstAngle = Math.max(worstAngle, angle)
        worstLinear = Math.max(worstLinear, linear)
        if (position > 0.5 || angle > 0.5 || linear > 0.5) rows.push({ animation: animation.name, time: sample.time, bone: a.bones[i], position, angle, linear })
      })
    })
  }
  overallPosition = Math.max(overallPosition, worstPosition)
  overallAngle = Math.max(overallAngle, worstAngle)
  overallLinear = Math.max(overallLinear, worstLinear)
  overallBroken += broken
  const ok = rows.length === 0 && broken === 0
  if (!ok) failed++
  console.log(
    `${ok ? '✓' : '✗'} ${key}:${a.animations.length} 条动画 ${samples} 个时刻,位置最多差 ${worstPosition.toFixed(4)} 像素,朝向 ${worstAngle.toFixed(4)}°,线性部分 ${worstLinear.toFixed(4)}(×100)`
      + (timeGap > 0 ? `,时刻差 ${timeGap}` : ''),
  )
  if (broken > 0) console.log(`    一边是 NaN 的:${broken} 处(${brokenWhere})`)
  if (rows.length > 0) {
    // 按 动画 / 骨骼 归组,各取最差的
    const groups = new Map()
    for (const row of rows) {
      const name = `${row.animation} / ${row.bone}`
      const score = Math.max(row.position, row.angle, row.linear)
      const group = groups.get(name)
      if (group === undefined || score > group.score) groups.set(name, { ...row, score, count: (group?.count ?? 0) + 1 })
      else group.count++
    }
    console.log(`    超过 0.5 的:${rows.length} 处,${groups.size} 组(动画 / 骨骼)`)
    for (const [name, g] of [...groups.entries()].sort((p, q) => q[1].score - p[1].score).slice(0, top)) {
      console.log(`    ${name}  t=${g.time}  位置 ${g.position.toFixed(3)}  朝向 ${g.angle.toFixed(3)}°  线性 ${g.linear.toFixed(3)}  (${g.count} 处)`)
    }
  }
}
console.log(`\n${ref.size} 份里 ${failed} 份对不上;位置最多差 ${overallPosition.toFixed(4)} 像素,朝向 ${overallAngle.toFixed(4)}°,线性部分 ${overallLinear.toFixed(4)},一边是 NaN 的 ${overallBroken} 处`)
