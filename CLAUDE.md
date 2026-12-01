# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## ⭐ 项目定位(先读这条)

**这是一个 2D 骨骼动画的格式转换器,不是编辑器。**

核心能力:Spine / Unity / Godot / Cocos 之间互转,以及 Spine 3.8 ⇄ 4.1 版本互转。

**Spine → Unity 有两种出口,顺序已定(2026-09-09):**

1. **正常动画**(现在做):Unity 原生骨骼 + `Animator` + `.anim`,**在 Unity 里可编辑** —— 这是初心,
   「没有 Spine license 的人也能改」。deform 顶点动画用 `SkinnedMeshRenderer` + Blend Shape 解,
   **只有需要的网格走它**(deform / 非刚性 / 缩放不一致),其余保持 SpriteSkin,已验证的效果不动
2. **VAT**(2026-12-01 做了,`pnpm vat` / `pnpm from-unity --to vat`):顶点位置烘进贴图、shader 取,只播放不可编辑,极限性能时用。
   来源既可以是 Spine,也可以是 Unity 正常动画 —— 它是正常动画的下游烘焙,不是平行管线。见 [docs/VAT.md](docs/VAT.md)

**不要拿 VAT 当正常动画路线上表达力缺口的逃生口。** 理由见 [docs/DECISIONS.md](docs/DECISIONS.md)。

仓库里已有一个编辑器 MVP(骨骼、时间轴、图集、slot、Electron 壳、多语言)——
那是转向之前做的。**代码保留,但停止投入**,编辑器降级为可选的查看/临时编辑视图。

**不要按「做编辑器」推进工作。** 完整理由见 [docs/DECISIONS.md](docs/DECISIONS.md) 开头。

## 命令

包管理器是 **pnpm**。这是 **Electron 桌面应用**,不是网页应用。

```bash
pnpm dev          # 启动桌面应用(Vite + esbuild 打包主进程 + 拉起 Electron)
pnpm build        # 类型检查 + 构建 dist/ 和 dist-electron/
pnpm build:win    # 打包 Windows 安装程序 → release/
pnpm build:mac    # 打包 macOS dmg → release/
pnpm typecheck
pnpm check:unity  # 编译 tools/unity/ 下的 Editor 脚本(见下)
pnpm test         # vitest 单跑一次
pnpm test:watch
```

⚠️ **`tools/unity/*.cs` 改完一定要跑 `pnpm check:unity`。** TypeScript 那边有 tsc 兜着,
C# 这边什么都没有 —— 曾经把 `Replace('\', '/')`(反斜杠没转义)交出去,
用户打开 Unity 才发现。这个脚本用 Unity 自带的 Roslyn + Unity 自己的引用程序集编,
判断和 Unity 里一致;找不到 Unity 或 dotnet 就跳过,不会因为换机器而失败。

`pnpm dev:web` 只起 Vite(浏览器里打开会因为没有 `platform/` 而报错,仅用于调试渲染层)。

**关掉 Electron 窗口 = 结束 `pnpm dev`**,这是 [scripts/dev.mjs](scripts/dev.mjs) 里有意为之的。

远程桌面或虚拟机里 GPU 进程会崩,用 `ANIMATORGO_DISABLE_GPU=1 pnpm dev` 走软件渲染。

**没有用 `vite-plugin-electron`** —— 它当前版本按 rolldown 接口传参,和 Vite 6 对不上,
能构建但启动不了 Electron。主进程由 [scripts/electron-bundle.mjs](scripts/electron-bundle.mjs) 用 esbuild 单独打包。

批量转换 Spine 版本:

```bash
pnpm convert <输入路径> --to 4.1 [--out 目录] [--format skel|json] [--dry-run]
```

`.skel` 与 `.json` **两种格式都能读能写**,`--format` 不给就跟随输入格式。
把 `.skel` 转成 `.json` 是最快的排查手段 —— 二进制看不出问题,JSON 一眼就能看。

不会覆盖输入文件(默认写到 `<输入目录>_converted`),同名的图集和它每一页的贴图一并带过去
(贴图原样复制;图集在 `--to 3.8` 时改成 3.8 的运行时读得了的旧写法)。
每个产物写出前会**自动回读自检**,与其产出坏文件不如当场失败。

⚠️ **JSON 里没有字符串表**(二进制用下标引用,JSON 直接写名字),所以
`skel → json → skel` **不会逐字节相同**,只保证结构与数值一致。
逐字节相同只适用于 `skel → skel`。

导出到 Unity 2D Animation:

```bash
pnpm unity <骨架文件或目录> [--out 目录] [--ppu 100] [--atlas 图集] [--rp urp|builtin] [--skin 初始皮肤] [--skins animator|script] [--skin-quality bone4|auto] [--color-space linear|gamma] [--dry-run]
```

**皮肤全部导进一个 prefab,运行时靠 Animator 的皮肤层切。** Spine 的皮肤是运行时查表,Unity 没有,
所以显隐拆成两个互相独立的开关:渲染器 `m_Enabled` 管换图(attachment 时间轴驱动),GameObject
`m_IsActive` 管皮肤(controller 第 1 层 `Skin`,每套皮肤一个 state,一条静态 clip)。切皮肤 =
`animator.Play("皮肤名", 1)`,零脚本。`--skin` 只定初始皮肤(默认皮肤空着就取第一套具名皮肤)。
具名皮肤的挂图节点名带 `@皮肤名`,贴图也按皮肤拆(`<骨架>@skin@<皮肤>.png`)。单皮肤骨架没有这一层。
⚠️ 零脚本模式下拆贴图**不会**让运行时少加载 —— prefab 硬引用着所有皮肤的 sprite。要按需加载用
`--skins script`:根节点挂 `AnimatorGoSkins`(`tools/unity/runtime/`,CLI 拷到输出目录 `AnimatorGoRuntime/` 一次),
换装件软引用,`SetSkin("Pirate")` 切到才加载;游戏启动时接一次 `AnimatorGoSkins.LoadAsset`。
**默认零脚本是用户定的。** 详见 [docs/UNITY-2D.md](docs/UNITY-2D.md) 第 13 节。

