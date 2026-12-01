# 开发进度与交接(2026-12-01)

## 产品定位

**2D 骨骼动画的格式转换器,不是编辑器。** 详见 [DECISIONS.md](DECISIONS.md) 开头。

两个具体需求驱动:

1. **Spine 3.8 ⇄ 4.1 批量互转** —— 团队经常要做,以前靠美术手工重导一天
2. **Spine → Unity 2D Animation** —— 目标是**彻底不装 spine-unity 运行时**,
   用 Unity 自带的运行时播;顺带让没有 Spine 授权的人也能改动画、能在 Unity 里做后期

仓库里的编辑器 MVP 是转向之前做的,**代码保留、停止投入**。

## 已完成

### Spine `.skel` 二进制读写(`src/spine-format/binary/`)

- 3.8 与 4.1 都能**读到最后一个字节**(35344/35344、36328/36328)
- 写回**逐字节相同**
- 格式规范是自己整理的:[SPINE-BINARY.md](SPINE-BINARY.md)

⚠️ **字符串表里有重复项**(`"bubble"` 出现 3 次),所以模型里存的是**原始下标**,
不能用 `indexOf` 反查 —— 会写出另一个下标,文件结构合法但内容错位。

### Spine JSON 读写(`src/spine-format/json/`)

`.skel` 与 `.json` 互为编码,两种都能读能写。把 `.skel` 转成 `.json` 是最快的排查手段。

⚠️ **JSON 里没有字符串表**,所以 `skel → json → skel` 只保证结构与数值一致,
不保证逐字节相同。逐字节只适用于 `skel → skel`。

### 版本转换(`src/spine-convert/skel/`)+ 命令行

```bash
pnpm convert <输入路径> --to 4.1 [--out 目录] [--format skel|json] [--dry-run]
```

不覆盖输入,每个产物写出前自动回读自检,同名的图集和它每一页的贴图一并带过去(降级时图集改成 3.8 读得了的旧写法)。

⚠️ rotate 时间轴两个版本的**运行时求值规则**不同(3.8 走最短路径),转换时会改写:升级展开成连续的角度,降级在 3.8 表达不了的段中间插键。
带这种键的时间轴往返不再逐值相同(播放等价)。见下文「版本转换的 rotate」。

### Spine → Unity 2D Animation(`src/spine-convert/unity/`、`src/unity/`)

```bash
pnpm unity <骨架文件或目录> [--out 目录] [--ppu 100] [--dry-run]
```

产出一整套可以直接拖进 `Assets/` 就播的资源:

| 产物 | 内容 |
|---|---|
| `<名字>.png` + `.meta` | **重新烘焙的正立图集**,`.meta` 里带 sprite 矩形、pivot、网格顶点、三角形、骨骼、权重 |
| `<名字>.prefab` + `.meta` | 骨骼 Transform 层级 + 每个 attachment 一个挂图节点 + `SpriteSkin` + `Animator` |
| `<名字>@<动画>.anim` + `.meta` | 每条动画一个,位置/旋转/缩放/显隐/颜色曲线 |
| `<名字>.controller` + `.meta` | 每条动画一个 state,第一条为默认 |

自带 PNG 编解码(`src/unity/png.ts`,只用 Node 的 zlib,没有引第三方图片库)。

**端到端校验**(`export.test.ts`):把产出的 `.meta` 和 prefab **重新读回来**,
照 Unity 的 `SpritePostProcess` + `SpriteSkin` 算一遍,和 Spine 自己的骨架求值比对。
14 个加权网格的顶点最大偏差 **0.75 像素**;不加权网格和 region 四角也各有一条。

两份真实素材的转换结果:

| 素材 | 形状 | 结果 |
|---|---|---|
| MX2_cat | 38 骨骼 / 13 slot / **15 网格** + 3 region / 2 动画 | 近似 1(`head` 有顶点绑了 5 根骨骼,Unity 上限 4)、有损 3(2 条 deform + 1 条逐帧绘制顺序) |
| BBQ_grill | 8 骨骼 / 8 slot / **100 region**、0 网格 / 2 动画 | **零问题** |

两份形状正好互补 —— 一份全是蒙皮网格,一份全是换图。

### ✅ 已在 Unity 里跑通(2026-09-08)

Unity 6000.3 + URP + 2D Animation 13.0.2,`UnityAnimationGo/` 里实测:

```
SpriteSkin 14 个,校验不过 0 个
每个 sprite 的顶点数与写入值逐个吻合(head 70 顶点 / 101 三角,eyelid 56 / 75)
骨骼下标全部在范围内,指不到物体的动画曲线 0 条
```

**画面确认无误** —— 蒙皮网格变形、换图、绘制顺序都对。

### Unity 侧的自检循环

`tools/unity/AnimatorGoVerify.cs` + `pnpm check:unity`。
另外可以用 **Unity batchmode 在本地跑完自检**,不必人工开 Unity:

```bash
Unity.exe -batchmode -quit -nographics -projectPath <工程>           -executeMethod AnimatorGoVerify.Verify -logFile <日志>
```

⚠️ **这一步别省。** Unity 侧有一类问题「只有 Unity 自己知道、而且都不报错」——
曲线 path 指不到物体、`.meta` 里一个空数组让加载器抛异常中断整个循环。
靠人工开 Unity 反馈,一个 bug 要来回三四轮。

### ✅ 535 个真实骨架批量摸底(MergeCooking2)

**535/535 全部转换成功。** 版本分布:`3.8.95 × 534`、`3.8.72 × 1` —— **全是 3.8**,
所以「3.8 的贝塞尔控制点是归一化的」那个修复对这批素材是决定性的,
不修的话 535 个骨架的缓动**全部**是错的。

规模暴露出的问题(都已修):

| 问题 | 表现 |
|---|---|
| 把任意 `.json` 当骨架 | 216 个「失败」里绝大多数是 `areas.json` 这类配置文件,把真失败埋了 |
| **缩放当成全局常数** | `26301` 的 `house` 网格残差 **372 像素**。见 [UNITY-2D.md](UNITY-2D.md) 第 8 节 |

### 还转不过去的东西(按涉及骨架数排,535 个里)

| 骨架数 | 问题 | 性质 |
|---|---|---|
| ~~170 (32%)~~ | ~~**deform 顶点动画**~~ | ✅ **已解**(2026-09-09):走 `SkinnedMeshRenderer` + Blend Shape,见下文与 [UNITY-2D.md](UNITY-2D.md) 第 11 节 |
| 95 | 每顶点 >4 根骨骼 | Unity 的 `BoneWeight` 硬限制 |
| ~~38~~ | ~~网格在绑定姿势下就非刚性~~ | ✅ **已解**:这类网格也走 SkinnedMeshRenderer,Mesh 的绑定矩阵是任意 4×4 |
| ~~29~~ | ~~加权网格之间缩放不一致~~ | ✅ **已解**:同上,Mesh 的顶点与 UV 各自独立 |
| ~~22~~ | ~~clipping 遮罩~~ | ✅ **已解**(2026-10-10):Unity 走 SpriteMask、Godot 走 `clip_children`,见下文 |
| ~~15 / 13~~ | ~~slot 混合模式(additive / multiply)~~ | ✅ **已解**(2026-10-10):之前 Unity 一律按 normal 画、Godot 的 multiply 透明处涂黑,都没报;见下文 |
| ~~6~~ | ~~attachment 自己的颜色~~ | ✅ **已解**(2026-10-10):之前 Unity 导出一声不响丢掉,见下文 |
| 20 | 贝塞尔控制点贴端点 | 退化为线性 |
| ~~16~~ | ~~逐帧绘制顺序~~ | ✅ **已解**(2026-09-10):挪过位的 slot 每条动画一条 `m_SortingOrder` 阶梯曲线,见 [UNITY-2D.md](UNITY-2D.md) 第 12 节 |
| ~~9~~ | ~~`transformMode` 非默认继承~~ | ✅ **已解**(2026-11-19):按 Spine 里的姿势烘成关键帧、继承模式改成默认,见下文 |
| ~~6~~ | ~~linkedmesh(共享网格)~~ | ✅ **已解**(2026-09-23):导出前展开成独立网格,118 处全部展开,见 [UNITY-2D.md](UNITY-2D.md) 第 14 节 |
| ~~3~~ | ~~IK / transform / path 约束~~ | ✅ **已解**(2026-11-15):烘成受约束骨骼的关键帧,见下文。⚠️ 这一行的「3」是早期按报告条目数的,实际 538 个骨架里 **78 个**带约束 |

### deform 到底动多大(2026-09-08 摸底,1118 条时间轴)

「deform 只是微小的呼吸起伏,丢了看不出」—— **这个猜测被数据否了。**
把每条 deform 时间轴的最大顶点偏移算出来:

| 最大偏移 | 时间轴 | 骨架 |
|---|---|---|
| < 1 px | 38 | 23 |
| 1 – 5 px | 51 | 27 |
| 5 – 20 px | 355 | 94 |
| 20 – 50 px | 312 | 88 |
| **≥ 50 px** | **362** | **75** |

170 个骨架里 **128 个**的最大偏移 ≥ 20 px,只有 1 个在 5 px 以下。
极端的如 `Map3/17701` 的 `first_confirm`:1817 px 宽的网格,顶点偏移 1793 px ——
整个建筑「出现」的动作全靠 deform。`NewSpine/wave` 14 条动画全是 deform 做的波浪,
转过去就是一张静止图。

**「整块变换」能不能用一根辅助骨骼精确还原?** 对每帧拟合平移 / 相似 / 仿射变换(容差 0.5 px):

| 性质 | 时间轴 | 骨架 |
|---|---|---|
| 整块平移 / 旋转缩放 / 仿射 | 177 | — |
| **真·自由形变(顶点各走各的)** | **515** | **137** |
| 多骨骼加权网格上的 deform(未分析) | 402 | 51 |

全部 deform 都是整块变换、一根辅助骨骼就能精确还原的骨架只有 **10 个**。
所以「只处理刚性情形」这条捷径几乎没有覆盖面;要做就得做真·逐顶点。

已挑 5 个转进 `UnityAnimationGo/Assets/AnimatorGo/` 供肉眼对比:
`wave`(全靠 deform)、`blackrichwoman`(骨骼 + 63 条加权网格 deform 的典型角色)、
`17701` / `13901`(地图建筑,非加权大幅 deform)、`customer_1`(≤ 14 px,轻度)。

### Blend Shape 路线的排查结论(2026-09-09)

排查脚本 [tools/unity/AnimatorGoProbe.cs](../tools/unity/AnimatorGoProbe.cs):用 Unity 自己的 API
造出带蒙皮 + 形变目标的 Mesh、SkinnedMeshRenderer、动画曲线,存成资产拿 YAML,并做数值验证。
编辑器占着 UnityAnimationGo 时,把 `Packages/` `ProjectSettings/` `Assets/Settings/` 拷到临时目录
另起一个工程跑 batchmode(**Q7 要渲染,不能加 `-nographics`**)。Unity 6000.3.2f1,全部通过:

