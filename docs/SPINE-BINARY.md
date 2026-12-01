# Spine `.skel` 二进制格式

**本文是自行整理的格式规范,不是任何源码的副本。**

Esoteric 从未公开发布 `.skel` 的格式规范(`.json` 只公开到 3.8)。本文的字节布局
通过阅读用户合法持有的 spine-csharp 运行时**整理得出**,记录的是格式事实
(字段顺序、数据类型、条件分支)—— 事实不受版权保护。

**实现必须照本文写,不得对照源码逐行翻译。** 见 [DECISIONS.md](DECISIONS.md)
「不得移植 Spine 运行时源码」。

参照的运行时版本:
- 3.8 —— spine-csharp,头部注释 "Last updated January 1, 2020"
- 4.1 —— spine-csharp,头部注释 "Last updated July 28, 2023"

验证样本:`res/spine/{3.8,4.1}/MX2_cat.skel.bytes`(同一骨架的两个版本导出)。

---

## 1. 基本数据类型

| 类型 | 编码 |
|---|---|
| `byte` | 1 字节 |
| `bool` | 1 字节,非 0 即真 |
| `int` | 4 字节,**大端** |
| `varint` | 变长整数,每字节低 7 位是数据、最高位表示"还有下一字节" |
| `float` | 4 字节 IEEE 754,**大端** |
| `string` | `varint` 长度 + UTF-8 字节。**长度值 = 实际字节数 + 1**;长度为 0 表示 null,为 1 表示空串 |
| `stringRef` | `varint` 索引,指向文件头的字符串表;0 表示 null,否则取表中第 `索引-1` 项 |

`varint` 有带符号和不带符号两种读法。计数、索引一律用不带符号的。

> ⚠️ **大端**。多数二进制格式用小端,这里不是。读错了所有数值都是垃圾。

---

## 2. 文件头

| 字段 | 3.8 | 4.1 |
|---|---|---|
| hash | **`string`** | **`long`(8 字节)** |
| version | `string` | `string` |
| x, y, width, height | 4 × `float` | 同 |
| nonessential | `bool` | 同 |
| ↳ fps | `float`(仅 nonessential) | 同 |
| ↳ imagesPath | `string`(仅 nonessential) | 同 |
| ↳ audioPath | `string`(仅 nonessential) | 同 |

**唯一差异是 hash 的编码。** 十六进制实测印证:

```
3.8:  1c "bcWyBdy4zVbobZ81b3oOpBz3eRI"  07 "3.8.95"
4.1:  18 1d 16 53 33 a1 82 1b            07 "4.1.23"
```

4.x 运行时靠 `version.Length > 13` 判断是不是旧的 3.8 文件并提前返回 ——
说明两版格式**无法互相识别**,必须由外部知道版本。

⚠️ **3.8 的 hash 不能写成 null 字符串**(长度字节 0):3.8 的运行时(spine-csharp)读到直接抛 NullReferenceException,整个骨架加载不了。
空字符串(长度字节 1)和任意字符串都能读(实测)。4.x → 3.8 降级时原 hash 失效,写空字符串。

> 📌 **纠正一处 changelog 说法**:官方 4.0 changelog 说"新增了字符串表"。
> 实测 **3.8.95 已经有字符串表**,结构与 4.1 一致。不要据 changelog 认为这是差异。

### 字符串表

紧接文件头:`varint` 数量 + N × `string`。后续所有 `stringRef` 都索引这张表。

---

## 3. 骨骼

`varint` 数量,然后每根:

| 字段 | 类型 | 备注 |
|---|---|---|
| name | `string` | |
| parent | `varint` | 骨骼下标。**第 0 根(根骨骼)没有这个字段** |
| rotation | `float` | |
| x, y | `float` | 受 scale 缩放 |
| scaleX, scaleY | `float` | |
| shearX, shearY | `float` | |
| length | `float` | 受 scale 缩放 |
| transformMode | `varint` | 枚举下标 |
| skinRequired | `bool` | |
| color | `int` | **仅 nonessential**,运行时跳过不用;缺省 `9b9b9bff` |

**3.8 与 4.1 完全一致。**

⚠️ 骨骼颜色运行时不用,但**写回要原样还**。曾经读时丢弃、写时填 0,仓库里的两个样本恰好不带
nonessential 所以往返测试一直是绿的;对全盘 3296 个 4.x 骨架跑逐字节往返时 1445 个在这里挂掉。

---

## 4. Slot

`varint` 数量,然后每个:

| 字段 | 类型 | 备注 |
|---|---|---|
| name | `string` | |
| bone | `varint` | 骨骼下标 |
| color | `int` | `0xRRGGBBAA` |
| darkColor | `int` | `0x00RRGGBB`;**`-1` 表示没有暗色** |
| attachmentName | `stringRef` | |
| blendMode | `varint` | |

**3.8 与 4.1 完全一致。**

---

## 5. 约束

### IK 约束 —— 两版一致

`varint` 数量,每个:name `string`、order `varint`、skinRequired `bool`、
bones(`varint` 数量 + N × `varint` 骨骼下标)、target `varint`、
mix `float`、softness `float`(受 scale)、bendDirection `sbyte`、
compress `bool`、stretch `bool`、uniform `bool`。

