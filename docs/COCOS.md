# Spine → Cocos Creator 3.8

中转模型(Spine 的数据模型)→ Cocos Creator 3.8 的**原生节点 + `cc.Animation` + `.anim`**。目标和 Unity / Godot 导出一样:
不装 Spine 运行时,拖进工程就能播,骨骼和动画在 Cocos 的动画编辑器里能改。图片部件零脚本;网格 / deform / 遮罩走两个
自带的脚本组件(`AnimatorGoMesh` / `AnimatorGoClip`,第 11 节),CLI 拷到输出目录 `AnimatorGoRuntime/`,和产物一起进工程。

```bash
pnpm cocos <骨架文件或目录> [--out 目录] [--atlas 图集] [--skin 初始皮肤] [--dry-run]
```

本机 Cocos Creator 在 `C:/ProgramData/cocos/editors/Creator/3.8.8/`(Cocos Dashboard 装的),引擎源码在它的
`resources/resources/3d/engine/`—— **所有写法都照源码和实测**,文档只写结论。

## 0. 方案:图片部件原生,加权网格走脚本组件(2026-11-04 用户定)

Cocos 2D **没有蒙皮**。`cc.Sprite` 只画矩形;3D 的 `SkinnedMeshRenderer` 能通过 `UIMeshRenderer` 放进 UI(实测能画、能动、
morph 也能动),但它不是 `UIRenderer`,**不参与 `Sorting2D` 排序** —— 场景里一有 `Sorting2D`,这些网格的先后就不受控
(旧管线全压在最上面,新管线碰巧跟节点顺序)。而挂在骨骼下的 Sprite 又必须靠 `Sorting2D` 才能按 Spine 的绘制顺序画。
两样拼不到一起。

三条路比过(运行时性能 / 效果 / 编辑器里能改什么 / 现成工具),用户定了:

1. **图片部件走原生**(本文档):Sprite + Sorting2D + `.anim`。零脚本。—— ✅ 已做
2. **网格(加权、deform)和遮罩走脚本组件**:`UIRenderer` 子类 + 自定义 assembler,CPU 蒙皮,和 Sprite 一起批处理、一起被 Sorting2D 排序;
   deform 按 Spine 原公式「先加偏移再蒙皮」,每顶点骨骼数不限;遮罩在渲染器里裁三角形。架构和 Cocos 自带的 Spine 组件相同。—— ✅ 已做(2026-11-06,第 11 节)

否决的:全部当 3D 模型(每个部件一个 draw call、绘制顺序动画做不了、glTF 子资源 id 的哈希规则没找到);只做图片部件(一半角色明显不对)。

## 1. 实测结论(2026-11-03 探针工程,Cocos Creator 3.8.8)

| 事 | 结论 |
|---|---|
| 坐标 / 单位 | Spine 的像素 = Cocos UI 的单位,Y 朝上、角度逆时针为正 —— **不用换算** |
| 按 Spine 绘制顺序画 | 部件挂在骨骼下时只能靠 `cc.Sorting2D`(`sortingOrder` 大的后画),不然按层级顺序。**工程要开 sorting-2d 功能**(3.8 新建的 2D 工程默认开;`settings/v2/packages/engine.json` 的 `includeModules` 里有 `sorting-2d`) |
| `.anim` 能驱动的 | 节点 `position` / `eulerAngles` / `scale`(VectorTrack)、节点 `active`(ObjectTrack)、`cc.Sprite.spriteFrame`(ObjectTrack)、`cc.Sprite.color`(ColorTrack)、`cc.Sorting2D.sortingOrder`(RealTrack 阶梯)、`cc.UIOpacity.opacity` —— 全部实测过 |
| 曲线 | `cc.RealCurve` 每帧一个插值模式(直线 / 阶梯 / 三次),三次段开了权重后**控制点是绝对的**,Spine 的贝塞尔逐点还原(第 4 节) |
| 混合 | `cc.Sprite` 自己有 `_srcBlendFactor` / `_dstBlendFactor`,不用自定义材质 |
| 图片的子资源 id | 一张图导成 sprite-frame 后两个子资源 id **固定**:贴图 `@6c48a`、spriteFrame `@f9941`(所有工程一样)。glTF 等别的子资源的 id 是按名字算的 5 位哈希,asset-db 是加密的,试了 20 多种哈希没对上 —— 所以不走 glTF |
| `.meta` | 写 `imported: false` + 自己的 `uuid` + `userData`,资源库第一次打开时补全,uuid 和导入设置都保留 |
| 图片裁边 | sprite-frame 的 `trimType` 默认 `auto`(资源库把透明边裁掉再改 rect / offset),要写 `none` —— 我们的锚点是按整张图算的 |
| 命令行构建 | `CocosCreator.exe --project <工程> --build "configPath=<json>"`,json 里 `platform` / `scenes` / `startScene` / `includeModules` 等;退出码 36 但产物正常 |
| 浏览器面板 | 面板藏着时页面的 rAF 根本不走:引擎初始化就卡在等第一帧(`game.inited` 一直 false,主包都不加载)。在页面脚本之前把 `requestAnimationFrame` 换成 `setTimeout`(第 9 节的 `probe.html`)就一切正常;初始化完之后再 `director.tick` 自己驱动也行,初始化之前调它会把初始化弄坏 |
| 脚本组件 | prefab 里的 `__type__` = 脚本资源 uuid 的**压缩形式(23 个字符)**:前 5 个十六进制原样、其余每 3 个 → 2 个 base64 字符(`src/cocos/ids.ts` 的 `compressUuid`,对照构建产物里的 `_RF.push({}, "f5ec8w5dYx6dOIk+Mm7CxJm", "AnimatorGoMesh")`);`.anim` 里 ComponentPath 用 ccclass 的**名字**(`getComponent` 按名字找)。`.ts.meta` 是 `importer: typescript`。**一个文件只能有一个 Component**(同一文件里第二个会把第一个的类 id 顶掉) |