| 问题 | 结论 |
|---|---|
| Blend Shape 增量与蒙皮的顺序 | **加完再蒙皮**,与 Spine 同序(反向假设误差 1.41,正向 0) |
| 权重是否线性 | 是,50 = 半个增量 |
| 每顶点 >4 根骨骼 | 6 根全部参与蒙皮,误差 0。**但工程 Quality 的 `skinWeights` 必须是 Unlimited**,默认 4 根时误差 0.6 |
| ⚠️ 真实工程的 Quality 设置 | UnityAnimationGo 六档里 Low/Medium/High 是 **2 根**,Very High 4 根,只有 Ultra 是 Unlimited;MergeCooking2 三档是 2 / 4 / 2 根。SkinnedMeshRenderer 按 `m_Quality: 0`(Auto)走会被**降到 2 根**,比 SpriteSkin 还差。导出时写 `m_Quality: 4`(Bone4,每渲染器上限就是 4)。⚠️ 2026-10-08 实测:**工程的 Skin Weights 是上限,Bone4 盖不过**,档位 2 根就只用 2 根 —— 这里原来以为写 Bone4 就够了。>4 根只有在工程 Quality 为 Unlimited 时才成立 —— 要像认渲染管线那样从 `ProjectSettings/QualitySettings.asset` 读出来再决定报不报 approximated |
| 绑定矩阵里的非等比缩放 | 保留,误差 0(SpriteSkin 的「只有 TR」限制是 2D 包自己的,不是 Unity 的) |
| `m_SortingOrder` 能否打关键帧 | **能**,SpriteRenderer 和 SkinnedMeshRenderer 都能;Animation 窗口里列出 SpriteRenderer 的;2.5 取整成 3 |
| `blendShape.<名>` 曲线 | 能驱动权重;`.anim` 里 `attribute: blendShape.shape0`,`classID: 137` |
| SkinnedMeshRenderer 用 URP `Sprite-Unlit-Default`,与 SpriteRenderer 按 `sortingOrder` 互通 | **是**(渲染到 RenderTexture 读像素验证)。同 order 时 Sprite 在上 —— 别打平 |
| Mesh `.asset` 的 YAML | 拿到样本。顶点流 3 个 stream:位置 float32×3;颜色 UNorm8×4 + UV float32×2;权重 UNorm16×4 + 骨骼下标 UInt16×4(只放归一化后的前 4 根)。**>4 根的完整权重另存 `m_VariableBoneCountWeights`**(每顶点起始字偏移表 + 总字数 + (骨骼 u16, 权重 UNorm16) 列表)。形变目标稀疏存在 `m_Shapes`(只存非零顶点 + 下标)。`nameHash` 和曲线绑定哈希都是 **CRC32**。`m_BoneNameHashes` 可以为空 |

MC2 数据侧(458 条加权网格上的 deform,脚本在会话 scratchpad):

- 偏移确实是**每影响一份、在各自骨骼的局部空间**(338 条的下标范围超过顶点数×2,只能这么解释)
- 同一顶点各影响的偏移换到世界空间**并不一致**:setup 姿势下 21.8% 的(顶点×帧)分歧 >0.5 px,
  关键帧时刻的姿势下仍有 12%。所以 Blend Shape 的「单一绑定空间增量」**不能直接抄某个 dᵢ**
- 正确做法是**按关键帧时刻的姿势反解**:M(Pₖ)·δ = Δₖ,其中 M = Σ wᵢ Bᵢ(Pₖ) Bᵢ(S)⁻¹,Δₖ 是 Spine 在
  该时刻的世界偏移。关键帧时刻由此精确;**关键帧之间**与 Spine 的分歧:中位 0、90 分位 0.18 px、
  99 分位 1.5 px,458 条里 431 条 <0.5 px,最大 20 px(`female_lead` 一条)。这就是该方案要报的
  approximated 量级
- 规模:有 deform 的网格 624 个,形变目标合计 5695;433 个网格 ≤5 个目标,9 个 >100
  (`race_haibao` 几个 4 顶点小网格逐帧打了 200–400 个键)
- 反解 δ 需要一个**姿势求值器**(时间 → 每根骨骼的世界矩阵)。排查脚本里写了个不含约束、
  不含非默认继承模式的版本;正式实现应进 `core/`,VAT 以后也吃它

顺带发现两处**此前的说法不对**,已改:IK 的提示说「位置已烘进曲线」,但代码里没有 IK 求解;
逐帧绘制顺序判为「做不到」,实测能做。

### ✅ deform → SkinnedMeshRenderer + Blend Shape 已实现(2026-09-09)

排查完用户把子决策交给我定(见 [DECISIONS.md](DECISIONS.md)),当天做完。四块:

| 模块 | 文件 | 验证 |
|---|---|---|
| 姿势求值器 | `src/spine-eval/pose.ts` | 单测:父子链、继承模式、3.8/4.x 两种贝塞尔、第一帧之前用 setup |
| Mesh `.asset` 写入器 | `src/unity/writeMesh.ts`(+ `crc32.ts`) | 与 Unity 样本同构的网格写出再回读,顶点流 / 可变根数权重 / 形变目标 / 绑定矩阵逐个对上;6 顶点 256 字节与样本一致 |
| 材质、prefab 里的 SkinnedMeshRenderer | `src/unity/writeMaterial.ts`、`writePrefab.ts` | Unity batchmode 加载 |
| 分流 + 反解增量 + 权重曲线 | `src/spine-convert/unity/export.ts` | ⭐ 两条端到端用例:把写出的 Mesh / prefab / `.anim` 读回来,按 Unity 的规则(前 4 根归一、加完再蒙皮)算顶点,与 Spine 的 deform 求值比,关键帧时刻 <0.5px —— MX2_cat 的不加权 eyelid,和 MC2 `customer_1` 的加权网格(本地样本,存在才跑) |

Unity 6000.3 batchmode 自检(临时工程,`AnimatorGoVerify.cs` 新增 `CheckSkinnedMeshes`,
并对 `blendShape.<名>` 曲线查 Mesh 里真有这个目标):

```
MX2_cat / customer_1 / blackrichwoman / wave / 17701 / 13901
SpriteSkin 41 个全部 Ready;SkinnedMeshRenderer 59 个、形变目标 373 个,有问题 0;
所有曲线都指到物体;AnimatorGo 自检:全部通过 ✅
```

这六个也已转进 `UnityAnimationGo/Assets/AnimatorGo/`。

**用户肉眼对比 blackrichwoman(2026-09-10)抓出两个与 deform 无关的老 bug,已修:**

| 现象 | 原因 | 修法 |
|---|---|---|
| 海盗帽上叠着生日帽和圣诞围巾 | **所有皮肤的 attachment 全部导出且全亮**。Spine 一次只有一套皮肤生效,Unity 没有皮肤概念 | 先做成「一次只导一套」;当天升级为「全部导进一个 prefab + Animator 皮肤层」,见下文 |
| `stand` 里五套眼睛、四张嘴叠在一起 | 所有挂图节点初始全亮,只靠 attachment 时间轴关;没有该时间轴的动画里就全亮 | 初始显隐按 setup pose:同一 slot 只亮 `attachmentName` 那一个(现在在渲染器 `m_Enabled` 上) |

同时确认了 blackrichwoman 的 6 条动画都用 drawOrder 把右手提到脸前面(+28 层),静态顺序下
手会被脸挡住、`angry` 里手表消失 —— **这就是用户说的「场景里好的,运行起来不对」**:setup 姿势
手臂不交叉,一动就交叉、层级就错。当天做掉:`src/spine-eval/drawOrder.ts` 按 Spine 规则铺出完整
顺序,挪过位的 slot 在**每条**动画里都写 `m_SortingOrder` 阶梯曲线(没挪的动画写 setup 值,
不依赖 Write Defaults 还原)。SpriteRenderer(212)与 SkinnedMeshRenderer(137)都能被驱动(排查过)。

**用户在 Play 里指认「脸上叠加的东西」是 `face4`(2026-09-10)—— 根因是预乘 alpha。**
`face4` 是生气时脸上的红晕,几乎全是半透明笔触,setup 时 alpha 0、`angry` 里 alpha 1,颜色曲线没错。
错的是贴图:Spine 导给 spine-unity 的图集**默认预乘 alpha**(量了 MC2 全部样本和 MX2_cat,半透明像素
里没有一个通道大于 alpha),Unity 的 sprite 材质按直通 alpha 混合,rgb 被乘了两次 alpha → 半透明部件
发黑,红晕成了深色叠加物;实心图只在边缘一圈暗边,所以 MX2_cat「看起来完美」。
修法:烘焙前按像素判断并还原成直通 alpha(`src/spine-convert/unity/alpha.ts`),报 info。
这一类「只有半透明多的部件才露馅」的问题,靶子是 Spine 里靠 alpha 藏/显的部件(眼白、眼睫、红晕)。

**✅ 2026-09-10 用户在对比场景 Play 里确认:blackrichwoman / blackrichwoman@Pirate 已正常。**
今天四个 bug(皮肤全导出、挂图节点初始全亮、逐帧绘制顺序没转、预乘 alpha)全是
「setup 姿势看不出、一播就露馅」的,靠三张截图 + 在 Hierarchy 里指认叠加物是谁(`face4`)定位。
**以后验产物一律要 Play 起来看,静态对比不算数;** 我这边用 `AnimatorGoRender.cs` 自己渲,不等截图。

**对比场景的间距是写死的 12 单位,这对真实素材远远不够。** 用渲染工具量了各 prefab 播完所有动画
实际占到的范围(Unity 单位,ppu 100):blackrichwoman 宽 17.4、高 30.4(图集缩放 k=7.7,骨架单位
本来就是像素的 7.7 倍);17701 宽 22.5;wave 宽 17.9。12 单位间距一播就互相甩到对方身上 ——
用户「运行起来脸上有叠加的东西」很可能就是隔壁 prefab 的部件。`摆一个对比场景` 改成先逐条动画采样、
按实际范围排,相机也按总范围框。**摆多个 prefab 对比时别再手写间距。**

**Animator 窗口开着时,进 Play / 重编译都会让 `UnityEditor.Graphs.Edge.WakeUp` 报一次 NRE** ——
编辑器自身的老毛病,与产物无关(controller 结构与能正常用的版本一致)。关掉 Animator 窗口就没了。

**新工具 `tools/unity/AnimatorGoRender.cs`**:把产物的动画在编辑器里逐帧渲成 PNG(`SampleAnimation`
+ 手动推 SpriteSkin 蒙皮 + 相机渲到 RenderTexture),我自己能看,不用等人截图。
环境变量选 prefab / 动画 / 采样数;`ANIMATORGO_RENDER_DEBUG=1` 顺带写每帧亮着的渲染器占图上哪块,
用来认「图上这块是谁」。⚠️ 每条动画要换一个干净的实例 —— `SampleAnimation` 不会把上一条动画动过、
这一条没动的属性还原(Animator 的 Write Defaults 会),复用实例会把上一条的表情带进来,
第一版就这么误判了一次「多出一只手」。

~~另一个边界:跨度 < 64px 的加权网格不参与缩放分流,`Valentines_flower1/2`、`WestCowboy-sign`
这几个小件缩放差 50% 却留在 SpriteSkin 路径。~~ **查下来不是缺口**(2026-09-23):这句当时只看了缩放比,
没看另一条判据。这几个小件的绑定残差 5~19 像素,一直被「绑定姿势非刚性」分流到 SkinnedMeshRenderer。
MC2 全部 31 个「跨度 < 64、缩放差 > 2%」的网格:24 个残差超标已分流,剩下 7 个缩放差 × 跨度都 < 1 像素、
残差 < 0.5 像素 —— 是整数裁剪框的量化噪声,留在 SpriteSkin 是对的(挪去 SkinnedMeshRenderer 反而会丢 slot 颜色动画)。
加了回归用例钉住。

全盘复查(8098 个骨架、22221 个留在 SpriteSkin 的混合加权网格)用的是**与姿势无关的误差上界**
`max_v Σ wᵢ |fitᵢ(lᵢ/k) − v|` —— Unity 与 Spine 的顶点差 = Σ wᵢ Bᵢ(t)·eᵢ,骨骼刚体时模长不超过它。
setup 残差是各影响**加权后**的,误差可以互相抵消,动起来就不抵消了,所以只看 setup 不够。
跨度 < 64 的最大上界 **1.4 像素**(包括缩放比差 9% 的 `hair/9_behind` 这类 —— 「缩放差 × 跨度」是粗估,
逐骨骼拟合吸收了大半)。

**上界太松,判据不用改**:上界超阈值的 15 个网格(多为跨度 ≥ 64),拿姿势求值器把每条动画按 1/60 秒逐帧算
Unity 与 Spine 的顶点差(两边同一套骨骼姿势,只量绑定这一项):

| 网格 | 上界 | 动画实测最大 | setup 残差 |
|---|---|---|---|
| `clown_npc` / `biyan`(78px) | 9.45 | **1.00** | 1.00 |
| `fan` / `fan2_3`(99px) | 8.51 | **0.76** | 0.76 |
| `daoju_tanhuang` / `1`(236px) | 7.69 | **1.49** | 1.93 |

14 个动画里都不超阈值,实测几乎就等于 setup 残差 —— 各影响的误差方向高度相关,动起来并不「不抵消」。
唯一超的是 `7051_03_19` 那块 621px 的地毯:`first_confirm` 第 0 帧 14.1px(阈值 12.4),那一刻骨骼放大了,
误差跟着放大,占显示尺寸的比例仍约 2%。**所以残差判据保持 setup 残差不变。**

### ✅ 运行时换皮肤:一个 prefab 装全部皮肤 + Animator 皮肤层(2026-09-10)

