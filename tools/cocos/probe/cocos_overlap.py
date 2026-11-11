"""多角色排序探针:Sorting2D 在同一个 Canvas 里全局排序,两个角色重叠时会不会搅在一起、排在后面的普通 UI 会不会被盖住,
排序边界(tools/cocos/runtime/AnimatorGoSortingBoundary.ts)和 cc.Mask 隔不隔得开。docs/COCOS.md 第 12 节。

每个场景:同一个骨架(MX2_cat,带网格)放两份,A 在左、B 往右错开 100 像素,层级里 A 在前 B 在后 —— 按层级顺序 B 整只压在 A 上面;
最后一个**不挂 Sorting2D** 的实心条(HUD)横在两只猫身上 —— 按层级顺序它在最上面。变体:
  plain    不隔(把导出器加的排序边界拿掉,= `--isolate off`)
  iso      排序边界(导出器默认给带脚本的骨架加的 sorting-begin / sorting-end)
  mask0    每只猫包一层空的 cc.Mask(GRAPHICS_STENCIL、反向、什么都不画)—— 零脚本,看它算不算边界
  maskr    每只猫包一层真的 cc.Mask(GRAPHICS_RECT、反向、2×2)—— 零脚本的隔法,每只猫多一次全屏的模板清除
  inmask   两只带边界的猫 + HUD 放进一个真的矩形 cc.Mask:边界应当自己失效(回到全局排序),遮罩照常裁、后面的 HUD 不能漏出去
  onlya / onlyb  只放一只(参照:它单独画出来什么样)

用法(探针工程已生成,见 cocos_probe.py):
  python cocos_overlap.py prepare                 把 MX2_cat 用当前的导出器导进探针工程(默认 --isolate auto,带排序边界)
  python cocos_view.py overlap_plain overlap_iso overlap_mask0 overlap_maskr overlap_inmask overlap_onlya overlap_onlyb
  python cocos_overlap.py analyze <帧目录>        逐帧核对(collect.mjs 存的 overlap_<变体>_<动画>_<序号>.png + drawcalls.txt)

核对的三个数(都是「不对的像素」占比,越小越好):
  B压A    onlyb 里 B 占着的像素(HUD 条以外),这一帧应该和 onlyb 一样 —— B 整只在 A 上面
  HUD     HUD 条里的像素应该全是 HUD 的颜色 —— 它在层级里最后
  漏      inmask:遮罩矩形外面应该全是底色
"""
import glob
import os
import re
import shutil
import subprocess
import sys

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cocos_probe import ROOT, meta, uid  # noqa: E402
from cocos_view import embed, runtime_type  # noqa: E402

sys.stdout.reconfigure(encoding='utf-8', errors='replace')

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..'))
NAME = 'MX2_cat'
SCALE = 0.3
BG = (60, 60, 60)
A_POS, B_POS = (-50, -90), (50, -90)
HUD_COLOR = (40, 200, 220)
HUD_POS, HUD_SIZE = (-38, 20), (420, 36)
MASK_POS, MASK_SIZE = (-38, 48), (240, 320)
VARIANTS = ['plain', 'iso', 'mask0', 'maskr', 'inmask', 'onlya', 'onlyb']
TOLERANCE = 24
BOUNDARY = runtime_type('AnimatorGoSortingBoundary')


def solid(name, rgb, size=(8, 8)):
    p = f'{ROOT}/assets/img/{name}.png'
    os.makedirs(os.path.dirname(p), exist_ok=True)
    Image.new('RGBA', size, (*rgb, 255)).save(p)
    meta(p, 'image', uid(f'img/{name}'), {'type': 'sprite-frame', 'hasAlpha': True, 'fixAlphaTransparencyArtifacts': False}, ver='1.0.27')
    return uid(f'img/{name}') + '@f9941'


def mask(doc, node, kind, inverted):
    """cc.Mask:0 = GRAPHICS_RECT,2 = GRAPHICS_STENCIL(自己不画东西)。Graphics 由它运行时自己加"""
    doc.comp(node, 'cc.Mask', _type=kind, _inverted=inverted, _segments=64, _alphaThreshold=0.1)


def build(variant):
    assert variant in VARIANTS, variant

    def f(doc, canvas):
        holder, origin = canvas, (0, 0)
        if variant == 'inmask':
            holder = doc.node('clip', canvas, pos=MASK_POS)
            doc.ui_transform(holder, *MASK_SIZE)
            mask(doc, holder, 0, False)
            origin = MASK_POS
        rel = lambda p: (p[0] - origin[0], p[1] - origin[1])  # noqa: E731
        strip = () if variant in ('iso', 'inmask', 'onlya', 'onlyb') else (BOUNDARY,)
        for tag, pos in (('A', A_POS), ('B', B_POS)):
            if variant == f'only{"b" if tag == "A" else "a"}':
                continue
            parent, p = holder, rel(pos)
            if variant in ('mask0', 'maskr'):
                parent = doc.node(f'wrap{tag}', holder, pos=p)
                doc.ui_transform(parent, *((0, 0) if variant == 'mask0' else (2, 2)))
                mask(doc, parent, 2 if variant == 'mask0' else 0, True)
                p = (0, 0)
            embed(doc, parent, NAME, pos=p, scale=SCALE, tag=f'{variant}{tag}', strip=strip)
        if not variant.startswith('only'):
            hud = doc.node('hud', holder, pos=rel(HUD_POS))
            doc.ui_transform(hud, *HUD_SIZE)
            doc.sprite(hud, solid('hud', HUD_COLOR))
    return f