产出**可以直接拖进 Assets 就播**的一整套:烘焙后的图集 PNG + `.meta`
(含骨骼、网格、权重)、prefab(骨骼层级 + SpriteRenderer + SpriteSkin + Animator)、
每条动画一个 `.anim`、一个 AnimatorController,各自带 `.meta`。

⚠️ **不是把原图集直接切 sprite**,而是重新烘焙一张正立的 —— Spine 图集里的区域
可以躺着放,Unity 的 sprite 矩形不能。详见 [docs/UNITY-2D.md](docs/UNITY-2D.md) 第 9 节。

`--rp` 不给的话会**从输出目录往上找 Unity 工程的 `Packages/manifest.json`**
自己判断内置管线还是 URP —— 两套的默认 sprite 材质不是同一个,给错了整个角色是粉红的。

**约束(IK / transform / path)和非默认继承的骨骼导出前烘成关键帧**,三个引擎共用(`src/spine-convert/prepare.ts`),每个约束、每根这样的骨骼报一条 approximated。
求解器 `src/spine-eval/constraints.ts` 是自己写的,规则对照 Spine 运行时的输出定(`tools/spine-oracle` 调用户工程里的 spine-csharp,只当黑盒;
数据在 `res/spine-oracle/`;真实骨架凑不出对照组的靠合成探针 `tools/spine-oracle/probes.mjs`)。⚠️ 约束在世界空间里转骨骼、父骨骼缩放又不均匀时,
骨骼会**改挂**到缩放均匀的祖先下面(不然要靠斜切)。path 的非匀速 / 间距 fixed / 方向 chain 没做(没样本),报 loss。
⚠️ **非默认继承**(只继承位置 / 不继承旋转 / 不继承缩放):引擎的节点只有完整继承,所以这些骨骼按 Spine 里真正的世界姿势
(求解器按 Spine 的规则算,`exactInherit`,和运行时逐根骨骼对过)相对父骨骼反解、和约束同一次采样烘成关键帧,写出去的继承模式是默认 ——
依赖它们的约束跟着一致;五种继承模式位置都一样,所以原地烘的只动旋转 / 缩放,位移时间轴原样留着(改挂的四组都烘)。只烘**初始皮肤下启用的**(皮肤专属、没启用的
照旧按完整继承摆、报 approximated,用 `--skin` 指定那套皮肤才烘);不继承旋转的骨骼在父矩阵带斜切时烘完也带斜切(Spine 里它本来就是
斜着拉长的),Godot 精确、Unity / Cocos 丢斜切并照常报。详见 [docs/CONSTRAINTS.md](docs/CONSTRAINTS.md)。

**网格有两条路径。** 默认 SpriteRenderer + SpriteSkin;**只有** SpriteSkin 表达不了的网格
(有 deform 顶点动画 / 绑定姿势非刚性 / 图集缩放不一致)改走 SkinnedMeshRenderer + Mesh `.asset`,
deform 变成 Blend Shape。绑完又改过顶点的网格,**同一根骨骼在 `m_Bones` 里占多个槽位**、各带一个 bindpose,每个影响原样表达,
任何姿势都精确;每顶点超过 4 根骨骼的,挑留哪 4 根并按全部动画的姿势拟合它们的局部坐标。
`--skin-quality` 默认 `bone4`;`auto` 只给所有档位都是 Unlimited 的工程用。⚠️ 工程 Quality 的 Skin Weights 是**上限**,
渲染器写 Bone4 也盖不过(实测;SpriteSkin 不受影响),工程各档要设成 Four Bones —— 导出时从输出目录往上找
`ProjectSettings/QualitySettings.asset` 逐档查,截到就报。详见 [docs/UNITY-2D.md](docs/UNITY-2D.md) 第 11 节。

**clipping 遮罩 → SpriteMask**:形状是导入 sprite 的自定义网格,被遮的渲染器「只在遮罩里显示」。⚠️ SpriteMask 的形状 / 范围、渲染器的
`m_MaskInteraction` 都**不能被动画驱动**(实测),所以每种形状一个 SpriteMask 物体 + 一个「不遮」的,`m_Enabled` 互斥地切;被遮的
SkinnedMeshRenderer 要用自带的 `AnimatorGoMaskedMesh.shader`(URP 自带的在 SRP Batcher 下遮不住它),CLI 拷进 `AnimatorGoRuntime/`。
范围按排序值生效、Sorting Group 隔不开(实测)。详见 [docs/UNITY-2D.md](docs/UNITY-2D.md) 第 17 节。

**slot 混合模式 → 自带着色器的材质**:additive / multiply / screen 的 slot 挂 `AnimatorGoBlend.shader`(URP)/ `AnimatorGoBlendBuiltin.shader`(内置)
的材质,混合因子取 Spine 自己的(材质属性 `_SrcBlend` / `_DstBlend`,着色器输出预乘颜色),CLI 用到才拷进 `AnimatorGoRuntime/`;被遮的
SkinnedMeshRenderer 用 `AnimatorGoMaskedMesh`(同样两个属性,默认值就是 normal)。探针 `tools/unity/AnimatorGoProbeBlend.cs` 读像素和公式比。
⚠️ Linear 工程里所有混合(含 normal)都在线性空间做,和 Spine / Godot 的 gamma 空间不同,半透明叠加偏亮 —— 是工程设置,不归导出管。
详见 [docs/UNITY-2D.md](docs/UNITY-2D.md) 第 18 节。

导出成 Unity 的 VAT(顶点动画贴图:一张网格 + 一张数据贴图,CPU 不算骨骼;没有 multiply / screen 的角色一次绘制;只能播不能改):

```bash
pnpm vat <骨架文件或目录> [--out 目录] [--ppu 100] [--atlas 图集] [--rp urp|builtin] [--skin 皮肤] [--fps 30] [--dry-run]
```