难点是 Spine 的皮肤是运行时查表(键名 → 当前皮肤 → 默认皮肤),Unity 没有这张表,
一个节点要同时满足「换图时间轴说这个键名亮着」和「属于当前皮肤」两个条件。

方案:**两个互相独立的显隐开关 + Animator 分层,零运行时脚本**。先用探针在 Unity 里验过,再实现。

| 开关 | 谁控制 | 对应 Spine |
|---|---|---|
| 渲染器 `m_Enabled` | 基础层:换图时间轴的阶梯曲线(从现在的 `m_IsActive` 挪过去) | 时间轴按键名亮灭 |
| GameObject `m_IsActive` | 皮肤层(override,权重 1):每套皮肤一个状态,一条静态 clip 把所有皮肤节点设好 | `SetSkin()` |

切皮肤 = `animator.Play("皮肤名", 1)`。被新皮肤覆盖的默认皮肤节点由皮肤 clip 一并关掉。

探针 `tools/unity/AnimatorGoProbeSkin.cs`(Unity 6000.3,渲染到 RenderTexture 读像素)8 项全过:
SpriteRenderer / SkinnedMeshRenderer 的 `m_Enabled` 都能被曲线驱动且 Animation 窗口里选得到;
皮肤层只管 `m_IsActive`,切状态立即生效、切回也对、不干扰基础层;被皮肤层灭掉的物体,
基础层对它渲染器的曲线在重新点亮后仍生效;两个开关确实是 AND。

⚠️ 探针里踩的坑:**别用 Transform 的单分量曲线**(如 `m_LocalPosition.z`)撑 clip 长度 ——
Animator 会把没写的分量当 0 写进去,把物体挪到原点。

实现(`export.ts` / `writePrefab.ts` / `writeController.ts`):

- 所有皮肤的 attachment 都建节点;具名皮肤的节点名带 `@皮肤名`(同一 slot 同键名的围巾在三套皮肤里各一个节点)
- 换图时间轴的阶梯曲线从 GameObject `m_IsActive` 挪到渲染器 `m_Enabled`(SpriteRenderer classID 212 /
  SkinnedMeshRenderer 137);setup pose 的初始显隐也写在渲染器上。**单皮肤骨架也这么写**,
  两种编码并存不值得,而且视觉上等价
- 每套皮肤一条静态 clip `<骨架>@skin@<皮肤>`,只写所有挂图节点的 `m_IsActive`:属于该皮肤的亮,
  默认皮肤里被它同 slot 同键名盖住的灭,其余皮肤的灭
- controller 加第 1 层 `Skin`(override,权重 1),每套皮肤一个 state,默认 state = `--skin` 或默认皮肤
- `--skin` 只定初始皮肤,不再过滤;产物名不再带后缀。单皮肤骨架没有皮肤层、没有皮肤 clip
- `AnimatorGoRender` 跳过皮肤 clip,`ANIMATORGO_RENDER_SKIN=<皮肤>` 在 animator 模式下走
  `animator.Play(皮肤, 1)`,和游戏里那一行一模一样;`AnimatorGoVerify` 顺带校验皮肤 clip 的绑定
- 贴图按皮肤拆(用户问的):默认皮肤 `<骨架>.png`,每套具名皮肤 `<骨架>@skin@<皮肤>.png`,共用的图归默认。
  零脚本模式下**不会让运行时少加载**(prefab 硬引用全部 sprite),收益是归档与按皮肤打包
- **带脚本模式 `--skins script`**(用户定:零脚本是默认,带脚本是选项):根节点挂 `AnimatorGoSkins`
  (`tools/unity/runtime/`,CLI 拷到 `<out>/AnimatorGoRuntime/` 一次,`.cs.meta` 固定 GUID),换装件的
  sprite / 材质在 prefab 里留空,组件存路径 + GUID + sprite 名,`SetSkin("Pirate")` 切到才加载、切走可卸。
  加载走静态委托 `LoadAsset`(打包后接自家资源系统,编辑器里没接就走 AssetDatabase)。没有皮肤层与皮肤 clip。
  `AnimatorGoVerify` 对组件管的空 sprite / 空材质不报错,并把运行时脚本的 GUID → 路径 → 类的解析链打出来;
  `AnimatorGoRender` 用 `SendMessage("SetSkin")` 切,与运行时同一条路。Unity 里三套皮肤渲染确认(见下)
- ⚠️ **验带脚本模式时踩的坑:batchmode 工程路径含 8.3 短名(`ZHE~1.HUA`)时,Assembly-CSharp 的 MonoScript
  全部挂不上类**,组件成 missing script,连 Unity 自己 `SaveAsPrefabAsset` 都写出 `m_Script: {fileID: 0}`;
  用最小工程做对照 + 换长路径重跑定位的(`class=Foo`)。已记进 CLAUDE.md

验证:MX2_cat 单皮肤用例改查渲染器 `m_Enabled`、无皮肤层;blackrichwoman 本地用例查 6 套皮肤的节点、
初始亮灭、皮肤 clip 的内容、controller 两层与默认 state、动画 clip 不碰 `m_IsActive`。
Unity batchmode 自检 + `angry` 三套皮肤各渲两帧肉眼看(见下)。

顺带解掉的:绑定姿势非刚性(38 个骨架)、加权网格缩放不一致(29 个)—— 同样的网格路径。
顺带发现的:`wave` 的 deform 打在 `path` attachment 上(路径约束用),不参与渲染,报 info 跳过。

代价(都报出来):这些网格上的 slot 颜色动画丢弃(SkinnedMeshRenderer 没有 `m_Color`);
每顶点 >4 根仍截到 4(渲染器写 Bone4,且受工程 Skin Weights 上限);关键帧之间与 Spine 的分歧 >0.5px 时报 approximated
(2026-10-08 起改走逐帧修正,见下文)
(`wave` 最大 1.3px)。

## 未完成

路线已定(2026-09-09,见 [DECISIONS.md](DECISIONS.md)):**Spine → Unity 先做正常动画,
VAT(GPU 顶点动画贴图)是终局、以后做。** 两个出口现在都有了(VAT 2026-12-01 做完)。下面按依赖顺序:

1. ~~**Cocos 的收尾**~~ 收完了(2026-11-14)。
   ~~像素级和 Unity 的渲染工具逐帧比~~ **不做**(2026-11-14 用户定):要防的东西已经被端到端测试(按引擎规则读回来和 Spine 逐点比)
   和针对性探针(在真引擎里读像素和公式比)盖住了,理由见 [DECISIONS.md](DECISIONS.md)「黄金测试」的复议
   ~~多个角色重叠时 Sorting2D 全局排序会交错~~ 已做(2026-11-11):排序边界 `AnimatorGoSortingBoundary`,见下文
   ~~multiply / screen 的像素验证~~ 已做(2026-11-06),顺带修了染色 slot 的偏差,见下文
   ~~原生平台(JSB)的适配~~ 已做(2026-11-06),见下文
   ~~加权网格 / deform / 遮罩的脚本组件~~ 已做(2026-11-06),见下文
   ~~Cocos 原生节点 + 动画剪辑,等用户装好 Cocos Creator 再开始~~ 已开始(2026-11-03)
2. `.skel` 里往返验不出的区域:path 约束里同类型字段的语义顺序(字节布局已由 99 个真实文件确认,
   见 [SPINE-BINARY.md](SPINE-BINARY.md) 第 9 节)
3. ~~**VAT 出口**~~ 已做(2026-12-01):`pnpm vat`(Spine 直出)和 `pnpm from-unity --to vat`(Unity 的正常动画烘焙),同一个烘焙器。
   一张网格 + 一张数据贴图,CPU 不算骨骼;约束 / 非默认继承 / 斜切 / 任意多根骨骼 / deform 都精确。真 Unity 里和正常动画
   逐像素比过(MX2_cat、blackrichwoman、BBQ_grill 平均不到 100 个像素不同)。clipping 遮罩、multiply / screen 同一天补上了
   (遮罩在着色器里裁,还是一次绘制;multiply / screen 各自一段子网格,多几次绘制)。
   ⚠️ GPU Instancing 实际合没合批、真正的内置管线工程都还没验;手机只把着色器交叉编译过,没实跑。见 [VAT.md](VAT.md)

4. ~~`pnpm convert` 3.8 → 4.1 的旋转~~ 已做(2026-11-15),两个方向都改了,见下文「版本转换的 rotate」。做的时候带出来两条降级方向的缺口:
   - ~~`pnpm convert --to 3.8` 不转图集~~ 已做(2026-11-15),见下文「降级转图集」
   - ~~降级时别的时间轴的「首尾取值相同、中间有起伏」段;往返时「各分量曲线形状不同」的误报~~ 位移 / 缩放 / 斜切的已做(2026-11-18),
     见下文「降级:位移 / 缩放 / 斜切的曲线」。⚠️ 还剩:**slot 颜色、约束 mix** 的这两种段照旧只留一条 / 不动(报 loss,本机 6 条时间轴);
     **在时间上折返的贝塞尔**(时间控制点出界到不单调,29 万段里 401 段)劈不了,两个分量形状不同的报 loss(22 条);
     **X、Y 两个轴的约束 mix 不一样**的 3.8 放不下(77 个约束 + 22 条时间轴,报 loss)
5. ~~**Cocos 切动画不回 setup**~~ 已做(2026-11-26):每条剪辑都给「任何一条剪辑动过的属性」打键,自己没有键的补一个 setup 值的键
   (骨骼、换图、颜色、先后都算)。真引擎里实测:修之前 MX2_cat 从 swim 切到 idle 有 14 个节点留着上一条动画的状态(前爪换不回来),
   修之后 7 个探针场景里播完 A 切 B 和直接播 B 逐节点一致。见 [COCOS.md](COCOS.md) 第 4 节

~~跨度 < 64px 的加权网格不参与缩放分流~~ 查下来不是缺口,见上文。
~~Unity SkinnedMeshRenderer 的绑定误差~~ 已修(2026-10-08),见下文。
~~Godot 的逐帧修正轨道~~ 已换成「同一根骨骼挂多根辅助子骨骼」(2026-10-08),顺带补上了**静默截断**:Polygon2D 每顶点只用
4 根骨骼,之前导出不报、测试也看不出(MergeCooking2 里 90 个骨架,最大 11.2 像素);现在挑留哪 4 根并拟合,最大 2.9 像素且都报。
见 [GODOT.md](GODOT.md) 第 6 节。
~~Unity 曲线帧之间的误差~~(运行时重采样带权切线,几像素)用户定不改(2026-10-08),见 DECISIONS.md。
~~工程 Quality 的 Skin Weights 没读~~ 已做(2026-10-08):导出时逐档查,截到走 SkinnedMeshRenderer 的网格就报。
~~Godot 导出~~ 中转模型 → Godot 已做完(2026-09-28),见下文。
~~Unity 产物 → 中转模型~~ 已做完(2026-10-08),接上 Godot 写出器就是 Unity → Godot,见下文。

### ✅ VAT 出口(2026-12-01)

`pnpm vat <骨架>`(Spine 直出)和 `pnpm from-unity <Unity 角色目录> --to vat`(Unity 的正常动画烘焙)。全文见 [VAT.md](VAT.md)。

- **产物**(`<名字>_vat/`):一张网格 `.asset` + 一张数据贴图 + 重新烘的图集 + 一个材质 + 一个 prefab(MeshFilter + MeshRenderer +
  `AnimatorGoVat`)。没有 multiply / screen 的角色整个一次绘制,CPU 不算骨骼、不跑 Animator;播放脚本没有 Update,只在换动画时写一次 MaterialPropertyBlock
- **烘的是求值器算出的最终顶点位置**(`spine-convert/unity/vat.ts`),所以正常动画路线上要近似的东西这里都精确:约束、非默认继承、
  斜切、每顶点任意多根骨骼、deform。两个来源走同一个烘焙器 —— Unity 的那条是「读成中转模型 → 烘」,和 `--to godot|cocos` 同一个入口
- **绘制顺序**靠网格里三角形的先后;会挪位的 slot 在网格里排几份、每一刻只亮一份(`layersOf`,各帧顺序的公共超序列)。
  阶梯跳变的顶点在数据里标「不插值」;additive 和 normal 同一次绘制(预乘颜色,alpha 写 0)