### Transform 约束 —— ⚠️ **两版不同**

前半段一致:name、order、skinRequired、bones、target、local `bool`、relative `bool`、
offsetRotation、offsetX、offsetY、offsetScaleX、offsetScaleY、offsetShearY(6 × `float`)。

**mix 部分不同:**

| 3.8(4 个 float) | 4.1(6 个 float) |
|---|---|
| rotateMix | mixRotate |
| translateMix | **mixX** |
| ↳(同一个值管 X 和 Y) | **mixY** |
| scaleMix | **mixScaleX** |
| ↳(同一个值管 X 和 Y) | **mixScaleY** |
| shearMix | mixShearY |

**这不是改名,是拆分。转换规则:**

- **3.8 → 4.1**:`mixX = mixY = translateMix`,`mixScaleX = mixScaleY = scaleMix`。无损。
- **4.1 → 3.8**:`translateMix = mixX`,`scaleMix = mixScaleX`。
  **若 `mixX ≠ mixY` 或 `mixScaleX ≠ mixScaleY`,差值丢失,必须报 `loss`。**

### Path 约束

待整理。

---

## 6. 时间轴类型编号 —— ⚠️ **两版差异最大**

### 骨骼时间轴

| 编号 | 3.8 | 4.1 |
|---|---|---|
| 0 | ROTATE | ROTATE |
| 1 | TRANSLATE | TRANSLATE |
| 2 | SCALE | **TRANSLATEX** |
| 3 | SHEAR | **TRANSLATEY** |
| 4 | — | SCALE |
| 5 | — | **SCALEX** |
| 6 | — | **SCALEY** |
| 7 | — | SHEAR |
| 8 | — | **SHEARX** |
| 9 | — | **SHEARY** |

4.x 允许只对单轴打关键帧。**降级到 3.8 时,单轴时间轴没有对应物** ——
要么合成双轴(另一轴取绑定姿势值),要么丢弃并报告。

### Slot 时间轴

| 编号 | 3.8 | 4.1 |
|---|---|---|
| 0 | ATTACHMENT | ATTACHMENT |
| 1 | COLOR | **RGBA** |
| 2 | TWO_COLOR | **RGB** |
| 3 | — | **RGBA2** |
| 4 | — | **RGB2** |
| 5 | — | **ALPHA** |

3.8 的 COLOR 对应 4.x 的 RGBA;TWO_COLOR 对应 RGBA2。
4.x 新增的 RGB / RGB2 / ALPHA 是"只改部分通道"的优化,**降级时要合成回完整 RGBA**。

### Attachment 时间轴(4.x 新增子类型)

4.x 在 attachment 时间轴下分了 DEFORM(0)和 **SEQUENCE**(1)。
**sequence 是 4.1 新特性,3.8 没有对应物,降级必丢。** 帧布局见 7.9。

### 曲线类型 —— 两版一致

`LINEAR=0`、`STEPPED=1`、`BEZIER=2`。

---

## 7. 动画 —— 两版差异最多的一段

已用真实文件完整验证:两个版本都能读到文件最后一个字节,且时间轴结构逐项一致。

**全盘验收(2026-09-23)**:`E:/UnityProject` 下按内容去重后 **3295 个 4.1.23 + 4915 个 3.8** 骨架,
全部读到精确 EOF、写回逐字节相同。最后三处缺口是 7.2(时间轴总数)、7.6(同一 owner 分成两组)、
7.10(音频事件的 volume / balance)—— 仓库样本一处都没覆盖到,只有扫全盘才撞得到。

### 7.1 ⚠️ 帧与曲线的排列顺序不同(最容易踩的一处)

```
3.8:  t0 v0 曲线0 | t1 v1 曲线1 | t2 v2        每帧读自己的值,后面跟曲线
4.x:  t0 v0 | t1 v1 曲线0 | t2 v2 曲线1        曲线挪到了「下一帧的值之后」
```

4.x 要先把第一帧读出来,再错位循环。**用 4.x 的读法去读 3.8 会从头开始读乱码。**

### 7.2 每条动画的开头

4.x 多一个**时间轴总数** varint,3.8 没有。

⚠️ **这个数不一定等于后面实际写了几条。** 运行时只拿它当列表的初始容量,读多读少都不出错,
所以 Spine 自己写的值有时偏大:全盘 10567 条 4.1 动画里 81 条(分布在 48 个文件)比实际多,
多 1 的最常见,最多多 63;**从没见过偏小**。

偏大的来历是推断,但证据很一致:48 个文件里 47 个的字符串表有**谁也不引用的名字**(不相关的文件里这个比例约 29%)。
典型如 `Door.skel`:字符串表里有 `door_7`、slot `door_7` 也在,可是**没有任何皮肤装着叫 `door_7` 的 attachment**,
三条动画各多 1 —— 像是 Spine 先按工程里的时间轴计了数、登记了名字,写正文时又把「attachment 没进导出」
的 deform 时间轴跳过了(deform 必须在皮肤里找到 attachment,否则运行时直接抛错)。