def prepare():
    out = f'{ROOT}/assets/export'
    shutil.rmtree(f'{out}/{NAME}', ignore_errors=True)
    pnpm = shutil.which('pnpm') or 'pnpm'
    r = subprocess.run([pnpm, 'cocos', f'{REPO}/res/spine/4.1/{NAME}.skel.bytes', '--out', out], cwd=REPO, shell=(os.name == 'nt'))
    if r.returncode != 0:
        sys.exit(r.returncode)
    text = open(f'{out}/{NAME}/{NAME}.prefab', encoding='utf-8').read()
    print('排序边界组件', text.count(f'"{BOUNDARY}"'), '个(应该是 2)')


# ── 核对 ──
def rect(pos, size):
    """画布坐标(中心 + 尺寸)→ 帧里的像素矩形 [x0, y0, x1, y1)"""
    cx, cy = 480 + pos[0], 320 - pos[1]
    return (cx - size[0] // 2, cy - size[1] // 2, cx + size[0] // 2, cy + size[1] // 2)


def differs(p, q):
    return max(abs(p[0] - q[0]), abs(p[1] - q[1]), abs(p[2] - q[2])) > TOLERANCE


def analyze(folder):
    hud = rect(HUD_POS, HUD_SIZE)
    clip = rect(MASK_POS, MASK_SIZE)
    in_rect = lambda r, x, y: r[0] <= x < r[2] and r[1] <= y < r[3]  # noqa: E731
    draws = {}
    dc_file = f'{folder}/drawcalls.txt'
    if os.path.exists(dc_file):
        for line in open(dc_file, encoding='utf-8'):
            parts = line.split()
            if len(parts) == 3:
                draws[parts[1]] = int(parts[2])
    rows = {}
    for f in sorted(glob.glob(f'{folder}/overlap_onlyb_*.png')):
        m = re.match(r'overlap_onlyb_(.+)_(\d+)\.png$', os.path.basename(f))
        key = (m.group(1), m.group(2))
        only_b = Image.open(f).convert('RGB').load()
        for v in VARIANTS:
            path = f'{folder}/overlap_{v}_{key[0]}_{key[1]}.png'
            if v.startswith('only') or not os.path.exists(path):
                continue
            px = Image.open(path).convert('RGB').load()
            b_area = b_bad = hud_bad = leak = outside = 0
            for y in range(640):
                for x in range(960):
                    p = px[x, y]
                    if v == 'inmask':
                        if not in_rect(clip, x, y):
                            outside += 1
                            leak += differs(p, BG)
                        continue
                    if in_rect(hud, x, y):
                        hud_bad += differs(p, HUD_COLOR)
                    elif differs(only_b[x, y], BG):
                        b_area += 1
                        b_bad += differs(p, only_b[x, y])
            r = rows.setdefault(v, {'b': [], 'hud': [], 'leak': [], 'dc': []})
            if v == 'inmask':
                r['leak'].append(100 * leak / outside)
            else:
                r['b'].append(100 * b_bad / max(b_area, 1))
                r['hud'].append(100 * hud_bad / ((hud[2] - hud[0]) * (hud[3] - hud[1])))
            name = os.path.basename(path)
            if name in draws:
                r['dc'].append(draws[name])
    worst = lambda xs: f'{max(xs):6.2f}%' if xs else '     —'  # noqa: E731
    print(f'{folder}')
    print(f'  {"变体":8s} {"帧":>3s}  {"B压A 不对":>10s}  {"HUD 不对":>9s}  {"遮罩外漏":>8s}  draw call')
    for v in VARIANTS:
        r = rows.get(v)
        if r is None:
            continue
        n = max(len(r['b']), len(r['leak']))
        dc = f'{min(r["dc"])}~{max(r["dc"])}' if r['dc'] else '—'
        print(f'  {v:8s} {n:3d}  {worst(r["b"]):>10s}  {worst(r["hud"]):>9s}  {worst(r["leak"]):>8s}  {dc}')
    return rows


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd == 'prepare':
        prepare()
    elif cmd == 'analyze':
        for d in sys.argv[2:]:
            analyze(d)
    else:
        print(__doc__)
        sys.exit(2)
