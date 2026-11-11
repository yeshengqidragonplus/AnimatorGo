import { _decorator, UIRenderer, type Node } from 'cc'

const { ccclass, disallowMultiple, executeInEditMode, menu } = _decorator

/** stencil-manager.ts 的 Stage、render-entity.ts 的 MaskMode —— 'cc' 没导出这两个枚举,数值照 3.8.8 的源码 */
const STAGE_DISABLED = 0
const STAGE_ENTER_LEVEL = 2
const STAGE_ENTER_LEVEL_INVERTED = 6
const MASK_MODE_NONE = 0
const MASK_MODE_MASK = 1

/** 祖先里有没有遮罩的入口渲染器(cc.Mask 把它的 Graphics / Sprite 标成 ENTER_LEVEL) */
function insideMask(node: Node): boolean {
  for (let p = node.parent; p; p = p.parent) {
    const r = p._uiProps.uiComp as unknown as { stencilStage: number } | null
    if (r && (r.stencilStage === STAGE_ENTER_LEVEL || r.stencilStage === STAGE_ENTER_LEVEL_INVERTED)) return true
  }
  return false
}

/**
 * 排序边界:一个不画东西的 UIRenderer,让 2D 批处理走到它这儿把 Sorting2D 的排序队列冲掉。导出器在角色根节点下首尾各放一个
 * (`sorting-begin` / `sorting-end`),角色的部件就只在自己内部按 sortingOrder 排,整个角色按层级顺序画 —— 和 sp.Skeleton 一样是一个整体。
 *
 * 为什么需要:Sorting2D 是同一个 Canvas 里全局排的(batcher-2d.ts 把 walk 到的渲染器记进一个队列,最后按 priority 稳定排序)。
 * 不隔开的话:两个角色重叠时部件按 slot 下标交错;同一个 Canvas 里排在角色后面、没挂 Sorting2D 的 UI(priority 相当于
 * sortingOrder 0)会被角色 slot 下标 ≥ 1 的部件盖住。
 *
 * 怎么做到:引擎只在两处冲队列 —— 每个 RenderRoot2D(Canvas)走完,和碰到遮罩的入口渲染器(Web 的 batcher-2d.ts 看
 * `stencilStage === ENTER_LEVEL`,原生的 Batcher2d.cpp 看 RenderEntity 的 `maskMode`)。这个组件把自己标成遮罩入口,但没有顶点、
 * 不提交任何东西,模板缓冲和遮罩栈都不动,只剩「走到它冲一次、走完它再冲一次」。没有 GPU 开销,代价是角色前后各断一次合批。
 *
 * ⚠️ 祖先里有真的 cc.Mask(ScrollView 等)时不生效:引擎在遮罩入口渲染器走完后、遮罩栈非空就弹一层,假入口会把外面那层真遮罩
 * 提前弹掉(后面的兄弟节点就不被遮了)。所以每帧看一眼祖先,有遮罩就退回普通的空渲染器 —— 角色照常画,只是回到全局排序。
 * 要在遮罩里隔开:给角色包一层反向的空 cc.Mask(Type = GRAPHICS_STENCIL、勾上 Inverted),真遮罩,每个多一次全屏的模板清除。
 * ⚠️ 带边界的角色别挂到另一个角色的骨骼下面:里面的边界会把外面那个角色的排序队列切成两段。
 *
 * 依赖引擎内部行为(3.8.8),升级引擎后先跑 tools/cocos/probe/cocos_overlap.py 的探针(docs/COCOS.md 第 12 节)。
 */
@ccclass('AnimatorGoSortingBoundary')
@menu('AnimatorGo/SortingBoundary')
@disallowMultiple
@executeInEditMode
export class AnimatorGoSortingBoundary extends UIRenderer {
  /**
   * 不画东西,但要挂一个内置材质:没有材质 `_canRender()` 为假、RenderEntity 是 disabled,原生的 walk 就不认它。
   * 不走父类那套 —— 遮罩入口会被它另开一个材质实例、重编着色器(USE_ALPHA_TEST),这里用不着
   */
  public updateMaterial(): void {
    this.setSharedMaterial(this._updateBuiltinMaterial(), 0)
  }

  public onEnable(): void {
    super.onEnable()
    this._mark(!insideMask(this.node))
  }

  public onDisable(): void {
    this._mark(false)
    super.onDisable()
  }

  public update(): void {
    this._mark(!insideMask(this.node))
  }

  private _mark(on: boolean): void {
    const stage = on ? STAGE_ENTER_LEVEL : STAGE_DISABLED
    if ((this.stencilStage as number) === stage) return
    ;(this as unknown as { stencilStage: number }).stencilStage = stage
    ;(this.renderEntity as unknown as { setMaskMode(mode: number): void }).setMaskMode(on ? MASK_MODE_MASK : MASK_MODE_NONE)
  }
}