**处理:** 读的时候存原值(`AnimationData.timelineCount`),写回原样还;3.8 / JSON 来的没有这个值,
写 4.x 时用实际条数 —— 这正是运行时真正会建出来的时间轴数。跨版本转换(`convert.ts`)重建了时间轴,
所以会丢掉原值、现算。

### 7.3 时间轴头

| | 3.8 | 4.x |
|---|---|---|
| 通用 | type, frameCount | type, frameCount, **bezierCount** |
| attachment / drawOrder / event | 同上 | **不写 bezierCount**(没有曲线) |

### 7.4 ⚠️⚠️ 两版的控制点**不是一个坐标系**

```
3.8:  [cx1, cy1, cx2, cy2] 全在 [0,1] —— 占这一段时间/取值的百分比
4.x:  [cx1, cy1, cx2, cy2] 是绝对的时间(秒)与取值
```

同一份动画的两个导出,实测控制点范围:

```
3.8   cx ∈ [0.243, 0.758]   cy ∈ [0.00, 1.00]
4.1   cx ∈ [0.058, 1.949]   cy ∈ [-139.58, 393.41]     ← 角度本身
```

依据是 Spine 4.x 自己的读取器 —— 四个 float 就是绝对的 cx1/cy1/cx2/cy2:

```csharp
// SkeletonBinary.SetBezier
timeline.SetBezier(bezier, frame, value, time1, value1,
                   ReadFloat(), ReadFloat() * scale, ReadFloat(), ReadFloat() * scale,
                   time2, value2);
```

**弄混了不会崩溃,只会让所有缓动悄悄变形** —— 动画照播,看着也像那么回事,
但节奏全不对。这是本项目里最难自己发现的一类错。换算(见 `src/spine-format/bezier.ts`):

```
绝对 = 起点 + 归一化 × (终点 - 起点)      对时间和取值各做一次
```

导出到别的引擎时,先化成绝对坐标再求切线:

```
outSlope = (cy1 - v0) / (cx1 - t0)
inSlope  = (v1 - cy2) / (t1 - cx2)
```

**两个例外**(两版一致,不需要换算):

- **deform** —— 4.x 调用时传 `value1 = 0, value2 = 1`,取值本来就是 0..1
- 注意 **slot 颜色**虽然要换算,但取值空间是 `字节 / 255`(0..1),不是 0..255

> 📌 两次踩坑都是靠「近似/有损的计数反常」发现的:
> 先是按归一化理解 4.x,54.5% 的曲线段被误判为「无法精确表达」;
> 改成绝对之后又忘了 3.8 是归一化的,轮到 3.8 有 46 条时间轴被误判。
> 两次都是**曲线本身错了看不出来,只有那个数字不对劲**。

### 7.5 多值通道的贝塞尔

3.8 无论几个分量都只存**一条**曲线;4.x **每个分量各一条**。

- translate:3.8 是 4 个 float,4.x 是 8 个
- RGBA:3.8 是 4 个,4.x 是 16 个

⚠️ **升级不是把那一条复制 N 份。** 3.8 那条是归一化的,对每个分量都成立;
换成绝对坐标时要用**各分量自己的取值范围**,所以算出来的 N 条一般互不相同。

**降级时若各分量曲线不同,只能保留一条 —— 必须报 loss。**
比较要在**归一化之后**做:各分量取值范围不同,绝对值几乎必然不等,
按绝对值比会把「形状其实一样」也报成有损(实测 MX2_cat 就是,修正后 4.1 → 3.8 的曲线零丢失)。
代表分量取**取值变化最大**的那个 —— 首尾取值相同的分量归一化后是全 0,
拿它当代表会把曲线丢成一条直线。

### 7.6 分段顺序

两版相同:slot → 骨骼 → IK → transform → path → deform → drawOrder → event。

4.x 把 deform 段改名为「attachment 时间轴」,并在每条时间轴前加了**子类型字节**
(0 = deform,1 = sequence)。

slot / 骨骼 / path 三段是「组数 → 每组:owner 下标 + 组内条数 + N 条时间轴」;deform 段多套两层
(skin → slot → attachment)。

⚠️ **同一个 owner 可以出现在两个不相邻的组里。** 全盘只有一例:`man.skel` 的 `work_3_fear`,
骨骼 2 先有一组 rotate / translate / scale,隔了骨骼 3 那一组,又来一组只有 rotate —— 同一根骨骼两条 rotate。
写回时要按**连续段**分组,不能按 owner 合并(合并后组数 39 → 38,文件短 2 字节)。
读取端按文件顺序平铺时间轴,连续段正好还原原分组;JSON 来的时间轴本来就按 owner 连续,两种分法结果一样。

📌 **组内重复**在 3.8 里很常见:99 个文件、共 4800 处(attachment 1557、color 2930、deform 313),
都是同一个 slot 的同类时间轴在同一组里出现两次。二进制往返原样保留;**JSON 表达不了**(同一个键只能有一个值),
`toJson` 留最后一条 —— 运行时按顺序套用,满权重时后一条整条盖掉前一条(它首帧之前的时段也会被拉回 setup),
所以正常播放看不出区别;动画间混合过渡时可能有细微差异。

