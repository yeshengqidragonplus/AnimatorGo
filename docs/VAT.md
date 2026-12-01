# VAT:顶点动画贴图(Unity,2026-12-01)

Spine → Unity 的第二种出口(第一种是正常动画,见 [UNITY-2D.md](UNITY-2D.md))。把每一帧每个顶点最后落在哪**提前算完存进一张贴图**,
运行时着色器按时间去查,CPU 不算骨骼、不蒙皮。**只能播、不能改** —— 同屏几百上千个角色时用;平时用正常动画。

```bash
pnpm vat <骨架文件或目录> [--out 目录] [--ppu 100] [--atlas 图集] [--rp urp|builtin] [--skin 皮肤] [--fps 30] [--dry-run]
pnpm from-unity <Unity 角色目录> --to vat [--out 目录] [--ppu 100] [--skin 皮肤] [--rp urp|builtin] [--fps 30]
```

第二条是「咱们导到 Unity 的正常动画(可以是在 Unity 里改过的)→ VAT」:读取器把 Unity 角色读成中转模型([UNITY-2D.md](UNITY-2D.md) 第 16 节),
后面是同一个烘焙器。VAT 是正常动画的下游,不是平行的管线。

因为烘的是**最终的顶点位置**,Spine 里是什么样烘出来就是什么样:约束、非默认继承、斜切、每顶点任意多根骨骼、deform 都是求值器
(spine-eval,对照过 Spine 运行时)直接算出来的,没有「引擎表达不了」这回事 —— wave 在正常动画里有两处已知的损失(影子的透明度动画、
每顶点截成 4 根骨骼),VAT 里没有。

| 在哪 | 是什么 |
|---|---|
| `src/spine-convert/unity/vat.ts` | 烘焙 + 导出 |
| `src/unity/vatAssets.ts` | 网格 / 贴图 `.meta` / 材质 / prefab 的写法 |
| `src/spine-convert/unity/vatEval.ts` | 按着色器的规则把产物读回来求值(测试用) |
| `tools/unity/runtime/AnimatorGoVat.shader` / `AnimatorGoVatBuiltin.shader` | URP / 内置管线的着色器 |
| `tools/unity/runtime/AnimatorGoVat.cs` | 播放控制(没有 Update) |
| `tools/unity/AnimatorGoRenderVat.cs` | 在 Unity 里把 VAT 和正常动画用同一个相机逐帧渲出来比 |

## 1. 产物

每个骨架一个目录 `<名字>_vat/`(和 `pnpm unity` 的 `<名字>/` 可以放在同一个地方):

| 文件 | 内容 |
|---|---|
| `<名字>_vat.asset` | 一张网格:每个可能显示的挂图一份几何,按绘制顺序排 |
| `<名字>_vat_data.png` | 数据贴图(每帧每个顶点的位置、每个部件的颜色) |
| `<名字>_vat_atlas.png` | 图集(摆正、直通 alpha,和正常动画同一个烘法;最多 4 页) |
| `<名字>_vat.mat` | 材质(开着 GPU Instancing) |
| `<名字>_vat.prefab` | 一个物体:MeshFilter + MeshRenderer + AnimatorGoVat |

着色器和 `AnimatorGoVat.cs` 拷到输出目录下 `AnimatorGoRuntime/` 一次(固定 GUID)。整个角色**一次绘制**。

体积:数据贴图 = (顶点数 + 部件数) × 总帧数 个像素,RGBA32 不压缩。MX2_cat(522 个顶点、2 条动画 123 帧)542×123 = 0.3 MB;
wave(164 个顶点、14 条动画 2535 帧)168×2535 = 1.6 MB;blackrichwoman(685 个顶点、7 条动画 493 帧)1.4 MB。

## 2. 用法

```csharp
var vat = GetComponent<AnimatorGoVat>();
vat.Play("walk");                 // 循环播
vat.Play("die", loop: false);     // 播一遍停在最后一帧;vat.IsDone 之后再接别的
vat.speed = 1.5f;
vat.randomStart = true;           // prefab 上勾:启用时从随机位置开始,一群角色不整齐划一
```

动画是着色器按 `_Time.y` 自己播的。`AnimatorGoVat` **没有 Update**,只在换动画的那一刻把「播哪一段、从什么时候开始」写进这个渲染器的
MaterialPropertyBlock —— 几百个角色各播各的,没有逐帧的 CPU 开销。排序用 MeshRenderer 的 Sorting Layer / Order(和 sprite 一样)。

做不到的:

- **两条动画之间过渡**:换动画是硬切
- **运行时动骨骼**(挂武器、看向目标):没有骨骼了
- **换皮肤**:一个 VAT 只烘一套(`--skin`),别的皮肤各烘一份
- **事件**:没转(VAT 没有时间轴;要的话按时间自己触发)