- **做不到的**:一个 VAT 只有一套皮肤;动画之间不能过渡、运行时没有骨骼(挂点跟不了)、事件不转

**clipping 遮罩和 multiply / screen(同一天补上,用户提的)**:

- **multiply / screen**:混合因子是渲染状态,一次绘制只能有一组 —— 按绘制顺序排好后混合方式每换一次另起一段子网格、一段一个材质
  (混合因子取 Spine 的)。结果是精确的,代价是多几次绘制:Easter_card 7 次,1+4Title / hot_air_balloon 3 次,导出时报。
  先摸了底才定的:想过「multiply 的图是灰的就能并进同一次绘制」,真实骨架里 7 个 multiply 的 slot 没有一个是纯灰的,没做
- **遮罩在着色器里裁**(`vatClip.ts`),不走模板缓冲,还在同一次绘制里:多边形拆成凸块(每块最多 16 个顶点)也烘进数据贴图,被遮的部件
  每个凸块排一份几何,顶点着色器算到每条边的有向距离、片元里在外面的丢掉。谁被裁跟着当时的绘制顺序和遮罩挂没挂着走(正常动画那边
  只能按 setup 的范围);多边形跟着骨骼、deform 动。摸底的 14 个遮罩 11 个是凸的(一块,不用多排几何)
- **顺带修了烘焙的取样时刻**:每一帧比整点晚 0.1 毫秒取(`VAT_SAMPLE_NUDGE`)。整帧上的键存成 float32 后可能比整点晚一丁点,
  在整点取样的话换图 / 绘制顺序平白晚一帧。是这次在 Unity 里比图比出来的:BBQ_grill 逐帧换图的烟有的帧画的是上一帧的图
  (差 15073 个像素),改完 158

**验证**:`vatEval.ts` 是着色器的 TypeScript 版,端到端测试把写出的网格和数据贴图读回来按它算顶点 / 颜色 / 画了哪些 / 先后 / 混合 /
被遮罩裁剩的范围,和 Spine 求值逐帧比(12 个样本 + 合成用例,71 条,0.25 像素 / 1 个灰阶以内)。真 Unity 里(URP,batchmode)用
`tools/unity/AnimatorGoRenderVat.cs` 把 VAT 和正常动画的 prefab 同一个相机各渲一张逐像素比(720×720,差 48 个灰阶以上才算,平均):
Easter_card(遮罩 + multiply)8 个像素 —— 补上之前是 82106;1+4Title(带颜色的 multiply)22;Order_Collect(遮罩 + 绘制顺序)29;
MX2_cat 32;blackrichwoman 32;BBQ_grill 62;CardBundle_interface(凹遮罩拆成 4 块)300,都在物体边缘,块与块之间没有缝。
race_haibao 561、hot_air_balloon 2042、wave 8703:差在正常动画那边已知的损失上(丢掉的颜色动画、每顶点截成 4 根骨骼、影子的透明度动画)。
内置管线的着色器和 URP 的逐像素一样(204 帧里 0 个像素超阈值)。两个着色器按 D3D11 / GLES3 / Vulkan / Metal 交叉编译,80 个变体都编得过
(`AnimatorGoRenderVat.CompileShaders`;这个检查本身用一个故意塞进去的错验过)。64 个实例各播各的,渲出来是对的(分段之前验的)。

⚠️ **没验到的**:GPU Instancing 实际合没合批(batchmode 里 `UnityStats` 全是 0,只确认了材质开着 instancing、渲染结果对;
分成几段的角色按排序规则推合不了,也没验);内置管线的着色器只在 URP 工程里跑过,没在真正的内置管线工程里跑;
手机(GLES / Vulkan / Metal)只交叉编译过,没实跑。

### ✅ 降级:位移 / 缩放 / 斜切的曲线,单轴时间轴,约束的 mix 时间轴(2026-11-18)

4.x 每个分量一条曲线,还能把 X、Y 拆成两条单轴时间轴;3.8 只有双轴的、两个分量共用一条归一化曲线。全文见 [SPINE-BINARY.md](SPINE-BINARY.md) 第 11 节。

- **两个分量各自的曲线拟合成共用的一条**(`spine-convert/skel/sharedCurve.ts`):取变化大的分量的形状,别的分量逐点量差多少,超过容差就从中间劈开再来。
  容差每个分量位移 0.25 像素、缩放 0.001、斜切 0.05°。本机 1338 个 4.x 骨架里 235 个、1461 条时间轴要插键(12408 个,这三族时间轴的键总数 +2.8%),
  0 段贴不上。一并解决「形状不同」(以前只留一条、报 loss)和「首尾相同中间有起伏」(以前那个分量不动)
- **X、Y 两条单轴时间轴合成一条**(19 个骨架、87 处):以前各转成一条双轴的,3.8 里后一条把前一条整个盖掉(运行时实测位移差 100 像素),只报了句「近似」
- **判据换成「取值差多少」**:以前按「归一化之后形状是不是同一条」判,4000 多条 loss 里大半差得看不出(取值几乎不变的分量);
  MX2_cat 4.1 → 3.8 的 12 条 loss 全是这种,现在 0 条;从 3.8 升上来的再降回去一个键都不加
- ⚠️ **修了一个两个方向都有的真 bug:transform / path 约束的 mix 时间轴转版本之后写进去的是 NaN**(帧上的字段名跟着版本走,转换时没改)。
  4.x → 3.8 本机 31 个骨架、409 条;3.8 → 4.x 85 条。运行时里受约束的骨骼整个是 NaN。3.8 放不下的(X、Y 两个轴的 mix 不一样)现在报 loss,
  约束定义里的也报(77 个约束,以前静默;Middle_aged_female 的一根骨骼因此差 467 像素)
- ⚠️ **修了 JSON 的单轴时间轴键名**:Spine 的是全小写(`translatex`),我们读写都按驼峰 —— 写出的 JSON 运行时直接报错、加载不了,
  真实 JSON 里的单轴时间轴读进来被悄悄丢掉
- **验证**:求值器(精确曲线)全部 1338 个骨架、87 万个采样时刻,位移每个分量 ≤ 0.25 像素、缩放 ≤ 0.001、斜切 0.03°、旋转 0.0005°;
  两个版本的运行时比受影响的 235 个骨架(329 份):位置差 ≤ 1 像素的从 59 份到 227 份,一边算出 NaN 的从 41 份到 2 份(剩下 2 个是 3.8 运行时自己把 IK 链算成 NaN)。
  还差得多的都带约束(两个版本运行时的约束规则本来就不同)或者有已经报了的 loss
- ⚠️ **之前 rotate 那一轮的运行时比对漏了 NaN**:脚本把一边是 NaN 的骨骼跳过了。`tools/spine-oracle` 的清单现在也能放 `.json`(走运行时的 JSON 读取器)

### ✅ 降级转图集(2026-11-15)

4.0 换了图集文本的写法(`bounds:` / `offsets:`,缺省值不写),3.8 的运行时只认旧的。`pnpm convert --to 3.8` 以前原样拷图集 ——
骨架转对了,配着新写法图集的产物在 3.8 运行时里也加载不了。全文见 [SPINE-BINARY.md](SPINE-BINARY.md) 第 10 节。

- **降级时把新写法改成旧写法**(`spine-convert/skel/atlasFormat.ts`):只按文本换写法,数字原样带过去;旧写法每一行都要有、顺序固定,
  缺的补缺省值。升级不用动(4.x 的运行时两种都读)。`pma` / `scale` 旧写法里没有位置,去掉并报 info;放不下的自定义键报 loss
- **贴图按图集每一页点名的带**:以前只带和骨架同名的那一张,多页图集第二页起的贴图(`waiter_2.png` …)没带过去。两个方向都改了
- **验证**(`tools/spine-oracle` 加了 `--atlas` 模式,让运行时把图集读进来、导出每个区域):本机 985 个真实的新写法图集(32999 个区域),
  原文件 3.8 的运行时一个都读不进,转完全部读得进;每个区域的位置、uv、裁剪、原始尺寸、旋转角度、页属性和 4.1 的运行时读原文件的逐项相同。
  76 个真实的 4.x 骨架用 `pnpm convert --to 3.8` 转完,产物原样给 3.8 的运行时,全部加载成功
- ⚠️ 两个版本的运行时自己对旋转区域的记法不同(3.8 的宽高是摆正后的、4.1 的是图集里占的),别拿这几个字段跨版本比

### ✅ 版本转换的 rotate(2026-11-15)

3.8 的运行时相邻两个旋转关键帧走最短路径,4.x 写多少转多少;`pnpm convert` 以前两个方向都照抄值,差到 180° 以上的两帧在另一个版本里
多转一圈 / 反着转(实测 Stage_rewards 的 bone6 朝向最多差 180°)。全文见 [CONSTRAINTS.md](CONSTRAINTS.md) 5.1。

- **3.8 → 4.x 展开成连续的角度**:先展开再换算贝塞尔;阶梯键的下一帧照原值写。本机 5510 个 3.8 骨架里 318 个、2640 条时间轴
- **4.x → 3.8 插键**(用户定的,不是只报有损):差到 180° 以上的段每一步压到 175° 以内;贝塞尔段把三次曲线按参数拆成几截,曲线本身不变。
  1338 个 4.x 骨架里 76 个、240 条时间轴,插 672 个键
- **验插键时逼出来的另一种 3.8 表达不了的段**:首尾取值相同、中间有起伏的贝塞尔(3.8 的曲线是「百分比 × 首尾差值」)。以前整段不动、没报;
  rotate 的同样插键拆开(80 个骨架、471 条时间轴),别的时间轴报 loss
- **折不折按 float32 的差值定**(`rotationTurns38`,拿运行时实测的):正好卡在 ±180° 上的两帧按双精度判会判反。求值器和引擎导出的展开一起改了
- **降级的文件头 hash 写空字符串**:以前写 null,3.8 的运行时读到直接抛异常 —— `--to 3.8` 的 `.skel` 产物以前在 3.8 运行时里一个都加载不了
- **验证**(两个版本的运行时各读各的文件,逐骨骼比世界矩阵):3.8 → 4.1,MergeCooking2 带这种键的 10 个骨架从「541 像素 / 180°」到
  「0.0011 像素 / 0.0024°」;再转回 3.8 是 0.0004 像素。4.1 → 3.8,76 个骨架里朝向差超过 45° 的从 91 份到 0 份;精确曲线下每根骨骼的
  局部旋转最多差 0.0005°。⚠️ 拆过的贝塞尔段两个运行时之间不是逐点相同(运行时的 10 截折线近似,拆开后更细),最多 13.3°、多数不到 2°
- ⚠️ **往返不再逐值相同**(播放等价):3.8 → 4.x → 3.8 回来的值差整圈,4.x → 3.8 → 4.x 回来多了键。没有这种键的时间轴照旧

### ✅ 约束烘成关键帧(2026-11-15)

IK / transform / path 约束以前三个引擎都没转(受约束的骨骼停在自己的关键帧上)。现在导出前由 `spine-convert/prepare.ts` 烘成
受约束骨骼的关键帧,三个导出器共用,后面的写出器看到的是一副没有约束的普通骨架。全文见 [CONSTRAINTS.md](CONSTRAINTS.md)。

- **用得比以为的多**:MergeCooking2 的 538 个骨架里 78 个带约束(IK 33、transform 68、path 4),不是 3 个。MX2_cat 的前爪以前是塌的
- **求解器自己写,对照 Spine 运行时的输出**(`tools/spine-oracle` 调用户工程里的 spine-csharp,只当黑盒):3.8 全盘 771 个骨架
  787 份全部 ≤ 0.31 像素;4.x 没有非默认继承的 373 份全部 ≤ 0.07 像素(⚠️ 这两个数后来查出有漏的,见下一节)。规则里好几条文档上没有:约束之后后代重算时 3.8 丢掉以前的
  约束结果、4.x 留着;transform 约束负的 mix 旋转 / 位移照算、缩放不生效(⚠️ 只是 3.8;4.x 照算);非均匀缩放的两骨 IK 取椭圆交点;path「落在哪一段」只往前找
- **烘焙对照运行时**(烘完按普通骨骼动画求值,整帧时刻):3.8 的 787 份里 772 份 ≤ 0.5 像素,最大 0.79。逼出来的四个坑:
  局部值要由最终的世界矩阵反解(7042_01_02 差 2408 像素)、阶梯要保留(joker_1 是逐帧式的阶梯动画)、
  世界空间的约束 + 父骨骼缩放不均匀要改挂(wave 丢了斜切差 300 多像素)、烘出了动作的通道每条动画都写(Cocos 换剪辑不回 setup)