全盘约 4500 处前后两条内容完全相同(丢了无损);内容不同的 297 处、52 个文件,`skel → json` 与 Unity 导出
各报一条 approximated。逻辑在 `src/spine-format/duplicateTimelines.ts`,两处共用。
⚠️ Unity 那边不去重是**看得见的** bug:两条 deform 各变成一组 Blend Shape,而 Blend Shape 是叠加的,形变翻倍。

### 7.7 deform 帧序

```
3.8:  时间 → 顶点 → 曲线            (每帧)
4.x:  先读一个时间,循环里是 顶点 → 下一帧时间 → 曲线
```

### 7.8 slot 颜色

3.8 打包成 `int`;4.x 分通道逐字节。类型也从 3 种扩到 6 种(见第 6 节)。

### 7.9 sequence 时间轴(4.1)

attachment 时间轴段里,子类型字节为 1 的一项:

| 字段 | 类型 | 说明 |
|---|---|---|
| frameCount | `varint` | **没有 bezierCount** —— 序列帧不插值 |
| 每帧 time | `float` | |
| 每帧 modeAndIndex | `int`(定长 4 字节,不是 varint) | 低 4 位是模式,其余位是起始帧号(`>> 4`) |
| 每帧 delay | `float` | 秒/帧 |

模式:`hold / once / loop / pingpong / onceReverse / loopReverse / pingpongReverse`(0~6)。
求值规则见 `src/spine-eval/sequence.ts`。attachment 上的 `sequence` 字段是 `count / start / digits / setupIndex`
四个 varint;帧 i 的图集区域名 = path + (start + i) 补零到 digits 位。

⚠️ **曾经把子类型字节读了就丢,一律按 deform 解析** —— 全盘 9 个带 sequence 的 4.1 骨架全部读不通
(报「读到文件尾之后」)。修好后 9 个都读到精确 EOF、写回逐字节相同,覆盖 hold / once / loop / loopReverse。

JSON 里是 `animations.*.attachments[皮肤][slot][attachment].sequence = [{time, mode, index, delay}]`,
**`delay` 缺省沿用上一帧的**(不是 0),`mode` 缺省 `hold`。见 `src/spine-format/json/realFormat.test.ts`。

### 7.10 事件 —— ⚠️ 帧的长度取决于**事件定义**

**两版一致。** 事件定义表紧跟皮肤、在动画之前:

| 字段 | 类型 | 说明 |
|---|---|---|
| name | `stringRef` | |
| int | `varint`(**zigzag**,可为负) | |
| float | `float` | |
| string | `string` | 可为 null |
| audioPath | `string` | null = 不带音频 |
| ↳ volume, balance | 2 × `float` | **仅 audioPath 非 null** |

动画末尾的事件时间轴:`varint` 帧数(0 = 没有这条时间轴),每帧:

| 字段 | 类型 | 说明 |
|---|---|---|
| time | `float` | |
| event | `varint` | 事件定义下标 |
| int | `varint`(zigzag) | |
| float | `float` | |
| hasString | `bool` | |
| ↳ string | `string` | 仅 hasString;没有时运行时沿用定义里的 string |
| ↳ volume, balance | 2 × `float` | ⚠️ **仅当该帧引用的事件定义带音频** |

**帧里没有任何标志位说明后面有没有 volume / balance** —— 只能拿 event 下标回查定义表。
所以读动画必须先读完事件定义(`readAnimations` 收 `events` 参数),写入端按同一个条件镜像。

曾经完全没读这 8 字节:全盘 6 个带音频事件的骨架(Cooking12 OrderGame 的 cheese / cucumber / onion / tomato / drink,
外加一个 3.8 的 `Pre_prop_scissors`),前 4 个读不通(报「读到文件尾之后」),drink 的音频帧恰好在最后一条动画里,
表现为停在 EOF 前 8 字节。修后 6 个都逐字节往返,共 38 个音频帧。

JSON 里帧的 `volume` / `balance` **缺省取事件定义的值**(Spine 读 JSON 就是这么补的),不是 1 / 0 ——
`toJson` 与定义相等就省略,`fromJson` 缺省补定义值,从 JSON 来的帧没有这两个字段时写入端也用定义值。
实测 38 个音频帧全等于定义值(1 / 0),所以「帧值 ≠ 定义值」这条分支只有合成用例覆盖
(`animationLayout.test.ts`)。

## 8. 转换验证结果

`src/spine-convert/skel/convert.ts` 已实现双向转换,并用**标准答案**验证 ——
同一骨架的 3.8 与 4.1 导出互为对照:

| 检验项 | 3.8 → 4.1 | 4.1 → 3.8 |
|---|---|---|
| 产物是合法文件、能完整重读 | ✅ | ✅ |
| 骨骼数值与真实导出一致 | ✅ 全等 | ✅ |
| 时间轴种类与数量 | ✅ 245 条全等 | ✅ 245 条全等 |
| 帧数值(1895 个) | ✅ | ✅ |
| **算出的 bezierCount** | ✅ **236 条全中** | —— |
| loss 报告 | 无(升级无损) | ~~12 条~~ 0 条(那 12 条是误报,见第 11 节) |

`bezierCount` 全中特别说明问题:该字段 3.8 文件里**根本不存在**,是按
「各帧曲线所占分量数之和」推出来的,236 条全部命中 Spine 自己写的值。