产物在 `<名字>_vat/`(和 `pnpm unity` 的 `<名字>/` 可以同目录),着色器 `AnimatorGoVat.shader` / `AnimatorGoVatBuiltin.shader` 和播放脚本
`AnimatorGoVat.cs`(没有 Update,只在换动画时写 MaterialPropertyBlock)拷到 `AnimatorGoRuntime/`。烘的是求值器算出的**最终顶点位置**
(约束、非默认继承、斜切、任意多根骨骼、deform 都精确),每条动画按 fps 均匀重采样。数据贴图是 RGBA32:顶点像素 = x 15 位 + 「不插值」1 位 + y 16 位,
部件像素 = 颜色,**全 0 表示这一帧没挂这张图**(挂着但透明的不是全 0,两种不能混)。绘制顺序 = 网格里三角形的先后,会挪位的 slot
在网格里排几份、每一刻只亮一份(`layersOf`,公共超序列);阶梯跳变的顶点标「不插值」;additive 靠预乘颜色 + alpha 写 0 和 normal 同一次绘制。
**multiply / screen**:混合因子是渲染状态、一次绘制只能有一组,所以混合方式每换一次另起一段子网格、一段一个材质(`_SrcBlend` / `_DstBlend`,
取 Spine 的),有它们的角色是几次绘制(导出时报几次);别想着并进同一次绘制 —— 要底色逐通道乘,真实骨架里的 multiply 图都是带颜色的。
**clipping 遮罩在着色器里裁**(`vatClip.ts`,不走模板缓冲,还在同一次绘制里):多边形拆成凸块(≤ 16 个顶点)也烘进数据贴图,被遮的部件每个凸块
排一份几何,顶点着色器算到每条边的有向距离、片元里 `clip`;谁被裁跟着当时的绘制顺序和遮罩挂没挂着走;拆法能沿用上一帧的就沿用(两帧之间
才能插值)。⚠️ **每一帧的取样时刻比整点晚 0.1 毫秒**(`VAT_SAMPLE_NUDGE`):整帧上的键存成 float32 后可能比整点晚一丁点,在整点取样的话
换图 / 绘制顺序平白晚一帧(实测 BBQ_grill 差出一万多个像素)。一个 VAT 一套皮肤。⚠️ 着色器和 `vatEval.ts`(测试用的 TypeScript 版)是同一套算法,改一边要改另一边。
⚠️ URP 里自己声明的采样器不能叫 `sampler_PointClamp`(URP 声明过);`SRGBToLinear` 要另外 include `Color.hlsl`;数据贴图的 `.meta` 必须
线性、不压缩、Point、`alphaIsTransparency: 0`。验证用 `tools/unity/AnimatorGoRenderVat.cs`:VAT 和正常动画的 prefab 同一个相机各渲一张逐像素比
(⚠️ 两个角色各放一层、相机切 cullingMask,不能靠开关物体轮流渲 —— Animator 一关一开状态就丢;取样时刻对到 VAT 的帧上再往里挪十分之一帧);
同一个文件里的 `CompileShaders` 把两个着色器按 D3D11 / GLES3 / Vulkan / Metal 各交叉编译一遍(改了着色器跑一下,手机上实跑不了时至少知道编得过)。
GPU Instancing 实际合没合批没验到(batchmode 里 `UnityStats` 是 0),手机没实跑。详见 [docs/VAT.md](docs/VAT.md)。

导出到 Godot 4(Godot 4.7 原生节点 + AnimationPlayer,零运行时脚本):

```bash
pnpm godot <骨架文件或目录> [--out 目录] [--atlas 图集] [--skin 初始皮肤] [--dry-run]
```

⚠️ **Godot 2D 的绑定姿势是 `Bone2D.rest`,每根骨骼一个、全场景共用**(Unity 是每个 sprite / Mesh 一套)。
不在 setup 下绑的网格靠辅助子骨骼表达;绑完又改过顶点的网格,同一根骨骼下挂多根辅助子骨骼、每个影响原样表达(与 Unity 共用
`spine-convert/skinSlots.ts`)。⚠️ Polygon2D 每顶点只用权重最大的 4 根(源码写死),超过的挑留哪 4 根并拟合坐标。
**离散轨道要 `callback_mode_discrete = 2`、换动画回 setup 要 `deterministic` + RESET、节点名不能含 `@`、同一属性在所有动画(含 RESET)里
轨道类型要一致(值 / 贝塞尔混着的话回不到 RESET,读出 0)** —— 都是实测出来的,不看实测一定写错。clipping 遮罩 → `clip_children` 的
Polygon2D,被遮的挂在它下面,⚠️ 子节点 z 必须和遮罩相同才会被裁。multiply 混合 → 内嵌 `blend_mul` 着色器,⚠️ `CanvasItemMaterial` 的 MUL
不看透明度、透明处乘成黑(实测)。详见 [docs/GODOT.md](docs/GODOT.md)。

Godot 侧的验证:`tools/godot/` 的探针 / 自检 / 渲染脚本拷进一个 Godot 工程根,本机 Godot 在
`E:/Tools/Godot_v4.7.2-stable_win64/Godot_v4.7.2-stable_win64_console.exe`(`--import` 先导入贴图;
渲染不能加 `--headless`,采样时刻与 Unity 的渲染工具相同,两边能逐帧对照)。端到端测试把写出的 `.tscn` 读回来按 Godot 的规则算顶点,和 Spine 求值逐点比。

导出到 Cocos Creator 3.8(原生节点 + `cc.Animation` + `.anim`,图片部件零脚本;网格 / deform / 遮罩走自带的两个脚本组件):

```bash
pnpm cocos <骨架文件或目录> [--out 目录] [--atlas 图集] [--skin 初始皮肤] [--isolate auto|on|off] [--dry-run]
```