- **顺带修了一个和约束无关的导出 bug**:3.8 的旋转走最短路径,相邻两帧差到 180° 以上的(MC2 里 10 个骨架、70 处)三个引擎之前
  都多转了一圈,没有报。导出前改写成连续的角度
- **三个引擎里都渲过**:MX2_cat(4 IK + 2 transform)和 wave(path)。Cocos 里把 Spine 这边算出的网格轮廓叠到截图上对
- 没做的:path 的非匀速 / 间距 fixed / 方向 chain(没样本,报 loss);局部空间的 transform 约束做了但没对照过(没样本);
  ~~非默认继承仍是近似~~(2026-11-19 做了,见下面);皮肤专属的约束按初始皮肤烘一份

### ✅ 约束求解器:非默认继承、运行时留下的局部值(2026-11-19)

起因:验版本转换时拿「求值器(带约束)对运行时」比,fish / fishing / Male_chef / NovicePack 四个 4.x 骨架差 61 ~ 424 像素。
四个是同一个原因 —— 约束的目标挂在「不继承旋转」的骨骼下面,求值器把非默认继承按默认算,而当时的比对只跳过了这些骨骼自己和后代。
全文见 [CONSTRAINTS.md](CONSTRAINTS.md) 第 1、2 节。

- **五种继承模式都按 Spine 的规则算**(`pose.ts` 的 `exactInherit`,求解器默认开):不继承旋转 = 父骨骼的缩放沿它实际的朝向加上去、
  不转不镜像;不继承缩放 = x 轴取「局部旋转方向经父矩阵变换后的方向」。`poseAt` 默认不变(引擎的节点只有完整继承)
- **合成探针**(`tools/spine-oracle/probes.mjs`):真实骨架凑不出对照组的组合自己造骨架让运行时算,四个探针两万多根骨骼,
  两个版本的运行时都对上(≤ 0.05 像素)。靠它定出来的:运行时在世界空间的约束之后留下的局部值不是精确反解(一律按默认继承、
  丢斜切的长度和镜像);IK 的「还差多少度」只折一次 ±360°;scaleX 为负的骨骼不压不拉;relative 的位移加的是目标的世界位置
- **顺带查出当时漏掉的四条**(都是真实骨架,基线就对不上):4.x 负的缩放 mix **照算**(3.8 不生效 —— 原来那条规则是照 3.8 定的;
  furry 一家、sit_fatwoman 差 37 像素);path chain scale 间距为负时方向取切线(7037_01_18 反着 180°);两根骨骼的 IK 上臂长度为 0
  退化成一根(summergirl);前臂长度为 0 时照样朝着前臂原点(Male_elderly)
- **全盘重跑,每根骨骼都比**(不再跳过非默认继承):3.8 的 787 份全部 ≤ 0.31 像素,4.x 的 522 份全部 ≤ 0.19 像素(基线 4.x 有 50 份对不上)
- ⚠️ 当时**导出的产物没有因此和 Spine 一致**:产物里这些骨骼按完整继承摆,烘焙也跟着在那个世界里解。同一天随后做了 —— 见下一节
- 没做的:两根骨骼的 IK 上面那根是非默认继承(真实骨架里没有,探针里父骨骼带不等比 / 镜像 / 斜切时对不上)

### ✅ 非默认继承的骨骼烘成关键帧(2026-11-19)

Spine 的骨骼可以只继承位置 / 不继承旋转 / 不继承缩放,引擎的节点只有完整继承。以前三个导出器按完整继承摆、报 approximated,
产物里这些骨骼转了 90° ~ 180°(盘子跟着身体转),依赖它们的约束一起错:4.x 带约束的 522 份里和运行时差超过 0.5 像素的 132 份
(waiter 2410 像素、Male_chef 697 像素)。全文见 [CONSTRAINTS.md](CONSTRAINTS.md) 第 3 节末尾、第 4 节。

- **和约束同一套机器**(`prepare.ts` 的 `bakeConstraints`):采样按 Spine 的规则解(求解器不再有「按完整继承近似」的选项),
  初始皮肤下启用的、`transformMode` ≠ 0 的骨骼局部值由世界矩阵相对父骨骼反解,烘进 setup 和关键帧,继承模式置 0。没有约束的骨架也走
- 四条烘焙规则照样适用:只动被改了的那组通道(位置五种模式都一样,位移时间轴原样留着)、阶梯保留、带出斜切的改挂、每条动画都写
- **全盘整帧对照运行时,每根骨骼都比**:3.8 的 787 份全部 ≤ 0.79 像素,4.x 的 522 份全部 ≤ 0.49 像素。
  之前 4.x 有 119 份、3.8 有 15 份因为约束依赖这种骨骼整个不比
- **Unity 里烘焙前后各渲了一遍**(NovicePack / waiter / Male_chef):NovicePack 烘焙前厨师怀里的宝石跟着胳膊甩到左上方、女孩手里的盘子歪着,烘焙后宝石抱在胸前、盘子端平;waiter 的托盘不再跟着身体斜过去
- 查两帧之间时顺带修了两处:改挂的骨骼自己 scaleX 过零时写法跳变;**时间上折返的贝塞尔**在段尾是跳过去的,要和阶梯一样前后各采
- ⚠️ 没解决的(都报):不继承旋转的骨骼在父矩阵带斜切时烘完也带斜切(Spine 里本来就是斜着拉长的;4.x 去重后 75 根,Unity / Cocos
  丢斜切后多数差 2 ~ 11 像素 / 100 像素,最大 cheese 79 像素)—— 要精确得插辅助骨骼,没做;皮肤专属、初始皮肤下没启用的骨骼不烘
  (Male_chef 的盘子不指定 `--skin "Dining plate/1"` 的话还是跟着身体转)

### ✅ Unity → Cocos(2026-11-15)

```bash
pnpm from-unity <Unity 角色目录> --to cocos [--out 目录] [--ppu 100] [--skin 初始皮肤] [--isolate auto|on|off]
```

读取器(Unity → 中转模型)和 Cocos 写出器都是现成的,这次是把两段接起来:CLI 加 `--to cocos`,落盘和拷运行时脚本的代码从 `cocosExport.ts`
抽到 `cli/cocosOutput.ts` 两边共用。端到端测试加了四个绕 Unity 一圈的样本(44 条全过);探针里 MX2_cat 两条路的画面逐像素比过。
见 [COCOS.md](COCOS.md) 第 7.5 节。**四个格式里现在通的路**:Spine → Unity / Godot / Cocos,Unity → Spine JSON / Godot / Cocos,
Spine 3.8 ⇄ 4.1;Godot / Cocos 当来源的没做。

### ✅ Unity 产物 → 中转模型 → Godot(2026-10-08)

```bash
pnpm from-unity <Unity 产物目录> --to godot|json [--out 目录] [--ppu 100] [--skin 初始皮肤]
```

读我们导到 Unity、**又在 Unity 里改过**的角色,以及**别人在 Unity 里做的**角色(prefab + `.anim` + controller + 贴图 / Mesh / 材质及 `.meta`),
写成 Spine 4.1 JSON,过 `fromJson` 进中转模型,再接 Godot 写出器;`--to json` 顺带就是 Unity → Spine。规则与会报的东西见 [UNITY-2D.md](UNITY-2D.md) 第 16 节。

**2026-10-08 通用化**:第一版只认我们自己导出的结构,别人的角色里「图直接挂在骨骼上」会让子骨骼**静默**丢掉父骨骼。
现在按 Unity 的规则读 —— 带渲染器的物体有子物体 / 被动画驱动时也是骨骼;显示 = `m_Enabled` 且各级 `m_IsActive`;
`m_Sprite` 逐帧换图;排序 Sorting Group → Layer → Order → z;Single / Multiple / 老版三种 sprite 引用。
**PSD Importer 的角色(`.psb` / `.psd`)**:Unity 导入时在内存里生成 prefab 和大图,磁盘上只有 Photoshop 文件和 `.meta`。
按 PSD Importer 的源码重建(`expandPsd.ts`,Photoshop 文件自己读 `src/psd/readPsd.ts`),拿 **Unity 自己导入的结果**当标准答案
(`tools/unity/AnimatorGoDumpPsd.cs` → `res/unity-psd/`):官方 11 个样本的物体、sprite、像素(137 个 sprite 逐字节)、
动画取样全部一致。顺带补上了**四元数旋转曲线**(动画窗口默认插值存成这个,按帧率采样成折线、实测偏差)。
还读不了(会报):SpriteResolver 换装、2D IK(Knight 的跑步靠 IK 抬腿,转过去腿只按骨骼关键帧动)。

几何(SpriteRenderer / SpriteSkin / SkinnedMeshRenderer)和曲线(Hermite → 贝塞尔、Blend Shape → deform)都是**精确**换算,
只有「阶梯与非阶梯混在一帧」和「在 Unity 里改过的 Blend Shape 权重曲线」两处近似,都报出来。

验证:

| 层 | 结果 |
|---|---|
| 与 **Unity 的规则**逐点比(`unityEval.ts` 独立求值) | 7 个样本(MX2_cat 3.8 / 4.1、加权 deform、全靠 deform、linkedmesh、6 套皮肤、100 个 region):setup + 每条动画的关键帧 / 四分点 / 中点,0.05 像素全过;slot 颜色差 < 1/255 |
| 在 Unity 里改过 | 改关键帧值、插新关键帧、挪 prefab 里的骨骼:改动落在对应时间轴 / 骨骼上,逐点仍符合 Unity 的规则 |
| 画了哪些、谁压着谁 | 上面所有样本每个采样时刻:Spine 铺出来的(物体, 图)序列 = Unity 规则算出的 |
| 别人的角色常见的写法(在 MX2_cat 上改 9 种 + 全部一起) | 图直接挂骨骼、骨骼挂在图下面、`m_IsActive` 显隐、`m_Sprite` 换图、删 0 秒键、clip 比最后一个键长、改 Order in Layer、Sorting Group(这条和 Layer / z 只照文档,没在 Unity 里实测)。故意把读取器改坏 5 处,每处都有用例变红 |
| 真实的别人的角色 | 第三方插件自带的 2D 演示角色(11 条 `m_Sprite` 逐帧动画、85 张 Single 贴图):逐点一致;转 Godot 后 Godot 4.7 自检通过、渲染逐帧正确 |
| PSD Importer 的角色(Unity 官方 11 个样本) | 与 Unity 自己导入的结果比:物体、sprite、像素、动画取样全部一致;Fei / Knight 转 Godot 后自检通过、渲染正常 |
| 与原 Spine 粗检 | setup 在 Unity 导出自己的分流判据内 |
| Unity YAML 解析器 | 3000 个真实 Unity 文件(45975 个对象)0 异常 |
| Unity → Godot 渲染 | MX2_cat 与 Spine 直出 Godot 的渲染一致 |

### ✅ Spine → Cocos Creator 3.8:图片部件(2026-11-04)

`pnpm cocos`:原生节点 + `cc.Animation` + `.anim`,零脚本。每个骨架一个目录(prefab、每条动画一个 `.anim`、`images/` 每个区域
一张 PNG + 自动图集 `.pac`,各带 `.meta`),拖进工程 `assets/` 就播。细节全在 [COCOS.md](COCOS.md)。

**先探针后实现**(2026-11-03,探针工程在本机 `%TEMP%/agc/probe`):`.anim` 能驱动位移 / 旋转 / 缩放、换图、`active`、
`Sorting2D.sortingOrder` 阶梯、不透明度;Sprite 自己有混合因子;glTF 蒙皮网格 + morph 通过 `UIMeshRenderer` 放进 UI 能画能动,
**但它不参与 `Sorting2D` 排序** —— 场景里一有 Sorting2D,3D 网格的先后就不受控;而挂在骨骼下的 Sprite 又必须靠 Sorting2D 按
Spine 绘制顺序画。Cocos 2D 本身没有蒙皮,这是根上的缺口。三条路比过(性能 / 效果 / 可编辑 / 现成工具),用户定了
**图片部件原生 + 加权网格走脚本组件**;另外 glTF 子资源 id 是按名字算的 5 位哈希(asset-db 加密),20 多种哈希没对上,也走不通。