### ⚠️ rotate 时间轴:文件写法一样,运行时的求值规则不一样

上表是「文件里的值」对「真实导出」。但有一样东西只比值比不出来:**3.8 的运行时相邻两个旋转关键帧之间走最短路径**(差值折到
[−180°, 180°)),**4.x 写多少转多少**。MX2_cat 没有差到 180° 以上的键,所以这份标准答案一直是绿的,而带这种键的骨架转过去多转一圈 / 反着转。

转换时改写(2026-11-15):3.8 → 4.x 把值展开成连续的角度,4.x → 3.8 在 3.8 表达不了的段中间插键。**带这种键的 rotate 时间轴往返不再
逐值相同**(3.8 → 4.x → 3.8 回来差整圈;4.x → 3.8 → 4.x 回来多了键),播放等价。验收拿的是两个版本的运行时各读各的文件、逐骨骼比世界矩阵,
不是比文件里的值。全文见 [CONSTRAINTS.md](CONSTRAINTS.md) 5.1。

### ⚠️ 浮点比对必须用相对容差

实测 Spine 自己的两份导出,同一个值会差 `7.63e-6` —— 正好是 float32 在
113 这个量级上的 **1 个 ULP**(2⁻¹⁷)。两次导出的舍入本来就不同,
不是转换出错。

float32 只有约 7 位有效数字,所以比对要用**相对容差 1e-6**,不能用绝对容差。
**也因此,转换产物与真实导出不可能逐字节相同** —— 结构 + 相对容差数值比对
才是正确的验收标准。(往返测试则要求逐字节相同,那是另一回事:同一份数据
读进来再写回去,不涉及跨版本舍入。)

## 9. 待整理

- path 约束的字段顺序:全盘 99 个带 path 约束的骨架(42 个 4.1 + 57 个 3.8)都逐字节往返,**字节布局**已确认;
  但往返查不出同类型字段互换(三个 mode 都是 varint,offsetRotation / position / spacing 都是 float),语义顺序仍待对照
- ~~事件时间轴中带音频事件的 volume / balance~~ 已用真实文件验证,见 7.10

## 10. 图集(`.atlas`)的两种写法(2026-11-15)

图集不是二进制,但它跟着骨架走、也分版本:**4.0 换了文本的写法,3.8 的运行时只认旧的**(读新的直接「Error reading atlas file」),
4.x 的运行时两种都读。所以降级(`pnpm convert --to 3.8`)要把新写法改成旧写法,升级原样拷。实现在 `src/spine-convert/skel/atlasFormat.ts`。
本机 8574 个图集(按内容去重)里 985 个是新写法。

```
新(4.0+)                          旧(3.8)
─────────────────────────────    ─────────────────────────────
page.png                          (空行)
size:136,160                      page.png
filter:Linear,Linear              size: 136,160
pma:true                          format: RGBA8888
scale:0.5                         filter: Linear,Linear
hand                              repeat: none
bounds:1,1,134,156                hand
offsets:15,0,160,160                rotate: true
rotate:90                           xy: 1, 1
                                    size: 134, 156
                                    orig: 160, 160
                                    offset: 15, 0
                                    index: -1
```

| | 新写法 | 旧写法 |
|---|---|---|
| 缺省值 | 是缺省值的行不写 | **每一行都要有、顺序固定**(读取器按行数着读,多一行少一行就错位) |
| 页 | `size`、`format`(缺省 RGBA8888)、`filter`(缺省 Nearest,Nearest)、`repeat`(缺省 none)、`pma`、`scale` | `size` `format` `filter` `repeat`,没有 `pma` / `scale` |
| 区域的位置 | `bounds: x, y, 宽, 高` | `xy: x, y` + `size: 宽, 高` |
| 裁剪 | `offsets: 左, 下, 原宽, 原高`(没裁过不写) | `orig: 原宽, 原高` + `offset: 左, 下` |
| 旋转 | `rotate: 90`(也可以是 `true` / 别的角度) | `rotate: true` / `false`;3.8 的运行时也认 180 / 270 这样的角度 |
| 序号 | `index: n`(不是序列帧不写) | `index: -1` |
| 九宫格 | `split:` `pad:` | 同名的两行,位置在 `size` 和 `orig` 之间 |

数值的含义两边一样 —— 宽高都是**摆正后**的尺寸(旋转的不交换,见 `core/atlas.ts` 开头),转换只是换个写法,数字原样带过去。
旧写法里没有位置的:`pma: true` / `scale` 去掉(报 info:贴图没动,3.8 里是不是预乘由运行时的材质设置决定);
区域上的自定义键、页上不认识的键丢弃(报 loss,真实图集里没有)。

**转换只按文本改写法**,不解析成图集模型再写回 —— `core/atlas.ts` 的解析器是给编辑器和导出器用的,只留它们关心的字段;
版本转换也不该依赖 `core/`。

**验证**(`tools/spine-oracle` 的 `--atlas` 模式:让运行时把图集读进来,导出每个区域的公开字段):