每个骨架一个目录(prefab + 每条动画一个 `.anim` + `images/` 每个区域一张 PNG + 自动图集),整个拷进工程 `assets/` 就能用。
Spine 的像素 = Cocos 的单位、Y 朝上、角度逆时针,不用换算。⚠️ **挂在骨骼下的部件只能靠 `cc.Sorting2D` 按 Spine 绘制顺序画**
(工程要开 sorting-2d),而 3D 蒙皮网格走 `UIMeshRenderer` 不参与它的排序 —— 所以网格(加权、deform)和遮罩走
`tools/cocos/runtime/` 的 `AnimatorGoMesh`(UIRenderer 子类,CPU 蒙皮,顶点照 Spine 原样存、每顶点骨骼数不限,和 Sprite 同一批)
/ `AnimatorGoClip`(遮罩多边形 + 绘制顺序里的起止,被遮的网格在渲染器里裁三角形),CLI 拷到输出目录 `AnimatorGoRuntime/` 一份;
遮罩范围里的图片部件也改走 AnimatorGoMesh。⚠️ prefab 里脚本组件的 `__type__` 是脚本 uuid 的 23 字符压缩形式(`ids.ts` 的
`compressUuid`,对照构建产物定的),一个文件只能有一个 Component。⚠️ 渲染器的顶点容量按 chunk 自己算,不能记在组件上
(关掉再开 chunk 会换,记错了索引指到别的网格,一屏尖刺)。原生(JSB)下 C++ 批处理不调 JS 的 `fillBuffers`:顶点 / 索引在
`updateRenderData` 里直接写进 chunk 的共享缓冲、标 `isVertexPositionInWorld`,Web 和原生模拟器里都验过、逐帧像素一致。
曲线:`cc.RealCurve` 开了权重后控制点是绝对的,Spine 贝塞尔逐点还原;引擎按 1e-6 秒认同一时刻的键。图的两个子资源 id 固定
`@6c48a` / `@f9941`,别的子资源(glTF 网格等)的 id 是按名字算的哈希、没找到算法。剪辑名 = 文件名。**multiply / screen**:贴图用预乘副本、
**slot 颜色(含颜色曲线)也预乘**,混合因子取 Spine 的 —— 着色器把颜色的 a 乘不到 rgb,不预乘染色的部件差 41~65 个灰阶;探针
`tools/cocos/probe/cocos_blend.py` 在 Web / 原生模拟器 / Android 真机上按公式验过。⚠️ **Sorting2D 是一个 Canvas 里全局排序的**:
重叠的角色部件交错、排在角色后面的普通 UI 被盖住(实测)。根节点下首尾各放一个 `AnimatorGoSortingBoundary`(不画东西的 UIRenderer,
把自己标成遮罩入口让批处理冲掉排序队列,Web 看 `stencilStage`、原生看 `maskMode`)把角色隔成一个按层级顺序画的整体;`--isolate` 默认
auto = 本来就带脚本组件的骨架才加(纯图片部件的保持零脚本);放进 `cc.Mask` 里自动失效(不然会把外层遮罩栈弹掉)。
⚠️ **`cc.Animation` 换剪辑不回 setup**:新剪辑没有键的属性留着上一条剪辑的值(实测:猫从 swim 切到 idle,前爪还是游泳时换上的图)。
所以**每条剪辑都给「任何一条剪辑动过的属性」打键** —— 自己没有键的补一个 0 时刻的键,值取 prefab 里的(`withRestTracks`,细到 position / scale
的分量;骨骼、换图、颜色、先后都算)。新加一种轨道时不用管它,但轨道的目标必须在 `restValue` 里认得出来,不然导出直接抛。
详见 [docs/COCOS.md](docs/COCOS.md)。

Cocos 侧的验证:本机编辑器 `C:/ProgramData/cocos/editors/Creator/3.8.8/CocosCreator.exe`(引擎源码在它的
`resources/resources/3d/engine/`,写法一律照源码),`--project <工程> --build "configPath=<json>"` 命令行构建 web 版,
`.claude/launch.json` 的 `cocos-probe` 起静态服务在浏览器面板里看,`cocos-collect`(`tools/cocos/collect.mjs`)收页面 POST 过来的帧,
探针工程的生成脚本在 `tools/cocos/probe/`。原生用编辑器自带的模拟器 `engine/native/simulator/Release/SimulatorApp-Win32.exe
-workdir <build/windows/data>` 跑命令行构出来的 Windows 包(没 VS 时 cmake 那步报错,`data/` 已经齐了;⚠️ workdir 里要放一份
`config.json`,内容 `{"waitForConnect": false}`、键在顶层 —— 别拷模拟器自带的那份,它包在 `init_cfg` 里解析器不认,
标志是随机内存、时不时卡在等调试器);两边都用 `AgcCapture.ts` 渲到 RenderTexture 读像素交给
collect.mjs,逐帧比;Android 真机:`build-android.json` 命令行构建只生成 gradle 工程,自己 `gradlew.bat probe:assembleDebug`(JDK 17,SDK / NDK
路径在 `~/.CocosCreator/profiles/v2/packages/android.json`),`adb reverse tcp:8082 tcp:8082` 把帧送回电脑。⚠️ 浏览器面板藏着时页面的 rAF 不走,引擎初始化卡在等第一帧 —— 打开构建目录旁的
`probe.html`(把 `requestAnimationFrame` 换成 `setTimeout` 再加载 `index.js`);探针场景的相机要清颜色(`_clearFlags=7`),不然
面板藏着时绘制缓冲不清、截图全是上一帧的鬼影。⚠️ 静态服务不发缓存头:隔了几天重建再打开同一个地址,浏览器按启发式缓存直接用旧的剪辑 / 场景
(2026-11-26 被它骗过,以为修复没生效)—— 换个源地址(`localhost` ↔ `127.0.0.1`)打开;探针工程 `assets/export/<骨架>/` 里早期命名的
`<骨架>@<动画>.anim` 和现在的 `<动画>.anim` uuid 相同,留着会被引擎拿去用,重导前清掉。端到端测试把写出的 prefab 和 `.anim` 读回来按 Cocos 的规则算四角 / 网格顶点 /
谁被裁 / 显隐 / 先后 / 颜色(网格顶点 import 运行时那份蒙皮代码算),和 Spine 求值比。

Unity 角色读回(我们导到 Unity、又在 Unity 里改过的,或别人在 Unity 里做的)→ Godot / Cocos / Spine JSON:

```bash
pnpm from-unity <Unity 角色目录> --to godot|cocos|vat|json [--out 目录] [--ppu 100] [--skin 初始皮肤] [--color-space linear|gamma] [--isolate auto|on|off] [--rp urp|builtin] [--fps 30]
```