## 2. 产物长什么样

```
AnimatorGoRuntime/              ← 有网格 / 遮罩的骨架才需要,输出目录下只拷一份:AnimatorGoMesh.ts、AnimatorGoClip.ts、
                                   AnimatorGoSkinning.ts(+.meta,uuid 固定),和产物一起拷进 assets/
<名字>/                          ← 整个目录拷进工程的 assets/(.meta 一起拷,uuid 才不变)
  <名字>.prefab (+.meta)         ← 根节点挂 cc.Animation(playOnLoad 播第一条)
  <动画>.anim (+.meta)           ← 每条动画一个剪辑,循环。⚠️ 剪辑在 Cocos 里的名字是文件名(资源库按文件名起,`_name` 不算数,
                                   实测),所以文件就叫动画名,`getComponent(Animation).play('idle')` 才对得上
  images/                        ← 每个图集区域一张 PNG(摆正、裁好、直通 alpha),+ AutoAtlas.pac 构建时打成图集
<名字>.meta
```

节点树:

```
<名字>                         cc.UITransform、cc.Animation
  sorting-begin                排序边界 AnimatorGoSortingBoundary(第 12 节),根节点下第一个;带脚本组件的骨架默认有
  <骨骼>                       普通节点:position / eulerAngles.z / scale = Spine 的 setup 值
    <骨骼>…
      <slot>[__<键名>][ #帧]    图片部件:cc.UITransform + cc.Sprite + cc.Sorting2D(sortingOrder = slot 下标)
      <slot>[__<键名>]          网格(含遮罩范围里的图片部件):cc.UITransform + AnimatorGoMesh + cc.Sorting2D,节点恒等,顶点自己带骨骼
      <slot>[__<键名>]          遮罩:AnimatorGoClip
      <slot>__<键名> (<皮肤>)   具名皮肤的部件外面包一层,皮肤开关打在它的 active 上(第 6 节)
        <slot>__<键名>
  sorting-end                  排序边界,根节点下最后一个
```

写法照 3.8.8 编辑器自己写出的文件(`editor/assets/default_prefab/ui/Canvas.prefab`、`Button.prefab`):对象数组,
`__type__` 是类名,`{"__id__": n}` 引用数组下标,`{"__uuid__": "…"}` 引用资源;每个节点带 `cc.PrefabInfo`、每个组件带
`cc.CompPrefabInfo`(`fileId` 22 个字符,我们按路径哈希)。uuid 一律按名字哈希(`src/cocos/ids.ts`),重新导出不变。

## 3. 部件怎么摆

**region attachment**:Spine 画的是 `width × height`(再乘 scaleX/Y)的矩形,中心在 (x, y),绕 rotation 转;图集里存的是裁掉透明边
的那一块(`offsetX / offsetY` = 裁剪矩形在原图里的左下角)。节点取 attachment 自己的变换,Sprite 画裁剪矩形:

```
contentSize = (region.width · width/originalWidth,  region.height · height/originalHeight)
anchor      = ((originalWidth/2 − offsetX) / region.width,  (originalHeight/2 − offsetY) / region.height)
```

`_sizeMode` 写 CUSTOM(0)、`_isTrimmedMode` false:矩形由 UITransform 定,Sprite 的 simple assembler 画的就是
`[−ax·w, (1−ax)·w] × [−ay·h, (1−ay)·h]`(源码 `assembler/sprite/simple.ts`)。端到端测试里 region 四角和 Spine 差 < 0.05 像素。

**网格**:`AnimatorGoMesh`,顶点照 Spine 原样存(第 11 节),精确;**遮罩范围里的图片部件**也走它(Sprite 裁不了),四角按
Spine 的 UpdateRegion 算到 slot 骨骼局部,单影响。

**斜切 / 继承模式**:Cocos 的节点没有斜切,和 Unity 一样忽略(报近似)。端到端测试按同样忽略的 Spine 求值(`unityCompatible`)比,
别的地方必须精确。节点只有完整继承:非默认继承的骨骼前处理里已经按 Spine 里的姿势烘成关键帧、改成默认继承了
([CONSTRAINTS.md](CONSTRAINTS.md) 第 3 节末尾),到写出器这里还带着继承模式的只剩初始皮肤下没启用的皮肤专属骨骼(按完整继承摆,报近似)。

## 4. 动画

`cc.AnimationClip` 3.x 的 `_tracks` 写法(`src/cocos/clip.ts`)。轨道目标是 `TrackPath`:`HierarchyPath`(从挂 `cc.Animation` 的
根往下的节点路径,`/` 分隔 —— 所以节点名里的 `/` 要换掉)→ `ComponentPath`(可选)→ 属性名。