## 3. 数据怎么排

**数据贴图**:一帧占 `rowsPerFrame` 行(顶点 + 部件排不满一行宽 2048 时是 1 行,超了折行),帧从下往上排。第 0 帧是 setup,
然后每条动画连续若干帧。每个顶点一个像素、每个部件(一份挂图)一个像素:

| 像素 | R | G | B | A |
|---|---|---|---|---|
| 顶点 | 最高位 = 这一帧到下一帧**不插值**;低 7 位 = x 的高位 | x 的低 8 位 | y 的高 8 位 | y 的低 8 位 |
| 部件 | slot 颜色 × attachment 颜色(sRGB) | 同左 | 同左 | 直通 alpha |

- 位置在「全部动画里显示着的部件到过的范围」里归一:x 15 位、y 16 位(1400 像素宽的角色一格 0.04 像素)。范围写在材质的 `_VatBounds`
- 部件像素**全 0 = 这一帧没挂这张图**。挂着但透明(slot 的 alpha 动画淡到 0)不是全 0 —— 两种不能混:混了的话淡出的最后一帧
  不是渐变到 0 而是停住再突然消失(Female staff 上测出来的)。挂着且颜色正好全 0 的,R 写 1

为什么是 RGBA32 拆字节而不是半浮点 / 16 位贴图:半浮点只有 11 位有效数字,上千像素的坐标精度到不了亚像素;16 位归一化贴图
在 GLES3 上不是标配。RGBA32 哪儿都有。代价是只能 Point 取样,两帧之间的插值在着色器里自己做(取两次)。

**网格**(一个顶点流,每顶点 44 字节):Position = setup 姿势(没有着色器时也看得见、点得中);TexCoord0 = 图集 uv;
TexCoord1 = 数据贴图里的格子(xy:这个顶点的位置像素,zw:它所属部件的像素);TexCoord2 = (图集第几页,是不是 additive)。
包围盒 = 全部动画里到过的范围 —— 不然相机剔除会把还在画面里的角色剔掉。

**材质**:`_VatBounds`(范围)、`_VatLayout`(每帧几行、1 / 贴图高)是材质的;`_VatClip`(第一帧、间隔数、时长、标志)和
`_VatTime`(开始时刻、速度、手动定格)是**每个实例一份**的(MaterialPropertyBlock + GPU Instancing),所以这个着色器不走 SRP Batcher。

## 4. 着色器的规则

`vatEval.ts` 是同一套算法的 TypeScript 版,着色器改了它要跟着改。

1. 时间 → 帧:`phase = 秒 / 时长`,循环取小数、不循环夹到 [0, 1];`at = phase × 间隔数`,取 `f0 = floor(at)` 和下一帧,`blend = at − f0`
2. 位置:两帧各取一个像素,`lerp(p0, p1, blend)`;这一帧标了「不插值」的停在 p0
3. 部件:这一帧全 0 → 整段不画(顶点收到屏幕外的同一个点,退化三角形,不占填充率);下一帧才摘掉的,颜色停在这一帧上;
   否则颜色照常插值,最后 alpha 不到半个灰阶的也不画
4. 颜色是 sRGB 的:线性工程里先换成线性再乘(和 SpriteRenderer 的颜色同一个做法)
5. 片元:图集(直通 alpha)× 颜色,再预乘,`Blend One OneMinusSrcAlpha`。**additive 的部件把 alpha 写成 0**,和 normal 的在同一次绘制里

## 5. 烘焙里几个不这么做就出错的地方

- **绘制顺序**。一次绘制里三角形按索引的先后画,着色器改不了这个先后。绘制顺序会变的骨架,把所有出现过的顺序合成一个**公共超序列**
  (`layersOf`:每个顺序都是它的子序列,最长公共子序列对得上的留着,对不上的 slot 在新位置再排一份):挪过位的 slot 在网格里有几份,
  每一刻只亮和当时顺序对得上的那一份。blackrichwoman 多排了 5 层,MX2_cat 1 层
- **阶梯跳变**。阶梯键让骨骼从一个地方直接到另一个地方;照常插值的话跳变被抹成一帧的滑动,同时换了图的部件会拖着旧图滑过去。
  每个可能跳变的时刻(阶梯键的下一个键、时间轴的第一个键)前后各求一次值,挪了超过 0.5 像素的顶点在那一帧标上「不插值」