**按 Unity 的规则读**:带渲染器的物体下面挂着东西 / 被动画驱动时也是骨骼;显示 = `m_Enabled` 且各级 `m_IsActive`;
`m_Sprite` 逐帧换图;排序按 Sorting Group → Layer → Order → z。我们导出的物体名 `<slot>[__键名][#帧][@皮肤]` 只用来合 slot、分皮肤。
⚠️ **验收的参照物是 Unity 的规则**(`unity-import/unityEval.ts` 独立求值,顶点 + 画了哪些 + 先后),不是原 Spine。
**PSD Importer 的角色(`.psb` / `.psd`)也能读**:按 `.meta` + Photoshop 图层把 Unity 导入时在内存里生成的 prefab 和大图重建出来
(`unity-import/expandPsd.ts`),标准答案是 Unity 自己导入的结果(`tools/unity/AnimatorGoDumpPsd.cs` 导出,存在 `res/unity-psd/`)。
SpriteResolver 换装、2D IK 还读不了(会报)。详见 [docs/UNITY-2D.md](docs/UNITY-2D.md) 第 16 节。
`--to cocos` 和 `--to godot` 一样是「读成中转模型 → 现成的写出器」(`pnpm cocos` 那一个,运行时脚本同样拷到输出目录 `AnimatorGoRuntime/`,
`--isolate` 同义);端到端测试里有四个样本走这条路(`cocos/export.test.ts` 的 `viaUnity`),探针里和 Spine → Cocos 的画面逐像素对过。

跑单个测试文件:`pnpm exec vitest run src/core/math.test.ts`
跑单个用例:`pnpm exec vitest run -t "旋转差值走最短路径"`

## Unity 侧的验证工程

`UnityAnimationGo/` 是一个 Unity 6000.3 + URP + 2D Animation 13.0.2 的空工程,
**专门用来验转换产物**,不是要在里面做功能。

```bash
pnpm unity res/spine/4.1 --out UnityAnimationGo/Assets/AnimatorGo
```

自检脚本的源码在 [tools/unity/AnimatorGoVerify.cs](tools/unity/AnimatorGoVerify.cs),
拷进 `UnityAnimationGo/Assets/Editor/` 才能用:

```bash
cp tools/unity/AnimatorGoVerify.cs UnityAnimationGo/Assets/Editor/
```

然后在 Unity 里:`Tools ▸ AnimatorGo ▸ 检查转换产物`,或 `▸ 摆一个对比场景`。
它盯的是**两类只有 Unity 自己知道、而且都不报错**的问题:

1. **动画曲线的 `path` 指不到真实物体** —— Unity 直接忽略这条曲线,
   表现是「某个部件就是不动」,控制台一声不响
2. **SpriteSkin 校验不过** —— 网格摊成一团或干脆不显示

**自己看效果不用等人截图**:`tools/unity/AnimatorGoRender.cs` 把产物的动画在编辑器里逐帧渲成 PNG
(batchmode 可跑,不能加 `-nographics`),然后用 Read 直接看图。环境变量选范围:
`ANIMATORGO_RENDER_PREFABS` / `_CLIPS` / `_STEPS`;`_MODE=animator` 走真正的 Animator 状态机(含 Write
Defaults,最接近运行时);`_FOCUS=<物体名>` 放大看局部;`_HIDE=a,b` 关掉某些渲染器对比;`_DEBUG=1` 顺带写
每帧亮着的渲染器占图上哪块、颜色是什么;`_SKIN_WEIGHTS=1|2|4|255` 改蒙皮根数(默认 4 —— batchmode 的默认档是 1 根,
不设的话 SkinnedMeshRenderer 的网格全是刚性的;SpriteSkin 不受影响)。输出到工程目录下 `Renders/`。编辑器占着 UnityAnimationGo 时,
把 `Packages/` `ProjectSettings/` `Assets/Settings/` 拷到临时目录另起一个工程跑。
⚠️ 自己写 Unity 验证脚本时:批处理里所有 `cam.Render()` 都在编辑器的同一帧,SkinnedMeshRenderer 的蒙皮矩阵每帧只算一次 ——
要开 `forceMatrixRecalculationPerRender`,否则换了姿势还是上一次的矩阵、进程里第一次渲染还整个不画(2026-10-09 之前的渲染都中过);
改了 `QualitySettings` 要改回去,退出时会存进工程设置。要看真正的帧循环,用 PlayMode 测试(`-runTests -testPlatform PlayMode`)。

⚠️ **batchmode 传给 Unity 的工程路径不能含 8.3 短名(`ZHE~1.HUA` 这种带 `~` 的)。** 实测同一个工程,
短路径下用户脚本(Assembly-CSharp)的 MonoScript 全部挂不上类:prefab 里的组件变成 missing script,
连 `SaveAsPrefabAsset` 都写出 `m_Script: {fileID: 0}`,日志里只有一条 named pipe 的 warning。
换成长路径(`C:/Users/zhe.huang/...`)一切正常。scratchpad 目录默认就是短名,要自己展开。
另外工程路径**别太深**:scratchpad 下的工程,`Library/PackageCache/` 里 inputsystem 的 uxml 会超过 260 字符,
日志里一片 `DirectoryNotFoundException` / `Host type is not matching`。⚠️ 不只是噪音:`com.unity.collections` 的 ILSupport.dll 也超长,
Burst 加载失败,SpriteSkin 校验抛异常、渲染工具直接挂(2026-10-10 实测)—— 要渲染的临时工程放到路径短的地方(如 `%TEMP%/agb/`)。

⚠️ **验产物一律要 Play 起来看,setup 姿势的静态对比不算数。** 皮肤全导出、挂图节点初始全亮、
逐帧绘制顺序、预乘 alpha —— 四个 bug 全是「场景里看着好的,一播就露馅」。

⚠️ **`UnityAnimationGo/Assets/` 整个是 gitignore 掉的**,库里只留
`Packages/` + `ProjectSettings/` + `README.md` 这层骨架。所以 Unity 侧要写的
C# 一律放 `tools/unity/`,不要只留在工程里 —— 那等于没进版本控制。