| | 结果 |
|---|---|
| 985 个真实的新写法图集,3.8 的运行时读原文件 | 985 个全读不进 |
| 转成旧写法之后 3.8 的运行时读 | 985 个全读得进,32999 个区域 |
| 4.1 的运行时读「原文件」对读「转出来的」 | 逐字段相同,除了 `pma`(去掉了)和 `index`(见下) |
| 4.1 读原文件 对 3.8 读转出来的 | x、y、uv、裁剪偏移、原始尺寸、旋转角度、页的尺寸 / 格式 / 过滤 / 平铺逐项相同 |
| 合成图集(180° / 270°、序号、九宫格、各种页属性、缺省值) | 同上;九宫格 3.8 读出来就是写进去的四个数 |
| 76 个真实的 4.x 骨架 `pnpm convert --to 3.8`,产物原样给 3.8 的运行时 | 76 个全部加载成功(以前一个都加载不了) |

⚠️ 比的时候两处不是差异:

- **两个版本的运行时自己对旋转区域的记法不同**:同一份旧写法的图集(MX2_cat),3.8 的 `width / height` 是摆正后的、`rotate` 是 true;
  4.1 的是图集里占的(交换过的)、`rotate` 是 false,只有 `degrees` 是 90。uv 两边相同。别拿这三个字段跨版本比
- **4.1 的 C# 运行时把没写 `index` 的区域读成 0**,3.8 自己导出的旧写法里是 −1。旧写法按 −1 写

**贴图**原样复制。`pnpm convert` 以前只带和骨架同名的那一张 —— 图集分了几页的,第二页起的贴图文件名不一样(`waiter_2.png` …),
没带过去(985 个新写法图集里 47 个是多页的)。现在按图集里每一页点名的贴图带,两个方向都是。

## 11. 降级时的曲线:每个分量一条 → 所有分量共用一条(2026-11-18)

```
4.x   分量 c 在一段里的取值 = 它自己的三次贝塞尔(控制点是绝对的时间 / 取值)
3.8   分量 c 在一段里的取值 = 起点 + (终点 − 起点) × Y(p)      ← Y 是这一帧唯一的一条归一化曲线,所有分量共用
```

所以 3.8 表达得了的只有一种情况:各分量归一化之后是同一条曲线。位移 / 缩放 / 斜切(x、y 两个分量)里表达不了的有三种,真实骨架里都不少
(本机 1338 个 4.x 骨架,按内容去重):

| 4.x 里是什么 | 以前降级成什么 | 多不多 |
|---|---|---|
| **两个分量的曲线形状不同** | 只留取值变化大的那个分量的曲线,另一个照它走;报 loss | 报了 4064 条时间轴、386 个骨架(其实大半差得看不出,见下) |
| **一个分量首尾取值相同、中间有起伏** | 「终点 − 起点」是 0,这个分量整段不动;先是没报,后来报 loss | 238 条(位移 / 缩放 234 条)、72 个骨架 |
| **X、Y 是两条单轴时间轴**(translateX / translateY …),键的时刻、曲线各管各的 | 各转成一条双轴的(另一轴填中性值)。⚠️ 3.8 里后一条把前一条**整个盖掉**(运行时实测:位移差 100 像素、缩放丢了);只报了一句「近似」 | 87 处、19 个骨架 |

三种是同一个问题:每个分量有一条自己的轨迹,要找一串关键帧 + 每段一条共用曲线去贴它(`src/spine-convert/skel/sharedCurve.ts`):

- 关键帧的时刻取各分量的并集;每个分量在每一段里都是一条三次曲线(线性的、不动的也算)
- 一段里取首尾取值变化最大的分量的曲线形状当共用曲线 —— 这个分量是**精确**的;别的分量照它走,逐点量和自己原来的曲线差多少
- 超过容差就把这一段从正中间劈开(每个分量各自按时间劈,劈出来的还是它那条曲线的一截),两半各自再来。段越短各分量的形状越接近,总会贴上
- 一个分量在段尾跳变(阶梯)、别的分量在动(只出现在合并的单轴时间轴里):动的拟合到跳变前 0.1 毫秒,补一个阶梯键撑到段尾

**容差**(每个分量):位移 **0.25 像素**、缩放 **0.001**、斜切 **0.05°** —— 是本项目验收常用的 0.5 像素的一半。键数对容差很敏感
(一条弯的轨迹用折线去贴,段数 ∝ 1 / √容差),在真实数据上量过:

| 容差(位移 / 缩放) | 要插键的时间轴 | 插的键 | 这三族时间轴的键总数 | 每条受影响的时间轴(中位 / 90% / 最多) |
|---|---|---|---|---|
| 0.05 像素 / 0.0005 | 1740 条 | 30821 | +7.0% | 10 / 36 / 433 |
| **0.25 像素 / 0.001** | **1461 条、235 个骨架** | **12408** | **+2.8%** | **5 / 18 / 171** |
| 0.5 像素 / 0.002 | 1210 条 | 7753 | +1.7% | 4 / 13 / 113 |

以前报 loss 的 4000 多条里,真要插键的只有 1461 条 —— 其余的差在容差里。**判据从「归一化之后形状是不是同一条」换成了「取值差多少」**:
取值几乎不变的分量(Female staff 的 translate:x 只变 0.00003 像素、y 变 344)形状再不一样也差不出东西,以前这种全是误报
(MX2_cat 4.1 → 3.8 以前报 12 条 loss,现在 0 条,和真实的 3.8 导出逐值相同没变;从 3.8 升上来的文件再降回去一个键都不加)。