- **只烘可能显示的挂图**:setup 挂着的 + 任何动画的换图时间轴点到的。皮肤里别的挂图永远不会亮,不占顶点
- **包围盒只看显示着的部件**。美术常把不用的东西挪到十万八千里外藏起来;把它算进去的话盒子大一倍、精度粗一倍
- **每条动画均匀重采样**:间隔数 = round(时长 × fps),首尾都采(最后一帧是结尾的姿势,循环时接回第一帧)。
  重复的时间轴只留最后一条(Spine 实际播的那条);继承 deform 的 linkedmesh 按父网格的皮肤 + 键名找 deform

## 6. 表达不了的(都报 loss)

| 情况 | 现在怎么样 |
|---|---|
| clipping 遮罩 | 没转:遮罩要另外的模板缓冲通道,放不进一次绘制。被遮的部件会整个画出来 |
| multiply / screen | 和别的部件不是同一组混合因子,按 normal 画(additive 没问题) |
| 两色染色的暗色 | 只保留亮色(三个引擎都一样) |
| 图集超过 4 页 | 第 5 页起的部件不显示 |
| 数据贴图超过 4096 | 照写,报 approximated(有的手机最大贴图就是 4096);超过 16384 直接失败。降 `--fps` 按比例减行数 |

## 7. 验证

**端到端测试**(`vat.test.ts`,40 条):把写出的网格 / 数据贴图 / 材质 / prefab 读回来按着色器的规则求值,和 Spine 的求值逐帧比 ——
画出来的部件、先后、每个顶点(0.25 像素)、颜色(1/255)。样本:MX2_cat 3.8 / 4.1、wave、BBQ_grill、blackrichwoman、Female staff、
Easter_card,以及「先导到 Unity、读回来、再烘」的 MX2_cat。两帧之间查「要么是前后两帧的线性插值,要么停在前一帧」。
合成骨架查阶梯跳变、换图的时机、绘制顺序、淡出、additive、纯数字的动画名。

**真 Unity 里**(6000.3 + URP,batchmode,`AnimatorGoRenderVat`:VAT 和正常动画的 prefab 用同一个相机、同样的时刻各渲一张,720×720):

| 骨架 | 帧数 | 差超过 48/255 的像素(平均 / 最多,共 518400) |
|---|---|---|
| MX2_cat | 8 | 26 / 34 |
| blackrichwoman | 28 | 27 / 84 |
| BBQ_grill | 8 | 62 / 157 |
| MX2_cat(Unity 的正常动画 → VAT) | 8 | 43 / 157 |
| wave | 56 | 9750 / 51097 —— 形状一致;差在正常动画那边已知的两处损失上(影子的透明度动画、每顶点截成 4 根骨骼) |
| Easter_card | 8 | 82106 —— 预期内:VAT 没有遮罩、multiply 的影子按 normal 画(都报了 loss) |

- 64 个实例各播各的动画、各在各的进度上,画面是对的(每个实例一份参数这条路通了)
- 内置管线的着色器:拷进 URP 工程换上去渲(它的通道没有 LightMode,URP 下也会画),和 URP 的着色器逐像素一样(最大通道差 3/255)

**没验到的**:

- **GPU Instancing 实际合没合批**:batchmode 里 `UnityStats` 全是 0,读不出批次数。材质开着 Instancing、参数走的是实例化属性,
  但没有数字作证 —— 在编辑器里开 Frame Debugger 看一眼
- 内置管线只在 URP 工程里借着跑过,没在真正的内置管线工程里试
- 手机(GLES3 / Vulkan / Metal)没跑过;用到的都是 ES 3.0 就有的东西(顶点着色器里取贴图、RGBA32、Point)

## 8. Unity 这边踩到的

- ⚠️ 自己声明的采样器**不能叫 `sampler_PointClamp`**:URP 自己声明过,重定义编不过。叫别的名字(`sampler_VatPointClamp`),
  Unity 按名字里的 Point / Clamp 认采样方式
- ⚠️ `SRGBToLinear` 在 `core/ShaderLibrary/Color.hlsl` 里,`Core.hlsl` 不带
- ⚠️ 数据贴图的 `.meta`:不做 sRGB 解码、不压缩、不缩到 2 的幂、不要 mipmap、Point、**`alphaIsTransparency: 0`**(开着的话 Unity 会改
  透明像素的 rgb —— 位置像素的「alpha」只是 y 的低 8 位)。没有单独把导入后的字节读回来比;依据是渲出来的画面和正常动画逐像素一致
- ⚠️ 着色器要 `DisableBatching`:合批会把顶点先变到世界空间再合并,而位置是着色器里算的
- ⚠️ 写验证脚本时不能靠开关物体来轮流渲两个角色:Animator 一关一开状态就丢了,全是 SkinnedMeshRenderer + Blend Shape 的 wave
  渲出来一团乱,看着像产物坏了。两个角色各放一层,相机一次只看一层