## 当前进度

**骨骼、时间轴、图片部件、slot 编辑和图集打包的 MVP 已完成**：

- `core/` 变换数学、骨骼层级、动画求值(rotate/translate/scale/shear 四通道,线性/stepped/贝塞尔曲线)
- PixiJS 骨骼渲染层、原图预览层、撤销重做(不可变快照 + merge key 合并)
- 时间轴:播放、擦洗、按通道分行、打关键帧(K 固化全部已有通道)、删关键帧
- 完整 TRS 编辑:视口工具 R/T/S 拖拽 + 属性面板数值编辑
- Slot 编辑:绘制顺序、改名、解绑、颜色、混合模式(皮肤下标自动重排)
- 正式图集打包:MaxRects + 裁透明边 + 旋转,写 `atlases/*.png` + `.atlas`,带预览
- 项目打开/保存、图片导入、添加骨骼、图片绑定到骨骼
- `ProjectData` / JSON 文档转换、构建期 importer / exporter 插件注册表

编辑器有两个模式,**同样是拖骨骼,行为不同**:
`setup` 改绑定姿势,`animate` 在当前时刻打关键帧(值 = 绝对值 − 绑定值,scale 是 ÷)。

**图集区域名和 `attachment.path` 用图片文件名(`image.path`),不是 imageId** ——
imageId 的冒号会撞上 `.atlas` 文本语法;文件名两边一致,重新打包不用动任何绑定。

**编辑器后续设计,当前不做:** 三套引擎的原生运行时与实际播放验证、编辑器内的 Spine 导入/导出、曲线编辑器 UI、IK、网格形变。

Godot / Unity / Cocos 的统一 Runtime Package 与模板在 `runtime-templates/`。这是**冻结的编辑器后续设计**，
不是当前转换器主线；不要继续投入。若未来恢复，运行时分别用 GDScript / C# / TypeScript 实现，
**不要引入 C++ 共用库**。

当前交接状态和下一步请先读 [docs/PROGRESS.md](docs/PROGRESS.md)。

**已知限制(刻意抛错而非静默忽略):**
`BoneData.inheritRotation / inheritScale` 的非默认值会在 `Skeleton` 构造时抛错。

## 多语言

界面支持 en / zh / es / fr / de,实现在 [src/i18n/](src/i18n/)。

**加新界面文案时:先加到 [locales/en.ts](src/i18n/locales/en.ts)** —— 它是 key 的唯一真源,
其余四个语言声明成 `Record<TranslationKey, string>`,少一个 key **编译不过**。

- 组件里:`const t = useT()`,然后 `t('toolbar.save')`
- 组件外(工具函数、抛异常):`tt('error.imageSize')`
- 占位符写 `{name}`;漏传参数时**原样保留**不静默变空串,便于发现
- **不要把文案写进模块级常量** —— 常量求值早于语言选择,切换语言不会更新。
  存 key,渲染时再翻译(见 `Timeline.tsx` 的 `CHANNEL_KEY`)

`i18n.test.ts` 会校验五个语言的 key 集合一致、无空串、占位符一致。

## 先读这些

设计理由都在文档里,不要在本文件重复:

| 文档 | 内容 |
|---|---|
| [README.md](README.md) | 项目理念与范围 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构、`core`/`render` 分层、导出器职责、算法选型 |
| [docs/FORMAT.md](docs/FORMAT.md) | **格式规范** —— 所有运行时的共同契约 |
| [docs/DECISIONS.md](docs/DECISIONS.md) | 已否决方案及理由 |
| [docs/CONSTRAINTS.md](docs/CONSTRAINTS.md) | 约束 → 关键帧:求解规则、标准答案的用法、烘焙的坑 |
| [docs/VAT.md](docs/VAT.md) | Unity 的 VAT 出口:数据怎么排、着色器的规则、表达不了的、验证 |

## 硬约束

### 中转模型必须是超集,不能用编辑器的格式

跨格式转换走中转模型(2N 个转换器而非 N²),模型形状取自 **Spine** ——
它在五个格式里最丰富。

**绝对不能用 `src/core/` 编辑器格式当中转** —— 它是 Spine 的子集,
Spine 资产过一遍会**静默**丢掉约束、皮肤、网格形变。

### 版本迁移不走中转模型

Spine 3.8 ⇄ 4.1 两边数据模型相同,直接在 JSON 树上变换,**不认识的字段原样透传**。
走一遍中转反而可能丢东西。见 `src/spine-convert/`。

### 有损必须报告,不得静默

Unity / Cocos 没有 slot、skin、path 约束的对应物 —— 这不是"难",是"不存在"。
每次转换产出 `ConversionIssue`(loss / approximated / info)。

**「Spine → Unity → 改 → 转回 Spine」的往返做不到**,不要朝这个方向投入。

### `core/` 不得依赖任何渲染 API

```
core/     纯数学。(数据文件, 时间) → (顶点数组, UV, draw order)
render/   薄适配层。PixiJS / Godot / Unity / Cocos 各一个
```

编辑器的动画预览就是第一个运行时,同一份 `core/`。**任何让渲染 API(PixiJS、WebGL、引擎类型)泄漏进 `core/` 的改动都要拒绝** —— 那会让每个引擎都得重新设计一遍,是本路线唯一真正会失控的地方。

### 格式约定不得随手更改

[docs/FORMAT.md](docs/FORMAT.md) 里的约定表(Y 轴、旋转方向、矩阵约定、关键帧语义、颜色空间)是四个运行时的共同契约。改动任何一条都要同步所有运行时和文档。

特别注意:**关键帧值是相对绑定姿势的偏移,不是绝对值。**

### 坐标系/色彩空间转换只在导出器里做

运行时拿到什么用什么,不做任何转换。

## 范围控制

单人项目,**范围控制优先于功能完整度**。不要提议「对标 Spine」式的功能扩张。

**正确性的标准是肉眼看不出问题**,不是像素级一致。不要主动引入跨引擎逐值比对、容差断言这类产品级基础设施 —— 已评估并推迟,见 [DECISIONS.md](docs/DECISIONS.md)。