| Spine | Cocos |
|---|---|
| 骨骼 rotate / translate / scale | `eulerAngles` / `position` / `scale` 的 VectorTrack,各分量一条 `cc.RealCurve`,没动的分量留空(引擎保留原值)。值 = setup + 关键帧(scale 是乘) |
| 换图(attachment 时间轴) | 该 slot 每个部件节点一条 `active` ObjectTrack(阶梯)。4.1 序列帧每帧一个节点,亮 =「键名亮着」且「现在是这一帧」 |
| slot 颜色 | 每个节点一条 `cc.Sprite.color` / `AnimatorGoMesh.color` ColorTrack(r g b a 四条,0..255),= slot 颜色 × attachment 颜色;有贝塞尔的按 30 fps 采样(报近似) |
| 逐帧绘制顺序 | 挪过位的 slot,其节点一条 `cc.Sorting2D.sortingOrder` 阶梯轨道;遮罩的 `AnimatorGoClip.order` / `endOrder` 同样跟着走 |
| deform | 网格 / 遮罩的 `shapeWeights` 一条 RealArrayTrack:每个 shape 一条 RealCurve,打到它的帧上 1、别的帧 0,帧间走 Spine 这帧的曲线(第 11 节) |
| 事件 | 没转(Cocos 的动画事件要有脚本里的方法接),报 loss |

⚠️ **换剪辑回 setup:每条剪辑都给「任何一条剪辑动过的属性」打键**(2026-11-26,`withRestTracks`)。`cc.Animation` 换剪辑时,新剪辑没有键的
属性保持上一条剪辑留下的值;Spine 的 AnimationState 换动画时,上一条动过、新的没动的属性回到 setup 姿势(Unity 靠 Animator 的 Write Defaults、
Godot 靠 RESET 轨道做到同样的事,Cocos 没有对应的机制)。之前只有 deform 的 shape 权重和约束烘出来的骨骼通道每条动画都写,别的轨道只在
有时间轴的动画里写 —— 在真引擎里实测:MX2_cat 先播 `swim` 再切 `idle`,59 个节点里 14 个和直接播 `idle` 不一样,前爪停在游泳时换上的那张图上。

做法:所有剪辑的轨道目标(节点 + 组件 + 属性,position / scale 细到分量)取并集;一条剪辑里自己没有键的,补一个 0 时刻的键,
**值取 prefab 里的**(prefab 摆的就是 setup:`_lpos` / `_euler` / `_lscale` / `_active`、组件的 `_color` / `_sortingOrder` / `order` / `endOrder`)。
骨骼、换图(`active`)、颜色、绘制顺序、遮罩的起止都算;只有一条动画的骨架不用补。零脚本,报一条 info(补了几条)。
代价是每条剪辑多几条只有一个键的轨道:各条动画之间差别越大补得越多,`.anim` 体积 MX2_cat +1.2%、wave +0.5%、Female staff +9.4%、
BBQ_grill +15%、blackrichwoman +24%(7 条动画补了 323 条)。⚠️ 新加一种轨道时,它的目标要在 `restValue` 里认得出来,认不出导出直接抛。

验证:端到端测试里每个样本查「每条剪辑打了键的属性是同一批」,并按引擎的规则(`cocosEval` 的 `after`:没键的属性沿用上一条的值)把每条剪辑
接在前后两条后面播、和单独播比,位置 / 显隐 / 换图 / 颜色 / 先后 / 遮罩全等;关掉补轨道 15 条里 14 条失败。**真引擎里**(Web 探针,页面里用
`anim.play` 真切剪辑、等两帧再读每个节点的位置 / 旋转 / 缩放 / active / 颜色 / sortingOrder / 遮罩起止 / shape 权重):MX2_cat、BBQ_grill、
Easter_card、customer_1、Unity → Cocos 的 MX2_cat、wave(14 条动画,每条接在前一条后面)、blackrichwoman(7 条动画,42 种先后全试)——
播完 A 切 B 和新场景里直接播 B,逐节点 0 个不同。

**曲线**(`src/cocos/curve.ts`):`RealKeyframeValue` 的 `interpolationMode` 管这一帧到下一帧那段 —— LINEAR / CONSTANT(阶梯)/ CUBIC。
三次段由本帧的 `rightTangent` + `rightTangentWeight` 和下一帧的 `leftTangent` + `leftTangentWeight` 决定,
开了 `tangentWeightMode` 之后(引擎 `evalBetweenTwoKeyFrames`):

```
控制点 = (time + cos(atan(tangent)) · weight,  value + sin(atan(tangent)) · weight)
```

tangent 定方向、weight 定离端点多远(时间 / 值平面的欧氏距离)。Spine 的控制点是绝对的时间 / 值,正好逐点还原:
`tangent = dy/dx, weight = √(dx²+dy²)`;控制点贴在端点上 weight 写 0 就是。求值时引擎在时间轴上解三次方程取参数再算值,
和 Spine 是同一条曲线。端到端测试把引擎的求值移植过来(`evaluateRealCurve`)逐点比。

⚠️ 第一帧之前 Spine 用 setup 值,Cocos 保持第一帧的值 —— 第一帧不在 0 时在 0 补一个 setup 值的阶梯键。
⚠️ 引擎找关键帧按 **1e-6 秒**认同一时刻(`binarySearchEpsilon`):关键帧 1.1666667 和采样网格的 1.166667 是两个 double,
写进曲线就是同一时刻的两个键 —— 靠得太近的只留一个(`distinctTimes`)。

## 5. 图