各分量形状相同的时间轴一个键都不加,出来的和原来一样。只有一个分量在动的(单条单轴、或者另一个分量是平的)插键之后是精确的,报 info;
两个分量形状不同的报 approximated,带实际差了多少;单轴合并报 info。

⚠️ **在时间上折返的贝塞尔劈不了**(`isFolded`)。真实数据里有(29 万段里 401 段):时间控制点出了这一段、出到时间随参数不再单调,
「某一时刻的取值」数学上不唯一,运行时是按折线取第一个交点。这种段不劈、不量误差,照原样整段转(两个版本的运行时对它的算法一样,
代表分量是对的);别的分量形状不同就报 loss(22 条时间轴、13 个骨架)。⚠️ 判据是「时间是否单调」(导数的二次式在段内不变号),
**不是**「控制点是否出界」—— 略微出界的往往还是单调的(hammer 的一条 0° → −460° 的旋转,控制点出界 2%,照样要劈开;
按出界判的那一版把它当成劈不了,转错了圈数)。

**没做的**:slot 颜色、约束 mix 的这两种段还是走老办法(只留一条 / 不动),照旧报 loss —— 全盘 6 条时间轴。

### 11.1 约束的 mix 时间轴:帧上的字段要改成目标版本的

transform / path 约束位移、缩放的 mix,3.8 两个轴共用一个,4.x 每个轴一个。约束**定义**读进来时已经归一化成 4.x 的形状;
**时间轴的帧**没有 —— 帧上取值的字段名跟着版本走(3.8:`mixTranslate` / `mixScale` / `mixShear`;4.x:`mixX` `mixY` / `mixScaleX` `mixScaleY` / `mixShearY`)。

⚠️ 以前转换时没改:写出器按目标版本的字段名取不到值,**写进文件的是 NaN**,运行时里受约束的骨骼整个算成 NaN。两个方向都是:

| | 坏了多少 | 运行时实测 |
|---|---|---|
| 4.x → 3.8 | 本机 31 个骨架、409 条 transform 时间轴 | 57 份导出里 52 份有 NaN → 0 份 |
| 3.8 → 4.x | 5510 个 3.8 骨架里 85 条(transform 5 条 + path 的 mix 80 条) | boy_sit:129 处 NaN → 和原文件差 0.0002 像素 |

现在升级时一个 mix 抄给两个轴(每个分量的曲线按它自己的取值换算),降级时两个轴并成一个(取 X 轴的)。

**3.8 真的放不下的,报 loss**:X、Y 两个轴的 mix 不一样 —— 约束定义里的(本机 77 个约束、37 个骨架,以前静默;
Middle_aged_female 的 KB 位移 mix 是 −3 / 0,3.8 里那根骨骼差 467 像素)和时间轴里的(22 条、7 个骨架)。

### 11.2 验证

**求值器**(精确曲线,各按各的版本求值;全部 1338 个 4.x 骨架降级后写成二进制再读回来,87 万个采样时刻,折返的 401 段不比):

| 通道 | 原文件和转出来的最多差 |
|---|---|
| 位移 | 每个分量 ≤ 0.25 像素(x、y 合起来最多 0.30) |
| 缩放 | 0.000997 |
| 斜切 | 0.029° |
| 旋转 | 0.0005° |
| 约束时间轴(ik / transform / path,3076 条) | 2.5e-7(X、Y 的 mix 不一样的 22 条报了 loss,不比) |

**两个版本的运行时**(受影响的 235 个骨架、329 份导出;原文件 4.1 运行时,降级产物 3.8 运行时,逐骨骼比世界矩阵):

| 每份导出位置最多差 | ≤ 0.5 | ≤ 1 | ≤ 2 | ≤ 5 | ≤ 20 | > 20 像素 |
|---|---|---|---|---|---|---|
| 改之前 | 42 | 17 | 31 | 68 | 92 | 79 |
| 改之后 | 161 | 66 | 19 | 36 | 18 | 29 |

一边算出 NaN 的:41 份 → 2 份。271 份变好,3 份的矩阵线性部分略变差(多差 0.6 ~ 1.8,位置是变好的)。

改之后还差到 2 以上的 72 个骨架里,69 个带约束或者有已经报了的 loss(两个版本的运行时对约束的更新顺序本来就不同,见 CONSTRAINTS.md 第 2 节;
X、Y 的 mix 不一样;sequence;折返的曲线),另外 3 个(chanzi / trolley / tiaoliaoping,3 ~ 5 像素)没有约束 —— 是运行时自己的折线近似:
一条曲线 10 截,劈成几条之后更细(见 CONSTRAINTS.md 5.1)。还有 2 个骨架(cashier / jiesuan_xianzi)3.8 的运行时在动画开头把一条 IK 链算成 NaN,
4.1 的不会;它们没有约束时间轴,改前改后一样,是 3.8 运行时自己的事。