## 不要重新提议

以下均已评估否决,理由见 [docs/DECISIONS.md](docs/DECISIONS.md)。不要因为「技术上可行」重提:

- 复制、移植或翻译 Spine Runtime 源码(解析器与序列化器必须自行实现;约束求解器拿运行时的**输出**当黑盒答案对照,不看源码)
- Live2D `.moc3` 导出
- DragonBones 格式作为中转模型
- 用编辑器的 `core/` 格式当中转模型(它是子集,会静默丢特性)
- 跨工具往返编辑(Spine → Unity → 改 → 转回 Spine)
- Rust + wgpu + egui 技术栈

~~导出引擎原生动画格式~~ 已不在此列 —— **那正是现在要做的事**。
旧的「自建格式 + 每引擎运行时」路线已随转向作废。

## 实现顺序

顺序由依赖关系决定:**10 条转换路径没有一条不经过「读写 Spine JSON」。**

1. **Spine JSON 读写 + 3.8 ⇄ 4.1** ← 地基,且是唯一能逐字段对标准答案的
2. 中转模型定型(用 Spine 的数据模型形状)
3. Unity 出 + Unity 进(最重的一块 —— `.meta` 里的 SpriteBone/权重、GUID 稳定性)
4. Godot / Cocos
5. 编辑器(可选,届时再决定)

## 动手前必须知道的坑