- 坐标:Spine 像素 = Cocos 单位、Y 朝上、角度逆时针,不用换算。region 四角和 Spine 差 < 0.05 像素
- 曲线:`cc.RealCurve` 开了权重后控制点是绝对的,Spine 贝塞尔逐点还原(Unity 那边得退化报近似的「控制点贴端点」这里精确);
  引擎按 1e-6 秒认同一时刻的键,采样时刻和关键帧靠太近的只留一个(Female staff 抓到过 3e-7 秒的两个键)
- ~~网格先按矩形 Sprite 画~~ 2026-11-06 起全部走 `AnimatorGoMesh`(见下一节)
- 剪辑名 = 文件名(资源库按文件名起,`_name` 不算数,实测):文件就叫 `<动画>.anim`,`play('idle')` 才对得上
- 端到端测试(`cocosEval.ts` 按 Cocos 的规则算四角 / 显隐 / 先后 / 颜色):MX2_cat 4.1 / 3.8 + MC2 的 BBQ_grill、blackrichwoman、
  customer_1、Female staff、Easter_card,72 个用例全过
- 引擎里验:四个样本嵌进探针工程的场景、命令行构建 web 版、页面里定格到各时刻把帧 POST 给 `tools/cocos/collect.mjs`
  存成 PNG 看 —— 猫、卡片、烧烤架(本身只有烟和火)、六套皮肤的角色都对,每个角色 1 个 draw call(Profiler)。
  ⚠️ 浏览器面板藏着时 rAF 几乎不走,得在页面里 `setInterval(() => cc.director.tick(1/30), 33)` 自己驱动
- 没做的:像素级和 Unity 逐帧比(采集端有了,渲染工具还没写);multiply / screen 的像素验证;多个角色重叠时 Sorting2D 全局排序会交错
  (用不同 sorting layer,或根节点加 `cc.Mask` 隔开,待实测)

### ✅ Spine → Cocos Creator 3.8:网格 / deform / 遮罩的脚本组件(2026-11-06)

`tools/cocos/runtime/` 三个 TypeScript(`AnimatorGoMesh` UIRenderer 子类 + 自定义 assembler、`AnimatorGoClip`、纯数学的
`AnimatorGoSkinning`),CLI 拷到输出目录 `AnimatorGoRuntime/` 一份。细节在 [COCOS.md](COCOS.md) 第 11 节。

- 顶点照 Spine 原样存(每顶点若干个「骨骼节点 + 局部坐标 + 权重」),CPU 蒙皮;deform 的每个关键帧一个 shape,`shapeWeights` 走
  RealArrayTrack,「先加偏移再蒙皮」。不用反解绑定姿势、不截骨骼数 —— Unity / Godot 那两套麻烦这里都没有
- 遮罩:`AnimatorGoClip` 带多边形 + 绘制顺序里的起止,被遮的网格每帧按 Spine 的规则挑遮罩、CPU 上裁三角形(Sutherland–Hodgman,
  和 SkeletonClipping 同一个算法);遮罩范围里的图片部件也改走 AnimatorGoMesh。没用 `cc.Mask`
- 和 Sprite 同一批(同一个内置材质),每个角色 1 个 draw call;`color` / 混合因子从 UIRenderer 继承
- 端到端测试 `cocosEval.ts` **import 运行时那份蒙皮代码**按骨骼节点世界矩阵算顶点,和 Spine 逐点比(0.05 像素);谁被裁按 Spine 的
  绘制循环模拟出来比。84 个用例全过(全仓库 708)
- 引擎里验(2026-11-06):Easter_card(41 网格 + 14 被遮图片 + 遮罩)、customer_1(加权 deform)、MX2_cat 各两条动画四个时刻都对;
  组件关掉再开、节点 active 切换几何不坏。踩的坑:① 脚本的类 id 是 23 字符的压缩 uuid(前 5 个十六进制原样),按引擎 decodeUuid
  的 22 字符写法构建会报 Missing class;② 渲染器的顶点容量记在组件上,关掉再开 chunk 换了就越界,一屏尖刺 —— 改成按 chunk 算;
  ③ 浏览器面板藏着时 rAF 不走、引擎初始化都卡住,用 `probe.html` 把 rAF 换成 setTimeout;探针相机只清深度,鬼影骗了一小时
- 原生平台(JSB),当天补上:C++ 批处理不调 JS 的 `fillBuffers`,改成 `updateRenderData` 里直接写 chunk 的共享顶点缓冲和 `chunk.ib`、
  标 `isVertexPositionInWorld`(引擎 MotionStreak 的路子),顶点色按顶点填(`_useVertexOpacity`,透明度取 `node._uiProps.opacity`)。
  用编辑器自带的原生模拟器跑命令行构出的 Windows 包验:p1 + 五个样本 64 帧,Web / 原生逐像素一致(最大差 3 个灰阶)。
  坑:模拟器 workdir 没 `config.json` 时 `waitForConnect` 未初始化,卡在等调试器,窗口「未响应」
  (⚠️ 2026-11-11 更正:要的是**顶层**的 `{"waitForConnect": false}`;自带的那份包在 `init_cfg` 里不算数,当时拷它能跑是碰巧)
- multiply / screen 像素验证(2026-11-06):探针 `tools/cocos/probe/cocos_blend.py` 合成 16 行 × 4 格的骨架走正式导出器,Web / 原生模拟器 /
  Pixel 6a 真机(`adb reverse` 把帧送回 collect.mjs)三处读像素和 Spine 公式比。发现 slot 染色时 multiply 差 41、screen 差 65 个灰阶 ——
  着色器把颜色的 a 乘不到 rgb;改成导出器把这些 slot 的颜色(和颜色曲线)预乘,三处 16 行全部对上(最大差 1 个灰阶)。
  坑:3.8.8 的 SDK / NDK 路径在 android 插件自己的 profile(`android.json` 的 `androidSDK.path`),不在 `program.json`;命令行构建
  android 只生成 gradle 工程不编译,要自己跑 gradlew;NDK r30 的 clang 编不过引擎自带的 rapidjson / enoki,探针工程里盖一份打过补丁的
  rapidjson + 两个 `-Wno-` 选项(COCOS.md 第 9 节)
- 多角色排序(2026-11-11):探针 `tools/cocos/probe/cocos_overlap.py` 实测 Sorting2D 是一个 Canvas 里全局排序 —— 两只重叠的猫 8.8% 的像素
  画错了先后,排在后面的普通 UI 条 74% 被猫盖住。引擎只在 Canvas 走完和遮罩入口两处冲排序队列,所以加了 `AnimatorGoSortingBoundary`
  (不画东西的 UIRenderer,把自己标成遮罩入口),导出器在根节点下首尾各放一个,角色成了按层级顺序画的整体;`--isolate auto|on|off`,
  默认 auto(本来就带脚本的骨架才加)。Web / 原生模拟器 / Pixel 6a 三处:先后全对、draw call 不变;放进真 `cc.Mask` 里自动失效、遮罩不坏。
  零脚本的隔法是包一层反向的 2×2 真遮罩(每个角色 +2 draw call);空遮罩只在 Web 上管用。详见 COCOS.md 第 12 节
- ~~像素级和 Unity 比~~ 不做(2026-11-14 定),见「未完成」第 1 条

### 2026-10-10 并行分支合入 main

同一天 7 个独立任务分支(Godot multiply、批量同名覆盖、Unity 混合模式、attachment 颜色 / 顶点色色彩空间 ×2、测试样本挪进 `beforeAll` ×2)
按顺序 cherry-pick 成线性历史。两个颜色分支做了同一件事,取改得更全的那个,另一个的长处移植过来(见下文「attachment 颜色」一节)。
测试分支把样本挪进 `beforeAll` 之后,其余分支新加的用例也照改。合并后:

- `pnpm test` 624 个全过,`pnpm check:unity` 全过;MC2 535 个骨架 Unity / Godot 两边试导全部成功(自动认出 MC2 是 Gamma 工程)
- Unity(URP + Linear 的临时工程)自检、Godot 自检都通过。7 个样本按 Animator / AnimationPlayer 渲染,与合并前逐帧比,
  变的只有这次修的部件:Easter_card 的 multiply 影子(两边)、race_haibao 的半透明影子(Unity)、Stage_rewards 5 号宝箱的 additive 光
  (Unity;比 Godot 亮一点,是 Linear 工程在线性空间混合,见「Unity:slot 混合模式」一节);其余骨架逐帧相同

### ✅ clipping 遮罩(2026-10-10)

MergeCooking2 里 22 个骨架用到,之前两个引擎都整个丢弃。范围 / 形状 / 开关的求值两边共用(`src/spine-convert/clipping.ts`)。

- **Unity**:SpriteMask,形状是 sprite 的自定义网格(实测 SpriteMask 用导入 sprite 的网格)。SpriteMask 的形状、范围,渲染器的「只在遮罩里显示」
  都**不能被动画驱动**(实测),所以每种形状一个 SpriteMask 物体、外加一个「不遮」的,`m_Enabled` 互斥地切。被遮的 SkinnedMeshRenderer
  用自带的 `AnimatorGoMaskedMesh.shader`(URP 自带的着色器在 SRP Batcher 下遮不住它,实测)。细节见 [UNITY-2D.md](UNITY-2D.md) 第 17 节
- **Godot**:`clip_children` 的 Polygon2D,被遮的部件挂在它下面(子节点 z 必须和遮罩相同,实测)。见 [GODOT.md](GODOT.md) 第 12 节
- 两边的端到端测试都逐时刻核对遮罩形状和开关;两个引擎里渲染出来同一时刻逐帧一致。MC2 535 个骨架两边全部导出成功

⚠️ 做的过程中查出的 Godot 导出问题(之前就有,不是遮罩引起的):

- **同一属性的轨道类型在各动画里不一致**(有的值轨道、有的贝塞尔),Godot 里没碰这个属性的动画回不到 RESET,读出 0 ——
  Stage_rewards 的 5 号宝箱整个缩成一个点。修之前 MC2 有 504 个骨架混着、396 个有动画要回落到 RESET。已修(统一写成贝塞尔)并加了用例。
  端到端测试一直没抓到:它按我们理解的 Godot 规则求值,而这条规则是 Godot 自己的缓存行为
- ~~**multiply 混合在 Godot 里透明处变黑**~~ 已修(2026-10-10):`CanvasItemMaterial` 的 MUL 是 `dst · src.rgb`,透明度不看(实测),
  Easter_card 兔子的影子是黑框(MC2 13 个骨架 / 17 个 slot)。改成内嵌 `blend_mul` 着色器,把透明度折进颜色:
  `COLOR = vec4(mix(vec3(1.0), COLOR.rgb, COLOR.a), 1.0)`,三种渲染器实测与 Spine 的公式差不超过 1/255。⚠️ fragment 的 `COLOR`
  已经乘过贴图(实测),写成 `texture(TEXTURE, UV) * COLOR` 是错的。见 [GODOT.md](GODOT.md) 第 13 节
- ~~**Unity 导出不看 slot 的混合模式**~~ 已修(2026-10-10),见下文「Unity:slot 混合模式」
- ~~批量导出时**不同目录下的同名骨架互相覆盖**~~ 已修(2026-10-10),见下文

### ✅ 批量导出时同名骨架互相覆盖(2026-10-10 修)

`pnpm unity` / `pnpm godot` 给目录时,每个骨架写到 `<--out>/<文件名>/`。**不同目录下的同名骨架写进同一个目录、互相覆盖**,
命令行还报 535/535 成功 —— MC2 实际只剩 513 个 `.tscn`。15 组同名、22 个文件,查下来两种(`src/cli/outputNames.ts`):

- **4 组 11 个逐字节相同**(骨架、图集、图集页;`rukou_pet` / `paster` / `MX2_window2` / `Mc2_board6`,同一套活动资源拷到了各活动目录):
  只导一份,其余报 info「共用产物」
- **11 组内容不同**(`World/Map2` 与 `Map3` 下的 10 个 `13xxx`、`FishingMerge1/2` 的 `phase7_enter1`):这 11 个骨架以前**整个丢了**。
  现在**全部改名** `<名字>__<区分它们的那段目录>`(`13000__Map2` / `13000__Map3`),一个都不留原名 —— 留哪个只是看排序。
  开头列出改名表;`--out` 下留着的原名目录不再更新,也会提示