转出来的 3.8 文件在 3.8 运行时里的姿势,和求值器(带约束、折线模式)对同一份文件算的一致:329 份里 324 份 ≤ 0.5 像素。
另外 5 份(fishing 的 fishingA4、Male_chef 套 `Dining plate/1` 皮肤时的 kuaizi2、NovicePack 的 zr1,差 71 ~ 424 像素)
原文件对 4.1 的运行时也差**同样多** —— 两个运行时彼此一致,是约束求解器(`spine-eval/constraints.ts`)没覆盖到的情形,和转换无关,没查。

⚠️ **写比对脚本时一边是 NaN 的不能跳过**。之前的脚本把导出里是 null(NaN / 无穷)的骨骼直接跳过,约束 mix 写成 NaN 这件事在
rotate 那一轮的比对里就这么漏过去了。比对脚本现在在仓库里:`node tools/spine-oracle/compare.mjs <参照目录> <被比目录> [--by-index] [--top N]`
(两份 `tools/spine-oracle` 的导出逐骨骼比;一边是 NaN 算失败)。

### 11.3 JSON:单轴时间轴的键是全小写的

4.x 的单轴时间轴在 JSON 里叫 `translatex` / `translatey` / `scalex` / `scaley` / `shearx` / `sheary`(全小写;骨骼**定义**里的 `scaleX` / `shearX` 是驼峰的)。
以前读写都按驼峰 —— 我们写出的 JSON,spine-csharp 4.1 读到 `"translateX"` 直接报 `Invalid timeline type for a bone`,整个骨架加载不了
(本机 20 个带单轴时间轴的 4.x 骨架,`--format json` 的产物都这样);真实导出的 JSON 里的单轴时间轴读进来被悄悄丢掉。
现在写全小写,读的时候两种都认。验证:redwine 转成 JSON 给 4.1 的运行时读(`tools/spine-oracle` 现在清单里可以放 `.json`),
姿势和原来的 `.skel` 逐骨骼相同。

### 11.4 JSON:clipping 的 `end` 是 slot 的名字(2026-12-01)

`.skel` 里 clipping attachment 的 end slot 是 slot **下标**,JSON 里是 slot 的**名字**(两版都是;真实导出:spineboy-pro 的
`"clipping": { "type": "clipping", "end": "dust", "vertexCount": 9, … }`)。以前读是「不是数字就取 0」、写是把下标原样写出去 ——
自洽往返是绿的,真实文件读成 0(遮罩多半一直裁到最后),写出的 JSON 运行时报 `Error reading attachment`、整个骨架加载不了
(spine-csharp 3.8 / 4.1 实测,任何带 clipping 的骨架 `--format json` 都这样)。

现在:写名字;读的时候名字换成下标,数字(本工具以前写的)仍认,名字找不到当场报错(运行时也拒绝);**不写 `end`** 运行时读成
「没有 end slot」= 一直裁到最后,模型里记成遮罩自己所在的 slot(`.skel` 里必须有一个下标;end 不在遮罩后面就裁到最后,真实的 `.skel` 里也有这么写的)。

验证(`tools/spine-oracle` 的 `--clips` 模式:让运行时把骨架读进来,列出每个遮罩的 end slot —— 姿势导出里看不到它):
Easter_card / CardBundle_interface(3.8 的 `.skel`)转成 3.8 / 4.1 的 JSON、JSON 再读回写成 `.skel`,以及 spineboy-pro.json 经过一读一写,
两个版本的运行时读出来的 end slot 都和原文件一样。

### 11.5 JSON:boundingbox / path / point / clipping 的 `color`(2026-12-01)

这四种 attachment 有一个编辑器里显示用的颜色(运行时不用):`.skel` 里是 nonessential 数据里的一个 int,JSON 里是可以省略的 `color`。
以前 JSON 这边不读不写 —— JSON → JSON 丢掉,JSON → 带 nonessential 的 `.skel` 写成 `00000000`(`undefined | 0`,全透明的黑)。

现在:JSON 里写了才记进模型,没写的不补;模型里有(`.skel` 带 nonessential,或者 JSON 里写了)就写进 JSON;
写带 nonessential 的 `.skel` 而模型里没有时,取 Spine 省略时的值(`DEFAULT_EDITOR_COLORS`,官方 JSON 格式文档的 "Assume … if omitted"):

| boundingbox | path | point | clipping |
|---|---|---|---|
| `60f000ff` | `ff7f00ff` | `f1f100ff` | `ce3a3aff` |

⚠️ 写 JSON 时**不能按「等于缺省值就省略」**:真实导出对不上这条规则 —— spineboy-pro 的 clipping 写的 `ce3a3aff` 正是缺省值,
boundingbox 写的是 `60ef00ff`(和缺省值差一位),hero-pro 的 path、spineboy-unity 的 point 没写。所以原样带着,不猜。

验证:官方示例里带这四种 attachment 的 5 个 JSON(14 个 attachment,4 个写了 color)读进来再写出去,这些 attachment 逐项相同;
转成带 nonessential 的 `.skel`,没写 color 的存的是上表的值,4.1 的运行时读得进;本机带 nonessential 的真实 `.skel` 里的
(clipping 全是 `ce3a3aff`、path 全是 `ff7f00ff`)经过 skel → JSON → skel 还是原值。