每个用到的图集区域一张 PNG:从图集页上摆正着抠出来(旋转 90° 的区域按 bakeAtlas 同一个映射转回),预乘 alpha 的还原成直通。
`.meta` 写成 sprite-frame 类型,子资源 `@6c48a`(texture)+ `@f9941`(spriteFrame),`trimType: none`、`packable: true`
(运行时动态合图)。目录里放一个 `AutoAtlas.pac`(内容照 `default_file_content/auto-atlas`),构建时打成一张图集、不带原图。

没有用一张烘焙页 + plist 图集:texture-packer 导入的每个 spriteFrame 子资源 id 也是按名字算的哈希,引用不到。

## 6. 皮肤

所有皮肤的部件都建节点(和 Unity / Godot 同一个思路,docs/UNITY-2D.md 第 13 节)。显隐两个开关:部件节点的 `active` 管换图(动画驱动),
外面包一层节点的 `active` 管皮肤。只有和皮肤有关的节点才包:具名皮肤里的,以及默认皮肤里会被某套具名皮肤同 slot 同键名盖住的。
初始皮肤由 `--skin` 定(默认皮肤空着就取第一套具名皮肤)。切皮肤 = 把名字带 `(<皮肤>)` 的包装节点 `active` 切一下 ——
`cc.Animation` 一次只播一个 state,没有像 Unity 那样的皮肤层;以后脚本组件做好了可以带一个 `setSkin`。

## 7. 混合模式

Sprite 自己的混合因子(`gfx.BlendFactor`),贴图直通 alpha、着色器输出 color × texture(不预乘):

| Spine | src / dst | 贴图 | slot 颜色 |
|---|---|---|---|
| normal | SRC_ALPHA / ONE_MINUS_SRC_ALPHA | 直通 | 原样 |
| additive | SRC_ALPHA / ONE | 直通,精确 | 原样 |
| multiply | DST_COLOR / ONE_MINUS_SRC_ALPHA | **预乘过的副本**(`<名字>@pma.png`)—— 要等于 Spine 的 dst·(s·a + 1 − a),进混合器的 rgb 得是 s·a | **也预乘**(rgb × a) |
| screen | ONE / ONE_MINUS_SRC_COLOR | 预乘过的副本 | 也预乘 |

s·a 里的 a 是贴图的 a × slot 颜色的 a,着色器只会把 slot 颜色的 a 乘到输出的 a 上、乘不到 rgb,所以 slot 颜色(含颜色曲线的每个键)
由导出器预乘(`export.ts` 的 `blendColor`)。不预乘的话染成 (1, .5, .8, .6) 的 multiply 部件差 41 个灰阶、screen 差 65 个 —— 2026-11-06
探针(第 9 节)在 Web 和原生模拟器上量的;预乘后 Web / 原生模拟器 / Pixel 6a 真机 16 行 × 4 格全部和 Spine 公式对上(最大差 1 个灰阶)。
剩下的近似只有颜色曲线两个关键帧之间:Cocos 对预乘后的值直线插值,rgb 和 a 同时变的那一段和 Spine 的乘积略有差别(只变 a 的淡入淡出
是精确的),报 info。⚠️ 在引擎里给这些部件的父节点加 `UIOpacity` 淡出,a 同样乘不到 rgb —— 要淡就动 slot 颜色。

## 7.5 Unity → Cocos(2026-11-15)

```bash
pnpm from-unity <Unity 角色目录> --to cocos [--out 目录] [--ppu 100] [--skin 初始皮肤] [--color-space linear|gamma] [--isolate auto|on|off]
```

Unity 角色(我们导过去又改过的,或别人做的)按 Unity 的规则读成中转模型([UNITY-2D.md](UNITY-2D.md) 第 16 节),再交给这里的写出器 ——
和 `pnpm cocos` 是同一个 `exportToCocos`,产物、运行时脚本、`--isolate` 都一样。⚠️ Unity 那边每个 sprite 都带自己的网格轮廓,读回来全是
mesh,所以 Unity → Cocos 的部件基本都走 `AnimatorGoMesh`(MX2_cat:Spine 直出 15 个网格,绕 Unity 一圈 18 个),不是零脚本。
Unity 表达不了、导出时已经丢了的东西(斜切、两色染色……)读回来也没有;约束在导到 Unity 时烘成了关键帧,读回来是那些键。

验证:端到端测试的样本里四个带 `viaUnity`(MX2_cat、blackrichwoman 6 套皮肤、customer_1 加权网格 deform、Easter_card 遮罩 + 绘制顺序)——
先导到 Unity、读回来、再导 Cocos,下面第 8 节的每一条照样成立(参照是读回来的那份骨架,它对不对由 `readUnity.test.ts` 按 Unity 的规则管)。
探针里(Web)MX2_cat 两条路的画面逐帧比:Unity → Cocos 和 Spine → Cocos 在 61 万像素里最多 2 个像素差超过 48/255。

## 8. 端到端测试(`src/spine-convert/cocos/export.test.ts`)