- **不撞名的照旧**。没改成「`--out` 下照搬源目录结构」:那会让每个已经导进 Unity 的产物换路径、换 GUID
- ⚠️ 改名不能只换目录、名字不变:**Unity 的 GUID 由名字算**(`unity/ids.ts`),两份同名产物进同一个工程 GUID 撞上,
  Unity 悄悄改掉一个,prefab 引用的贴图就串到另一份上
- 实测:MC2 → Godot 535/535,524 个 `.tscn`(513 + 11);→ Unity 试运行 535/535
- 另外两个命令:`pnpm convert` 照搬源目录结构,跨目录不撞;但同一目录下 `--format` 换后缀会撞(`hero.skel.bytes` + `hero.json`
  转成 JSON 都叫 `hero.json`),换了格式的那个改名 `hero__skel_bytes.json` 并在报告里说明。`pnpm from-unity` 一次只读一个角色,不会撞

### ✅ Unity:slot 混合模式(2026-10-10)

之前 Unity 导出**根本没读 `slot.blendMode`**:additive / multiply / screen 一律挂默认 sprite 材质按 normal 画,也不报 ——
违反「有损必须报告」。MC2 里 additive 15 个骨架 / 57 个 slot(光效、粒子),multiply 13 / 17(影子),screen 0。
Easter_card 兔子脚下的影子在 Unity 里是一片发白的雾,之前以为「看着是对的」,其实是 normal 混合碰巧不显眼。

现在这些 slot 挂自带着色器的材质,混合因子取 Spine 自己的(预乘颜色:additive One/One、multiply DstColor/OneMinusSrcAlpha、
screen One/OneMinusSrcColor),两套管线各一个着色器(`tools/unity/runtime/AnimatorGoBlend*.shader`,CLI 用到才拷进
`AnimatorGoRuntime/`);被遮罩遮住的 SkinnedMeshRenderer(rukou_pet 的影子)用 `AnimatorGoMaskedMesh`,它也加了同样两个属性,
默认值就是原来的 normal。读回时按材质的因子认回 slot 的 blend。

- 探针 `tools/unity/AnimatorGoProbeBlend.cs`(读像素和公式比):URP + Linear、URP + Gamma、内置 + Gamma 三种工程,
  所有「模式 × 渲染器」组合误差 ≤ 1/255,全透明的地方 multiply 不变暗
- Animator 渲染与旧版逐帧比,变的只有混合部件;Unity 自检新加「材质的着色器在不在」(没拷 `AnimatorGoRuntime/` 就是品红、控制台不报)
- 端到端测试:MX2_cat 改出四种模式、MC2 四个样本,逐个渲染器查材质;读回 blend 逐个相同
- 细节见 [UNITY-2D.md](UNITY-2D.md) 第 18 节

⚠️ 顺带记下的(没改):

- **Linear 色彩空间的工程里所有混合都在线性空间做**(含 normal),与 Spine 编辑器 / Godot 的 gamma 空间不同,半透明叠加处偏亮,
  additive 最明显。是工程设置,spine-unity 也一样;MC2 是 Gamma 工程,结果与 Spine 一致
- ~~**SkinnedMeshRenderer 的 slot 颜色烘在顶点色里,Linear 工程不把顶点色换成线性**~~ 已修(2026-10-10),见下一节
- 内置管线的 Unity 临时工程放在 scratchpad 下,`com.unity.collections` 的 ILSupport.dll 路径超 260 字符,Burst 加载失败,
  SpriteSkin 校验直接抛异常、渲染工具挂掉(不只是日志噪音)。临时工程要放在路径短的地方

### ✅ attachment 颜色 + 顶点色的色彩空间(2026-10-10)

Spine 画 attachment 用 slot 颜色 × attachment 自己的颜色;Unity 导出只写了 slot 颜色,attachment 颜色**一声不响丢了**
(Godot 那边一直是对的)。MC2 里 6 个骨架、30 个 attachment:race_haibao 的半透明黑影子(`00000049`)画成不透明的原图盖住路面,
4 个地图建筑的烟、wave 的影子少了底色。现在乘进每个挂图节点的颜色,颜色曲线按 attachment 颜色缩放(精确)。见 [UNITY-2D.md](UNITY-2D.md) 第 19 节。

顺带实测出一个之前就有的问题:**线性工程里 SkinnedMeshRenderer 的顶点色 Unity 不做 sRGB 换算**,而 `m_Color` 做 ——
同一个 `808080`,顶点色画成 `bcbcbc`。MC2 里 12 个走 SkinnedMeshRenderer 的网格带 slot 颜色,一直偏亮。现在线性工程先换成线性值再写,
导出时从工程的 `ProjectSettings.asset` 认色彩空间(`--color-space` 可指定),认不出就按 Linear 写并报 approximated。读回端(`readUnity.ts`)把每个物体的颜色拆成 slot × attachment,
同 slot 下不成比例的报近似(之前静默取第一个物体)。

顶点色这件事有两个分支同时做了(另一版只修顶点色、没修 attachment 颜色),合并时取了这一版,另一版的「不知道色彩空间就报近似」
和 `colorSpace.test.ts` 移植过来,其余与这一版重复,分支已删。

### ⚠️ 两个渲染工具都画错过(2026-10-09 修)

**产物没问题,是验证用的渲染工具错了。** 起因是 `female_lead` 的 `jump_4` 在 Unity 和 Godot 里渲出来第 10、15 帧姿势不一样。

**Unity(`AnimatorGoRender.cs`):SkinnedMeshRenderer 的蒙皮矩阵每帧只算一次**,而批处理里所有 `cam.Render()` 都在编辑器的
同一帧里。于是换了姿势再渲,这些网格还是上一次的矩阵(1.0 秒的胳膊画成另一个样子);进程里第一次渲染还整个不画(第 0 帧
脸、帽子、围裙全没了)。打开 `forceMatrixRecalculationPerRender` 就好。排查过程中逐个排除的:
包围盒剔除(实例化时就算对了)、异步编译 shader(批处理本来就是同步的)、Blend Shape 权重(清零、重写都不影响画面)、
`m_Bones` 里重复的骨骼(重新赋值不影响)。

- 产物是对的:BakeMesh(CPU)每次都和 Spine 一致;**Play 模式**(真正的帧循环,PlayMode 测试跑)里正常速度播放,
  `nvzhu_t_gb5`(26 个槽位、4 根骨骼、472 个 Blend Shape)亮着的 119 帧,GPU 画的和 BakeMesh 逐像素比,每帧 0 个像素不同
- ⚠️ **之前的 Unity 渲染里,SkinnedMeshRenderer 网格每条动画只有第一帧可信。** 精度结论(11.6 的 BakeMesh、读回端逐点比)不受影响
- 修好后:`female_lead` 10 条动画 × 8 帧、`Oldwoman_sit` 2 条,和 Godot 同一时刻逐帧对照全部一致;`_MODE=animator`
  与直接采样逐像素相同(57 帧)
- 顺带:渲染工具把 Quality 的 Skin Weights 设成 4 根,**退出时会存进工程的 `QualitySettings.asset`**(实测那一档从 1 变成 4)。
  现在渲完改回去

**Godot(`AnimatorGoRender.gd`):截图比要的时刻晚约 0.05 秒。** `play` + `seek` 之后等两帧才截图,播放器一直在走;
最后一帧(t = 时长)还会绕回开头。现在 `speed_scale = 0` 定住,80 帧实测时刻全对。⚠️ 别用 `pause()`:暂停后再 `play()` 恢复、
往回 seek,离散的 `visible` 轨道会取错键,整张图灭掉(实测;不暂停、或先 `stop()` 都正常)。采样时刻也改成和 Unity 一样的
`时长 × i / 帧数`,两边能逐帧对照。

### ⚠️ Godot 导出:同一时刻两个键,开头一帧两张图一起亮(2026-10-08 修)

换图轨道在 0 秒先写 setup 值、再写第一帧的值 —— Godot **恰好在那一刻取第一个键**(实测),动画开头和每次循环回到起点,
setup 那张图和第一帧一起亮。Spine 直出 Godot 同样中招:跑得到的 8 个端到端样本全有同一时刻的重复键(还有来源不同、
写成 7 位有效数字后撞在一起的时刻)。端到端测试在关键帧后 0.1 毫秒取样,正好错过。现在写出时同一时刻只留最后一个键,
加了「没有一条轨道在同一时刻有两个键」的用例。是渲染那个第三方角色时看出来的。

### ⚠️ 做读取器时查出的 Unity 导出问题(2026-10-08)

两处都是**一声不响**丢东西,现在都报:

- **setup 的 shear**:动画里的 shear 时间轴一直报丢,setup 带 shear 的骨骼却没报 —— BBQ_grill 的 smoke3 / smoke4
  (17.8° / −9.5°)烟雾整块歪 5 像素。MergeCooking2 + res 共 537 个骨架里 **6 个骨架、10 根骨骼**
- **3.8 的 `twoColor` 时间轴整条没转**(连亮色一起):颜色分支只认 `color` / `slotColor*`。现在亮色照转、暗色报丢。
  全盘 537 个骨架里 0 个用到,实际影响为 0

### ✅ Spine(中转模型)→ Godot 4(2026-09-28)

```bash
pnpm godot <骨架文件或目录> [--out 目录] [--atlas 图集] [--skin 初始皮肤] [--dry-run]
```

Godot 4.7 原生 `Skeleton2D` + `Bone2D` + `Polygon2D` + `AnimationPlayer`,**零运行时脚本**,在 Godot 里可编辑。
写出器吃的是中转模型,所以它既是 Spine → Godot,也是 Unity → Godot 的后半段。设计与全部实测结论见 [GODOT.md](GODOT.md)。

**先探针、后实现**:`tools/godot/` 的两个探针用 Godot 自己的 API 搭样例存成 `.tscn`(格式以 Godot 写出的为准),
并渲染到 SubViewport 量质心,核对了蒙皮公式、绑定姿势、deform 顺序、贝塞尔控制柄语义、离散轨道和换动画的行为。
其中三条不看实测一定会错:离散轨道默认档位往回拖不重新求值、默认换动画不回 setup、节点名不能含 `@`。

**与 Unity 导出最大的不同**:Godot 2D 的绑定姿势是 `Bone2D.rest`,**每根骨骼一个、全场景共用**;不是在 setup 下
绑的网格靠辅助子骨骼表达自己的绑定姿势(实测误差 0)。反过来也有省掉的:不用重新烘焙图集(Polygon2D 的 UV 是
页像素,旋转区域靠 UV 映射)、不用反推图集缩放 k 和 ppu。

验证:

| 层 | 结果 |
|---|---|
| 端到端(读回 `.tscn`,按 Godot 的规则算顶点,和 Spine 求值比 setup / 每个关键帧 / 相邻关键帧中点) | 9 个样本 48 个用例全过:MX2_cat 3.8 与 4.1、加权 deform、全靠 deform、linkedmesh、6 套皮肤、100 个 region、绑定不一致 |
| Godot 4.7 里加载(`AnimatorGoVerify.gd`) | 5 个场景:轨道路径、蒙皮骨骼全部解析 |
| 渲染肉眼看(`AnimatorGoRender.gd`) | MX2_cat / Female staff / BBQ_grill / wave 正常 |
| MergeCooking2 全部 535 个骨架 | 全部导出成功 |

### ✅ Unity SkinnedMeshRenderer 的绑定误差(2026-09-28 发现,2026-10-08 修)

有一类加权网格,**绑完又在别的姿势下改过顶点**,各顶点对应的不是同一个绑定姿势 —— 既不能按 setup 绑,按图也拟合不准。
Unity 导出里这类网格如果走 **SkinnedMeshRenderer**(有 deform / 非刚性 / 缩放不一致),绑定矩阵写的是 setup 的逆:
setup 姿势精确,一动就偏,而且**之前一声不响**。现在逐帧实测(30 fps)并报 approximated:MergeCooking2 里
**25 处、10 个骨架**,最严重 `female_lead` 的 `nvzhu_t_gb1` 77 像素、`Oldwoman_sit` 的 `B_body` 44 像素。

走 SpriteSkin 的那些没有这个问题 —— 它的绑定本来就是逐骨骼按图拟合的(`bindMesh`)。⚠️ 这里一度说错过:
做 Godot 时第一版按「逐影响残差的最大值」判,把 Unity 里走 SpriteSkin、完全正常的 `whiteman_sit` / `B_body2` 也算了进去,
得出「Unity 同样差 127 像素」。按**加权后**的偏差重判后,它两边都没问题。