- ⚠️ **撤销重做必须在写第一个编辑操作之前设计好**(命令模式或不可变状态快照)。事后 retrofit 等于重写编辑器核心
- **图集的 `rotate` 和 `offsets`** —— 少处理任何一个,所有切图锚点都会无规律偏移
- **动画融合的三个坑** —— 「没有关键帧」≠「值为 0」、离散属性无法插值、旋转走最短路径。详见 [FORMAT.md](docs/FORMAT.md#5-动画融合)
- **自动权重必须用测地距离**,不能用直线距离,否则两腿贴近时权重互相渗透
- 真正吃时间的是**时间轴/曲线编辑器的交互**和**权重刷的手感**,不是骨骼数学
- ⚠️ **JSON 读写一律拿真实导出比,不能只做「我们写 → 我们读」的自洽往返** —— 自洽往返让三处写法错误
  (4.x 的 attachment 时间轴少一层 `deform`、两版的曲线写法)一直是绿的,读真实文件直接崩。
  真实写法的片段在 `src/spine-format/json/realFormat.test.ts`;`.skel` 同理,验收拿全盘真实骨架跑逐字节往返
- ⚠️ **贝塞尔控制点两版不是一个坐标系**:3.8 是归一化的百分比,4.x 是绝对时间/取值。
  弄混了不崩溃,只是所有缓动悄悄变形 —— 这是本项目最难自己发现的一类错。
  见 [SPINE-BINARY.md](docs/SPINE-BINARY.md) 7.4 与 `src/spine-format/bezier.ts`
- ⚠️ **3.8 的旋转时间轴相邻两帧之间走最短路径,4.x 不折**(对照两个版本的运行时定的)—— 导出到引擎前要把 3.8 的旋转键改写成连续的角度
  (`prepare.ts` 的 `unwrapRotations`),不然差到 180° 以上的两帧多转一圈。`pnpm convert` 两个方向也都改写(`skel/convert.ts` 的「旋转」一节):
  3.8 → 4.x 展开(先展开再换算贝塞尔,阶梯键的下一帧照原值写),4.x → 3.8 在 3.8 表达不了的段中间插键(差到 180° 以上的,和「首尾取值相同、
  中间有起伏」的贝塞尔 —— 3.8 的曲线是「百分比 × 首尾差值」)。⚠️ 折不折按 **float32** 的差值定(`rotationTurns38`,运行时实测)。
  ⚠️ 带这种键的时间轴**往返不再逐值相同**(播放等价)。⚠️ 拆过的贝塞尔段两个运行时之间不是逐点相同(运行时的 10 截折线近似),
  要按精确曲线比。见 [CONSTRAINTS.md](docs/CONSTRAINTS.md) 5.1
- ⚠️ **降级(`--to 3.8`)的文件头 hash 必须是字符串,不能是 null** —— 3.8 的运行时读到 null 直接抛异常,整个骨架加载不了(实测;以前所有
  降级产物都这样)
- ⚠️ **3.8 的一帧只有一条曲线、所有分量共用**(取值 = 起点 + (终点 − 起点) × Y),4.x 每个分量一条,还能把 X、Y 拆成两条单轴时间轴。
  降级时位移 / 缩放 / 斜切走 `skel/sharedCurve.ts`:两个分量各自的曲线在容差内(位移 0.25 像素 / 缩放 0.001 / 斜切 0.05°)拟合成共用的一条,
  贴不上的地方插键;X、Y 两条单轴的**必须合成一条**(各转成一条双轴的话 3.8 里后一条把前一条整个盖掉,实测)。判「表达不了」要按取值差多少,
  不能按归一化之后形状是不是同一条(取值几乎不变的分量会大量误报)。⚠️ 时间上折返的贝塞尔(时间控制点出界到不单调,真实数据里有)劈不了;
  判据是导数变不变号,**不是**控制点出没出界。见 [SPINE-BINARY.md](docs/SPINE-BINARY.md) 第 11 节
- ⚠️ **约束 mix 时间轴的帧,取值的字段名跟着版本走**(3.8:`mixTranslate` / `mixScale` / `mixShear`;4.x:`mixX` `mixY` …)—— 约束定义读进来时
  归一化成 4.x 的形状了,帧没有。转版本要改名,不改的话写出器取不到值、写进文件的是 **NaN**(两个方向都中过)。
  X、Y 两个轴的 mix 不一样的 3.8 放不下,报 loss
- ⚠️ **4.x JSON 里单轴时间轴的键是全小写的**(`translatex` / `scaley` …;骨骼定义里的 `scaleX` 才是驼峰)—— 写成驼峰运行时直接报
  `Invalid timeline type`、整个文件加载不了。JSON 的写法除了拿真实导出比,还可以让运行时读一遍:`tools/spine-oracle` 的清单里可以放 `.json`
- ⚠️ **JSON 里 clipping 的 `end` 是 slot 的名字**(`.skel` 里是下标)—— 写成下标运行时报 `Error reading attachment`、整个骨架加载不了;
  读的时候数字(以前写的)仍认,不写 = 裁到最后。姿势导出里看不到 end slot,验的时候用 `tools/spine-oracle --clips`。
  见 [SPINE-BINARY.md](docs/SPINE-BINARY.md) 11.4
- ⚠️ **拿运行时的导出做比对,一边是 NaN / 无穷(导出里是 null)要算失败,不能跳过** —— 跳过的话「约束 mix 写成 NaN」这种整根骨骼坏掉的
  反而一声不响地通过(rotate 那一轮就这么漏了)。比对用 `tools/spine-oracle/compare.mjs`(两份导出逐骨骼比),别重写
- ⚠️ **图集(`.atlas`)也分版本**:4.0 换了文本的写法(`bounds:` / `offsets:`,缺省值不写),3.8 的运行时只认旧的(每一行都要有、顺序固定),
  4.x 两种都读。降级时改成旧写法(`skel/atlasFormat.ts`,只按文本换写法),升级原样拷。验的时候用 `tools/spine-oracle --atlas` 让运行时读;
  ⚠️ 两个版本的运行时对旋转区域的 `width / height / rotate` 记法不同(3.8 是摆正后的、4.1 是图集里占的),跨版本比 uv 和 `degrees`。
  见 [SPINE-BINARY.md](docs/SPINE-BINARY.md) 第 10 节
- ⚠️ **约束求解器给出的「局部值」不能直接拿来烘** —— 它(和 Spine 一样)是相对父骨骼当时的矩阵折出来的,约束的骨骼列表里子骨骼排在
  父骨骼前面时就是旧的。烘焙一律由最终的世界矩阵反解;验烘焙要拿「烘完按普通骨骼动画求值」对运行时,只验求解器的世界矩阵验不出来。
  阶梯、改挂、每条动画都写这几条也是这么逼出来的,见 [CONSTRAINTS.md](docs/CONSTRAINTS.md) 第 3 节
- **加权网格的绑定姿势不是 setup pose** —— 「第二套」网格是在动画中某个姿势下画的,
  必须从网格自己的逐顶点骨骼坐标反解。见 [UNITY-2D.md](docs/UNITY-2D.md) 第 6 节
- ⚠️ **缩放不是全局的** —— 一个网格可以被画成图片的任意倍数。只有**加权网格**
  没地方放自己的缩放(绑定姿势只有 TR),所以只能由它约束纹理的 `pixelsPerUnit`;
  region 和不加权网格各自用节点 `localScale` 扛。当成一个全局常数会让个别部件
  差出几百像素。见 [UNITY-2D.md](docs/UNITY-2D.md) 第 8 节
- ⚠️ **Blend Shape 的增量不能抄 Spine 的逐影响偏移** —— 那些偏移换到世界空间并不一致
  (MC2 里 12~22% 的顶点分歧 >0.5px)。要按关键帧时刻的姿势反解 `M(Pₖ)·δ = Δₖ`。
  增量是「加完再蒙皮」(实测),与 Spine 同序。见 [UNITY-2D.md](docs/UNITY-2D.md) 11.4
- ⚠️ **Spine 的图集是预乘 alpha 的,Unity 的 sprite 材质按直通 alpha 混合** —— 不还原的话半透明部件
  发黑(face4 的红晕变成脸上一块深色叠加物),实心图只有一圈暗边看不出来。烘焙前按像素判断并还原,
  见 [UNITY-2D.md](docs/UNITY-2D.md) 第 10 节
- ⚠️ **attachment 自己也有颜色**,Spine 画的时候乘在 slot 颜色上 —— Unity 导出乘进每个挂图节点的颜色,颜色曲线跟着缩放。
  ⚠️ **SkinnedMeshRenderer 的顶点色在线性工程里 Unity 不做 sRGB 换算**(`m_Color` 做,实测同一个 `808080` 顶点色画成 `bcbcbc`),
  线性工程要先换成线性值再写,色彩空间从工程的 `ProjectSettings.asset` 认(认不出按 Linear,报 approximated)。见 [UNITY-2D.md](docs/UNITY-2D.md) 第 19 节
- ⚠️ **SkinnedMeshRenderer 不会自动带 sprite 的纹理**,挂默认材质是纯白;每张图集页要写
  一个引用了它的 `.mat`。渲染器 `m_Quality` 写 4,但工程 Quality 的 Skin Weights 是上限 ——
  真实工程 Low/Medium 档只有 2 根,这些网格在那几档照样只用 2 根
- ⚠️ **SkinnedMeshRenderer 的 `m_Bones` 可以重复同一根骨骼、各配一个 bindpose**(实测 BakeMesh 误差 0)—— Spine 加权网格每个影响
  各存一份局部坐标,绑完又改过顶点的网格靠它精确表达。别再走「逐帧加修正 Blend Shape」:准是准,产物涨到 2~3 倍,
  在 Unity 里改骨骼动画修正也不跟着变。见 [UNITY-2D.md](docs/UNITY-2D.md) 11.6
- ⚠️ **`.anim` 一条曲线里不能有两个写出来时刻相同的键**(7 位有效数字)—— Unity 不报错,切线除以 0,
  实测权重冲到 −3×10¹⁸。Spine 的 float32 关键帧时刻和 30 fps 采样网格会撞上。见 [UNITY-2D.md](docs/UNITY-2D.md) 11.3
- ⚠️ **`.meta` 里有顶点就必须有等量的 `weights`,哪怕这个 sprite 没有骨骼** ——
  Unity 的加载器会无条件读 `m_Weights[0]`,空数组直接 NRE,而这个异常会中断
  整个 sprite 循环,**让排在后面的 sprite 全部拿不到网格**(连带一片
  SpriteSkin 报 InvalidBoneWeights)。见 [UNITY-2D.md](docs/UNITY-2D.md) 6.5