把写出的 prefab 和 `.anim` 读回来,**按 Cocos 的规则**(`cocosEval.ts`:节点矩阵、UITransform 矩形、active 链、Sorting2D 先后、
轨道求值)算每个 Sprite 画在哪、每个网格 / 遮罩的顶点在哪(**import 运行时那份蒙皮代码** `tools/cocos/runtime/AnimatorGoSkinning.ts`
按骨骼节点的世界矩阵算)、谁被哪个遮罩裁,哪些亮着、先后、颜色,和 Spine 的求值比。样本:MX2_cat 4.1 / 3.8(两版贝塞尔)+ wave(path 约束烘成关键帧 + 改挂)+ 四个绕 Unity 一圈的(第 7.5 节)+ MC2 的
BBQ_grill(100 个 region、换图)、blackrichwoman(6 套皮肤)、customer_1(加权网格 deform)、Female staff(linkedmesh)、
Easter_card(遮罩 + deform + 绘制顺序)。查:setup 和每个关键帧 / 中点的四角 / 顶点(0.05 像素),显隐,先后,谁被裁(按 Spine 的
绘制循环模拟:遇到挂着遮罩的 slot 开始、画完 endSlot 结束、已经在裁的忽略后来的),颜色,轨道指向的节点 / 组件存在(shape 数也要对),
曲线没有同一时刻的两个键,有损的都报了,皮肤开关,图和 meta 一致。另有运行时纯数学的单元测试(蒙皮 / deform 顺序、裁剪面积与 uv、
三角化、遮罩范围)和「运行时脚本 `.meta` 的 uuid 与 `ids.ts` 一致」。

## 9. 在引擎里验

探针工程 `C:/Users/zhe.huang/AppData/Local/Temp/agc/probe`(生成脚本在 `tools/cocos/probe/`:`cocos_probe.py` 建工程和基础探针场景,
`cocos_view.py <名字>…` 把 `assets/export/<名字>/` 的 prefab 节点树嵌进一个带 Canvas 的场景 `view_<名字>`(不走 PrefabInstance,
角色缩到 0.3 倍)、挂上采帧组件、按参数顺序串成一条链(也认 `p1`、`blend`)并登记到 build*.json,`sheet.py` 把收到的帧拼成对照图):`pnpm cocos … --out <probe>/assets/export`,
`CocosCreator.exe --project … --build "configPath=…/build.json"` 构建 web-desktop(约 25 秒),`.claude/launch.json` 的 `cocos-probe`
起静态服务、`cocos-collect`(`tools/cocos/collect.mjs`)在 8082 收帧。

⚠️ **浏览器面板藏着时 rAF 不走,引擎初始化卡在等第一帧**,主包都不加载。构建完在 `build/web-desktop/` 旁边生成一个 `probe.html`:
`index.html` 的第一个 `<script>` 之前插一段把 `requestAnimationFrame` 换成 `setTimeout(…, 33)` 的脚本,打开它就一切正常
(`tabs_select` 置前不够,Claude 的窗口本身不在前面也一样)。⚠️ 探针场景的相机要 `_clearFlags=7`(SOLID_COLOR):默认只清深度,
面板藏着时没有合成、绘制缓冲不清,上一帧的东西全留着,截图里全是鬼影(2026-11-06 被它骗了一小时)。页面里:

```js
cc.director.loadScene('view_<名字>')
const st = node.getComponent(cc.Animation).getState('<动画>'); st.play(); st.pause(); st.time = t; st.sample()   // 定格
cc.director.once(cc.Director.EVENT_AFTER_DRAW, () => canvas.toDataURL())   // 画完那一刻读像素(之后缓冲就没了)
fetch('http://127.0.0.1:8082/save?name=x.png', { method: 'POST', body })
```

2026-11-04 看过:MX2_cat、Easter_card、BBQ_grill、blackrichwoman 四个样本各两条动画四个时刻,位置 / 换图 / 先后都对;
2026-11-06 脚本组件:Easter_card(41 个网格 + 14 个被遮的图片部件 + 1 个遮罩)、customer_1(加权网格 deform,闭眼看得见)、
MX2_cat 各两条动画四个时刻,网格、deform、遮罩都对;组件关掉再开、节点 active 切一下再截,几何不坏;每个角色 1 个 draw call
(multiply 混合的 slot 要单独一批,Easter_card 是 3 个)。像素级和 Unity 的渲染工具逐帧比**不做**(2026-11-14 定,理由见 DECISIONS.md「黄金测试」的复议)。

**原生(JSB)也能在本机验,不用装 Visual Studio**:编辑器自带编好的原生模拟器
`resources/resources/3d/engine/native/simulator/Release/SimulatorApp-Win32.exe`(就是 JSB 运行时,C++ 批处理和真机同一份)。
`build-windows.json`(`platform: windows`,`includeModules` 去掉 `gfx-*`)命令行构建:没有 VS 时 cmake 那步报错、退出码 34,
但 `build/windows/data/`(`main.js`、`src/`、`assets/`、`jsb-adapter/`)已经齐了,模拟器直接跑它:
`SimulatorApp-Win32.exe -workdir <…>/build/windows/data -entry main.js -resolution 960x640 -write-debug-log <日志路径>`。
⚠️ **workdir 里要放一份 `config.json`,内容就一行 `{"waitForConnect": false}`(键在顶层)**:模拟器的 `ConfigParser` 构造时不初始化
`_isWaitForConnect`,只有读到**顶层**的 `waitForConnect` 才赋值,没赋值就是一块随机内存,为真时卡在等调试器连接 —— 窗口「未响应」、
CPU 时间不到 1 秒、什么都不画。⚠️ 别拷 `native/tools/simulator/config.json`:它把这些键包在 `init_cfg` 里,解析器不认,等于没设 ——
2026-11-06 拷的就是它,当天碰巧能跑,2026-11-11 连着卡死才查到(换成顶层键后连跑 3 次,每次 8 秒走完 56 帧)。采帧两边同一套:`tools/cocos/probe/AgcCapture.ts`(`cocos_view.py`
拷进工程、挂在每个场景的 Canvas 上)把相机渲到 RenderTexture,每条剪辑按四个时刻定格后 `readPixels` 把裸像素 POST 给 `collect.mjs`
(它编成 PNG;GL 读出来是从下往上的,`--flip-web` / `--flip-jsb` 默认都翻),场景按 `next` 串起来,最后发 `all_done.txt`。
`sheet.py` 认 `AGC_RENDERS` / `AGC_SHEET_OUT` 两个环境变量,分别对 `renders/web` 和 `renders/jsb` 拼表。
2026-11-06:p1(Sprite 探针)+ 五个样本共 64 帧,Web 与原生逐像素比,最大差 2~3 个灰阶(纹理采样舍入),没有一个像素差过 24。