**已修(2026-10-08)**:**同一根骨骼在 `m_Bones` 里占多个槽位、各带一个 bindpose**(实测 BakeMesh 误差 0),每个影响的局部坐标
原样表达,任何姿势都精确。每顶点超过 4 根骨骼的,挑留哪 4 根并按全部动画的姿势拟合局部坐标。细节见 [UNITY-2D.md](UNITY-2D.md) 11.6。

| | 结果 |
|---|---|
| MergeCooking2 535 个骨架 | 全部导出成功。24 个骨架、47 个网格另配了绑定矩阵(共 1297 个槽位,单网格最多 159),23 个只靠按贴图拟合 |
| Bone4 截断(全盘 16 个网格) | 最大 10.9 → 1.1 像素(`female_lead` 的 `nvzhu_st1`:挑骨骼之前 `adjusted_hat` 整段差 9 像素) |
| 真 Unity BakeMesh(4 根) | `Oldwoman_sit` 44 → 0.006 像素,`female_lead` 75 → 2.2 像素(deform 逐帧修正的两个网格在阶梯时刻;修之前也是这个数) |
| 产物大小 | 第一版(逐帧修正)把 `female_lead` 从 11 涨到 32 MB;现在 15.8 MB(剩下的是 deform 本身) |

⚠️ **第一版走了弯路**(同日提交的 965eaef):照 Godot 的三档做,「两种绑定按实测取小的,还偏就每条动画逐帧加修正 Blend Shape」。
准是准,但产物涨到 2~3 倍(`female_lead` 5195 个形变目标),在 Unity 里改骨骼动画修正也不跟着变。试过「只在线性插值不够准的地方
加采样」—— 32.2 只降到 31.7 MB,修正本来就每帧都在变。换成重复槽位才是正解。逐帧修正只剩「deform 关键帧之间与 Spine 差 > 0.5 像素」
这一种情况在用;它碰到没标成阶梯的瞬间跳变时,现在也会在跳变前补采样(Female staff 的 `paperB` 原来被抹成 1/480 秒的斜坡)。

顺带查出来的(都写进了 UNITY-2D.md):

- **工程 Quality 的 Skin Weights 是上限**,渲染器写 Bone4 也盖不过。之前文档说「外观不随档位变」是错的。
  `AnimatorGoRender.cs` 现在渲染前把它设成 4 根(`ANIMATORGO_RENDER_SKIN_WEIGHTS=1|2|4|255` 可改)——
  batchmode 默认档是 1 根,之前渲出来的 SkinnedMeshRenderer 网格其实都是刚性的(SpriteSkin 不受影响,实测)。
  导出时现在逐档查,截到这些网格就报 approximated(`female_lead` 进 UnityAnimationGo:四档不够,15 个网格)
- **一条曲线里两个键写出来的时刻相同**,Unity 不报错,权重冲到 −3×10¹⁸。修正采样合并时刻时踩到,`export.test.ts` 现在全盘查
- 读回端(`unityEval.ts` / `readUnity.ts`)按渲染器 `m_Quality` 取权重(`writeMesh.ts` 的 `skinWeights`):Bone4 取前 4 根
  重新归一,Auto 用完整权重并在 >4 根时报 approximated。之前一律用完整权重,和 Unity 实际播的不一致
- ~~`AnimatorGoRender` 的 `_MODE=animator` 渲 `female_lead`:第 0 帧缺脸/帽子/围裙,画面时间约是一半~~ 查清了(2026-10-09),
  是渲染工具的问题、不是产物的,而且和 animator 模式无关,见下一节。「时间约是一半」是误判

~~linkedmesh~~ 已做完(2026-09-23)。~~运行时换皮肤~~ 早在 2026-09-10 就做完了(零脚本 + `--skins script`
两种),之前这里漏删。

### ✅ 4.1 序列帧(sequence)(2026-09-23)

MC2 全是 3.8,一直没暴露;扫全盘 Unity 工程(4553 个 4.x 骨架)找到 9 个带 sequence 的真实样本 +
Spine 官方示例 dragon.json。**缺口比预想的大** —— 不只是 Unity 导出,整条链路都有问题:

| 环节 | 之前 | 现在 |
|---|---|---|
| `.skel` 读 | attachment 时间轴的子类型字节读了就丢、一律按 deform 解析 → 9 个样本**全部读不通** | 9 个读到精确 EOF、写回逐字节相同 |
| `.json` 读写 | 不认识 sequence 时间轴 | 读写都支持,`delay` 缺省沿用上一帧 |
| 4.1 → 3.8 降级 | 只清掉 sequence 字段,path 还是基名 → **3.8 运行时找不到区域,加载失败** | sequence 时间轴丢弃报 loss;path 改成 setup 帧的区域名 |
| Unity 导出 | 没处理(基名在图集里找不到,报「缺图」) | 每帧一个节点,见 [UNITY-2D.md](UNITY-2D.md) 第 15 节 |

**顺带挖出并修掉的老问题**(都是拿真实文件一比才暴露,仓库里的两个样本碰巧都覆盖不到):

| 问题 | 影响 |
|---|---|
| nonessential 的骨骼颜色读时丢弃、写时填 0 | 全盘 3296 个 4.x 骨架里 1445 个写回不是逐字节相同。修后 3246 个逐字节往返 |
| 4.x JSON 的 attachment 时间轴少一层 `deform` | 读真实 4.1 JSON 直接崩(goblins.json:`raw.map is not a function`),写出的 Spine 读不了 |
| 4.x JSON 曲线写成 `"curve":"bezier"` + `"bezier":[…]`,真实是 `"curve":[…]` | 读 4.x JSON **所有缓动丢失**,写出的 Spine 读不了 |
| 3.8 JSON 曲线当数组读,真实是 `"curve":0.25,"c2":…` | 读带贝塞尔的 3.8 JSON 直接崩 |
| 4.x JSON → 4.x `.skel` 没算 bezierCount | 该路径一直失败(自检拦住了,没产坏文件)。现在官方 15 个示例 JSON 转 4.1 / 3.8 `.skel` 全过 |

JSON 这几处的根因是**只做过「我们写 → 我们读」的自洽往返**,从没和真实导出比过。新的
`realFormat.test.ts` 用真实文件形状的片段要求逐项相等。

随后又修了约束 mix 的缺省值(同日):4.x 的 transform / path 约束 mix 缺省是 1,且**连锁** ——
`mixY` 缺省等于 `mixX`、`mixScaleY` 缺省等于 `mixScaleX`(时间轴与约束定义两处都是);之前按 0 省略,
写出的文件读回来是另一个值。同时:4.x path 时间轴的值键名是 `value`;隐藏 attachment 的 `name`
在 4.x 省略、3.8 必须写 `null`(3.8 运行时硬取这个键,缺了抛异常)。

**全盘真实 JSON:4.1 共 117 个、3.8 抽样 12 个,animations 段写回全部与原文件逐项相等。**

### ✅ `.skel` 全盘逐字节往返(2026-09-23)

上面剩下的 46 个写回不同 + 4 个读不通,查下来是三处布局理解错(都在动画段,详见 [SPINE-BINARY.md](SPINE-BINARY.md)):

| 问题 | 影响 | 见 |
|---|---|---|
| 事件帧引用的定义带音频时,帧尾多 volume / balance 两个 float,没读 | 4 个读不通 + drink 停在 EOF 前 8 字节(另有一个 3.8 文件同病,之前没被统计) | 7.10 |
| 4.x 动画开头的时间轴总数写成实际条数 —— Spine 自己写的有时偏大(疑似计入了没导出的 attachment 的 deform) | 44 个同长度但字节不同 | 7.2 |
| 写回按 owner 合并分组 —— 同一根骨骼可以在两个不相邻的组里 | man.skel 短 2 字节 | 7.6 |

现在按内容去重后 **3296 个 4.x + 4915 个 3.8 全部读到精确 EOF、写回逐字节相同**。
合成用例在 `src/spine-format/binary/animationLayout.test.ts`。

**随后修掉的两处**(同日):

| 问题 | 修法 | 验证 |
|---|---|---|
| 同一属性的重复时间轴(3.8 常见)`skel → json` 静默留最后一条 | 抽成 `spine-format/duplicateTimelines.ts`:只留最后一条(Spine 实际播出来的那条),**内容不同的**报 approximated。全盘约 4800 处里 4500 处前后两条内容完全相同,不报 | 全盘 8211 个 `.skel`:内容不同的 297 处、52 个文件,每处一条报告 |
| ⭐ **同一问题在 Unity 导出里是看得见的 bug**:两条 deform 各自变成 Blend Shape,Blend Shape 是**叠加**的 → 形变翻倍 | Unity 导出同样只取最后一条 | 实测 MC2 的 Juicer:`work` 里 5 个网格各有 `work_0` + `work_0_2` 同时满权重,修后没了(blendShape 曲线 35 → 30);合成用例要求插入重复后产物**逐字节不变** |
| JSON 事件帧省略的 `int` / `float` 按 0 读写 | 缺省取**事件定义**的值 —— Spine JSON 规范原文 "Assume the setup pose value if omitted"(全盘真实 JSON 去重后只有 35 个,没有一帧引用非 0 定义,只能按规范) | 全盘 `.skel → .json → 读回`,677 个事件帧(51 个引用非 0 定义)逐项相等;真实 JSON 写回仍 117/117、12/12 |

烘焙不许旋转,打包效率会降 —— BBQ_grill 原图集 1024×512,烘焙后是 1024×1024。
目前固定 POT,需要的话可以加个 `--npot` 省显存。

### 已知转不过去的东西(都会报出来,不静默)

- ~~deform 顶点关键帧~~ —— 已转成 SkinnedMeshRenderer 的 Blend Shape;打在 `path` 上的 deform 不参与渲染,跳过
- **走 SkinnedMeshRenderer 的网格上的 slot 颜色动画** —— 没有 `m_Color`,静态颜色(slot × attachment)烘进顶点色,动画部分丢弃
- ~~逐帧绘制顺序~~ —— 已转成 `m_SortingOrder` 阶梯曲线
- ~~path / transform 约束~~ —— 已烘成关键帧(2026-11-15);path 的非匀速 / 间距 fixed / 方向 chain 三种模式没做,报 loss
- **两色染色(dark color)** —— 没有对应物
- ~~IK~~ —— 已烘成关键帧(2026-11-15)
- 每顶点超过 4 根骨骼 —— 取权重最大的四根重新归一化

## 编辑器 MVP(冻结)

骨骼、时间轴、图片部件、slot 编辑、图集打包都能用,Electron 壳 + 五国语言。
`pnpm dev` 可以跑起来。**不要继续往这边堆功能** —— 它现在的定位是可选的查看/临时编辑视图。

细节见 git 历史与 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 方法论(这条最值钱)

**每次只凭文档实现都是错的。** 四次实例:

| 事情 | 只看文档的结果 | 拿真实数据一比 |
|---|---|---|
| 图集 `size` / `bounds` 语义 | 51 个区域里 31 个违例 | 换一种理解后 0 违例 |
| 贝塞尔控制点是否归一化 | 49 条时间轴报「近似」 | 改成绝对坐标后 0 |
| 加权网格的绑定姿势 | 15 个网格里 6 个残差 45~206 像素 | 改成逐骨骼反解后全部 < 0.4 像素 |
| 贝塞尔控制点两版是否同一坐标系 | 3.8 有 46 条时间轴被误判成线性 | 3.8 归一化 / 4.x 绝对,修正后 0 条 |

固定套路:**拿到真实样本 → 反推格式 → 实现 → 与标准答案比对**。
验收要有一条硬指标(读到精确 EOF、逐字节往返、亚像素偏差),
而不是「看起来对」。**近似/有损的计数异常本身就是最好的报警器** ——
上面四条里有三条是靠「这个数字不该这么大」发现的。

**标准答案本身也要选对。** Unity 读取器第一版拿原 Spine 当标准答案,误差全是导出器的近似(shear、贝塞尔退化、
Blend Shape 帧间分歧),读取器对不对反而看不出来;改成按 Unity 规则独立求值的参照物后 0.05 像素,
还顺带揪出两处导出器一声不响的丢失(setup shear、3.8 twoColor)。