**混合模式探针 `tools/cocos/probe/cocos_blend.py`**(第 7 节的公式是不是真的):`prepare` 合成一个 Spine 4.1 骨架 —— 四种混合 ×
{图片部件, 网格} × {不染色, slot 染成 (1, .5, .8, .6)} 共 16 行,每行一张 4 格的图(不透明 / 半透明 / 全透明 / 1/4 透明,和 Unity 的
`AnimatorGoProbeBlend.cs` 同一套格子),走正式的 `pnpm cocos` 导进探针工程;`cocos_view.py blend` 生成场景(清屏色已知,骨架原尺寸放正中,
没有动画时采帧组件采一帧 setup);`analyze` 按格子中心读像素和 Spine 公式比,退出码 = 对不上的行数。Android 真机:`build-android.json`
(`platform: android`,`packages.android` 里 packageName / apiLevel / appABIs / renderBackEnd)命令行构建只生成 `build/android/proj/`
的 gradle 工程、**不编译**,要自己 `gradlew.bat probe:assembleDebug`(JDK 17;SDK / NDK 路径填在编辑器的
`~/.CocosCreator/profiles/v2/packages/android.json` —— 3.8.8 已从 `program.json` 迁到 android 插件自己的 profile,键是 `androidSDK.path` /
`androidNDK.path`,填错就报「找不到 Android NDK/SDK 路径」);`adb reverse tcp:8082 tcp:8082` 让真机上的 `127.0.0.1:8082` 直通电脑上的
collect.mjs,`adb install` 后 `adb shell am start -n com.animatorgo.probe/com.cocos.game.AppActivity`。
⚠️ **NDK r30 的 clang 编不过 3.8.8 自带的引擎源码**(本机只有这一个 NDK):① `external/sources/json/` 和 `rapidjson/` 两份 rapidjson 的
`GenericStringRef::operator=` 给 const 成员赋值,是硬错误 —— 探针工程 `native/engine/overrides/` 放两份打过补丁的拷贝(改成 `= delete`),
`native/engine/android/CMakeLists.txt` 里 `include_directories(BEFORE …/overrides)` 盖住引擎的,编辑器安装目录不动;② `enoki/half.h`
特化 `std::is_floating_point`,`-Winvalid-specialization` 默认是错误 —— 同一个 CMakeLists 加
`add_compile_options(-Wno-invalid-specialization -Wno-enum-constexpr-conversion)`。之后 388 个编译单元全过,debug 包 65 MB。
gradle 模板要 compileSdk 36 + build-tools 36.0.0,本机只装到 35,`proj/gradle.properties` 里改成 35 即可(native-pack-tool 重新生成时
取 max(apiLevel, 文件里的值),不会改回去)。2026-11-06 Pixel 6a(Android 15,GLES3):混合探针 16 行 × 4 格全部和 Spine 公式对上,最大差 1。

**多角色排序探针 `tools/cocos/probe/cocos_overlap.py`**(第 12 节):同一个骨架放两份错开 100 像素,再加一条不挂 Sorting2D 的实心条,
七个变体(不隔 / 排序边界 / 空遮罩 / 真遮罩 / 放进遮罩里 / 单只 ×2)各一个场景,`cocos_view.py overlap_<变体>…` 串起来。`analyze` 报三个数:
后一只该压住前一只的像素有多少不对、实心条里有多少不是它的颜色、遮罩外漏了多少。`AgcCapture` 顺带把每帧的 draw call 数
(`director.root.device.numDrawCalls`,画完那一刻读)报给 `collect.mjs`,记在帧目录的 `drawcalls.txt`;场景里有几个 `cc.Animation`
的,同名剪辑一起定格。⚠️ 浏览器面板藏着时 `probe.html` 的定时器被限到 1 秒一次,56 帧要等 4 分钟左右。

## 10. 转不过去的(都会报出来)

- ~~IK / transform / path 约束~~ —— 已做(2026-11-15):导出前烘成受约束骨骼的关键帧,三个引擎共用,见 [CONSTRAINTS.md](CONSTRAINTS.md)。
  path 的非匀速 / 间距 fixed / 方向 chain 三种模式没做,报 loss
- 两色染色 —— 只保留亮色
- 斜切 —— 节点没有,报近似
- ~~非默认继承模式~~ —— 已做(2026-11-19):导出前按 Spine 里的姿势烘成关键帧,见 [CONSTRAINTS.md](CONSTRAINTS.md) 第 3 节末尾。
  只烘初始皮肤下启用的;烘完带斜切的(不继承旋转 + 父矩阵带斜切)照上一条丢斜切
- 事件 —— 报 loss

⚠️ 多个角色重叠、角色和同一个 Canvas 里别的 UI 谁先谁后:`Sorting2D` 是全局排序,不隔开会交错 / 盖住后面的 UI —— 见第 12 节(排序边界)。

## 11. 网格、deform、遮罩:`AnimatorGoMesh` / `AnimatorGoClip`(2026-11-06)

源码在 `tools/cocos/runtime/`(三个 `.ts` + `.meta`,uuid 固定在 `src/cocos/ids.ts` 的 `RUNTIME_SCRIPTS`,有测试盯着两边一致),
CLI 拷到输出目录 `AnimatorGoRuntime/` 一份。

**顶点的表达照 Spine 原样**(`AnimatorGoSkinning.ts`):每个顶点若干个「影响」`[骨骼局部下标, x, y, 权重]`,
`bones` 是骨骼**节点**的引用,世界坐标 = Σ 权重 · 骨骼节点的 worldMatrix · (局部 + deform 偏移)。没加权的网格 / 被遮的图片部件
就是单影响、全挂在 slot 的骨骼上。不用反解绑定姿势、不用截骨骼数 —— Unity / Godot 那两套麻烦(docs/UNITY-2D.md 第 6、11 节)在这里
都不存在,因为蒙皮是我们自己算的。deform:每个关键帧的偏移(逐影响平铺,和 Spine 的 deform 时间轴同一个布局)去重成一个 shape,
`shapeWeights` 按权重叠加后**先加偏移再蒙皮**;动画给每个 shape 一条曲线,打到它的帧上 1、别的帧 0,相邻两条一升一降走同一条
Spine 曲线,混出来 `(1−p)·δₖ + p·δₖ₊₁` 正是 Spine 的插值。uv 存成区域相对的 `(s 向右, t 向下)`,每帧按 `spriteFrame.uv` 的四个角
(左下、右下、左上、右上)仿射换算 —— 自动图集、动态合图、图集里转了 90° 的区域都不用管。

**渲染器**(`AnimatorGoMesh.ts`,`UIRenderer` 子类 + 自己的 assembler):

- 每帧 `lateUpdate` 标脏(骨骼动画在 lateUpdate 之前更新完;引擎只重算标了脏的渲染器),引擎在 `updateAllDirtyRenderers` 里调
  assembler 的 `updateRenderData` → 蒙皮、(被遮就)裁剪、按需扩 chunk;Web 上批处理 `walk` 时 `fillBuffers` 把顶点写进 chunk 的
  顶点缓冲(x y z u v r g b a,世界坐标,和 Sprite 一样)、索引用 `chunk.vertexAccessor.appendIndices` 追加
- 材质就是内置的 `ui-sprite-material`,`color` 和混合因子从 UIRenderer 继承,prefab 里的字段和 Sprite 同名(`_color`、`_srcBlendFactor`…)
  —— 所以和 Sprite **同一批**:同一张图集的图片部件和网格一个 draw call
- ⚠️ **容量按 chunk 自己算,不能记在组件上**:组件关掉再开,`destroyRenderData → createData` 会换成 4 个顶点的新 chunk,
  记在组件上的容量就对不上了 —— 写出去的顶点越界丢掉、索引指到别的网格的顶点,一屏尖刺(2026-11-06 实测中招)
- **原生平台(JSB)走另一条路**:C++ 的 `Batcher2d` 自己遍历节点树,不调 JS 的 `fillBuffers`,只用 `RenderData` 同步过去的共享内存 ——
  chunk 的顶点缓冲(JS 写、C++ 直接用)和 chunk 自带的索引数组(`chunk.ib`,C++ 每帧按 `ibCount` 原样拷进网格缓冲)。所以 JSB 下顶点在
  `updateRenderData` 里就写进 `chunk.vb`、索引写进 `chunk.ib`(容量多出来的部分填成退化三角形);渲染数据标 `setVertexPositionInWorld(true)`
  让 C++ 不再拿节点矩阵乘一遍(引擎自己的 MotionStreak 就这么做,`native/cocos/2d/renderer/Batcher2d.cpp` 的 `handleComponentDraw`);
  `_useVertexOpacity = true` 让 C++ 不按 `color` 整体覆盖顶点色(两个管线都这样,透明度自己取 `node._uiProps.opacity`,级联的 UIOpacity
  就带上了)。2026-11-06 在原生模拟器里验过(第 9 节),和 Web 逐帧像素一致

**遮罩**(`AnimatorGoClip.ts`,普通 Component):多边形同样的顶点表达(加权、deform 都行),每帧算成世界坐标再耳切三角化;
`order` / `endOrder` 是遮罩 slot 和 endSlot 在绘制顺序里的位置(绘制顺序动画给它们写阶梯轨道),生效 = 节点激活(换图时间轴驱动)。
被遮的 `AnimatorGoMesh` 带着全部遮罩的引用(`clips`),每帧按 Spine 的规则(`clipCovers`:自己的 sortingOrder 在遮罩之后、endSlot
之前或 endSlot 不在遮罩后面)挑正盖着自己的那个(几个都盖着取先画的),用 Sutherland–Hodgman 把每个三角形对遮罩的每个三角形裁
—— 和 Spine 的 SkeletonClipping 同一个算法。谁可能被遮是导出时按 setup 和所有绘制顺序关键帧算的,这些 slot 的图片部件也改走
AnimatorGoMesh(Sprite 裁不了)。没用 `cc.Mask`:它的边界会冲掉 Sorting2D 的排序队列,范围也没法按绘制顺序动画走。

## 12. 多个角色、和别的 UI 的先后:排序边界 `AnimatorGoSortingBoundary`(2026-11-11)

**问题(实测)**:`Sorting2D` 不是「角色内部」的排序。2D 批处理(Web 是 `batcher-2d.ts` 的 walk,原生是 `Batcher2d.cpp`)把一个 Canvas
里走到的渲染器全记进一个队列,最后按 priority(sorting layer + sortingOrder)稳定排序;没挂 Sorting2D 的渲染器 priority 相当于
sortingOrder 0。所以导出的角色放进真实场景有两个毛病:

1. **两个角色重叠,部件按 slot 下标交错** —— 层级里靠后的那只本该整只压住前一只
2. **排在角色后面的普通 UI 被角色盖住** —— slot 下标 ≥ 1 的部件全排在 sortingOrder 0 之后,HUD、弹窗只要和角色在同一个 Canvas、
   自己没挂 Sorting2D、也不在 `cc.Mask` 里,就会被压在角色下面

引擎只在两处冲这个队列:每个 `RenderRoot2D`(Canvas)走完;碰到**遮罩的入口渲染器**(走到它冲一次、走完它的子树再冲一次)——
Web 看 `stencilStage === ENTER_LEVEL`,原生看 RenderEntity 的 `maskMode`。没有 Unity 的 Sorting Group 那样的东西。

**做法**:`tools/cocos/runtime/AnimatorGoSortingBoundary.ts`,一个不画东西的 `UIRenderer`:把自己标成遮罩入口(两个标志都设),
但没有顶点、不提交任何东西,模板缓冲和遮罩栈都不动,只剩「走到它冲一次队列」。导出器在根节点下放两个 —— `sorting-begin`(第一个子节点)
和 `sorting-end`(最后一个),夹住全部骨骼和部件:前面的东西在 begin 冲掉,角色自己的部件在 end 冲掉(这一批只有它自己,按 sortingOrder 排)。
角色就成了一个按层级顺序画的整体,和 `sp.Skeleton` 一样。没有 GPU 开销,探针里 draw call 数不变;代价是角色前后各断一次合批。

`pnpm cocos … --isolate auto|on|off`,默认 `auto`:**骨架本来就要带脚本组件(有网格 / 遮罩)才加**,纯图片部件的骨架保持零脚本
(转换时报一条 info:没隔开、怎么隔);`on` 一律加(`AnimatorGoRuntime/` 跟着拷),`off` 不加。

实测(2026-11-11,探针 `tools/cocos/probe/cocos_overlap.py`:MX2_cat 放两份错开 100 像素 + 一条不挂 Sorting2D 的实心条,两条动画各
4 个时刻;数字是「不对的像素」占比,Web / 原生模拟器 / Pixel 6a 三处一样的只写一个):

| 变体 | 后一只压住前一只 | 实心条在最上面 | draw call |
|---|---|---|---|
| 不隔(`--isolate off`) | 8.82% 不对 | 74.46% 被猫盖住 | 3 |
| **排序边界** | 0.48%(轮廓那圈抗锯齿像素) | 0 | 3 |
| 真的 `cc.Mask`(GRAPHICS_RECT、反向、2×2) | 0.49% | 0 | 7 |
| 空的 `cc.Mask`(GRAPHICS_STENCIL、反向、不画) | Web 0.48% / **原生 8.82%** | Web 0 / **原生 74.46%** | 3 |
| 带边界的两只 + 实心条放进一个真的矩形 `cc.Mask` | (边界自己失效,回到交错) | | 遮罩外漏出 0 像素 |

- ⚠️ **放进 `cc.Mask`(ScrollView 等)里面不生效**:引擎在遮罩入口渲染器走完后、遮罩栈非空就弹一层,假入口会把外面那层真遮罩提前弹掉
  (排在后面的兄弟节点就不被遮了)。所以组件每帧看一眼祖先,有遮罩入口就退回普通的空渲染器 —— 角色照常画、遮罩不坏,只是回到全局排序
- ⚠️ 带边界的角色别挂到另一个角色的骨骼下面:里面的边界会把外面那个角色的排序队列切成两段
- 依赖引擎内部行为(3.8.8 的 walk 在哪儿冲队列、拿什么认遮罩入口),升级引擎后先跑探针
- **零脚本的隔法**(纯图片部件的骨架,或者要在 `cc.Mask` 里面隔开):给角色包一层 `cc.Mask` —— Type 选 GRAPHICS_RECT、勾 Inverted、
  节点的 UITransform 设 2×2(反向遮罩只挖掉这 2×2 像素)。真遮罩,嵌在别的遮罩里也对,每个角色多 2 个 draw call + 一次全屏的模板清除
  (实测两只猫 3 → 7)。⚠️ 别用空的 GRAPHICS_STENCIL 遮罩:Web 上能隔(没东西画就不进模板,等于一个免费的边界),原生隔不开 ——
  Graphics 没画东西时 RenderEntity 是 disabled,C++ 的 walk 直接跳过它
