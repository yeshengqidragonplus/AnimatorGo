"""混合模式探针:docs/COCOS.md 第 7 节的做法(multiply / screen 用预乘副本 + 预乘的 slot 颜色 + Sprite 自己的混合因子)画出来是不是 Spine 的公式。

合成一个 Spine 4.1 骨架:四种混合模式 × {图片部件(cc.Sprite), 网格(AnimatorGoMesh)} × {不染色, slot 染成 (1, .5, .8, .6)} 共 16 行,
每行一张 4 格的图(不透明 / 半透明 / 全透明 / 1/4 透明 —— 和 tools/unity/AnimatorGoProbeBlend.cs 同一套格子),走正式导出器
`pnpm cocos` 导进探针工程,相机清屏色已知,采到的帧按格子中心读像素和公式比。s = 格子.rgb × 染色.rgb,a = 格子.a × 染色.a,d = 清屏色:
  normal    s·a + d·(1 − a)
  additive  s·a + d
  multiply  d·(s·a + 1 − a)           全透明的格子必须还是 d
  screen    s·a + d·(1 − s·a)
Cocos 的着色器输出 贴图 × 颜色,染色的 a 乘不到 rgb,所以 multiply / screen 的 slot 颜色由导出器预乘(export.ts 的 blendColor)——
不预乘时染色行差 41(multiply)~ 65(screen)个灰阶,2026-11-06 在 Web / 原生模拟器 / Pixel 6a 上量过,三处数字一样。

用法(先 `python cocos_probe.py` 生成探针工程):
  python cocos_blend.py prepare          写 <probe>/spine_blend/blendprobe.{json,atlas,png},跑 pnpm cocos 导到 assets/export/blendprobe
  python cocos_view.py blend             生成场景 view_blend(清屏色 DST,骨架原尺寸放正中,挂采帧组件)并登记进 build*.json
  python cocos_blend.py analyze <png>…   collect.mjs 存下的 960×640 帧逐格核对;退出码 = 对不上的行数
"""
import json
import os
import shutil
import subprocess
import sys

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cocos_probe import ROOT  # noqa: E402

sys.stdout.reconfigure(encoding='utf-8', errors='replace')  # Windows 控制台默认 GBK,打不出 ✓

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..'))
SRC = f'{ROOT}/spine_blend'
NAME = 'blendprobe'

DST = (204, 128, 51)  # 清屏色 (0.8, 0.5, 0.2)
TEXELS = [(51, 153, 255, 255), (255, 51, 102, 128), (0, 0, 0, 0), (128, 255, 64, 64)]
TINTS = [(255, 255, 255, 255), (255, 128, 204, 153)]
MODES = ['normal', 'additive', 'multiply', 'screen']
KINDS = ['region', 'mesh']
ROWS = [(mode, kind, ti) for mode in MODES for kind in KINDS for ti in range(len(TINTS))]
CELL = 32
TOLERANCE = 3  # 8 位量化 + 预乘副本 / 预乘颜色的舍入 + 贴图采样


def row_y(r):
    """第 r 行的中心(Spine 坐标,y 朝上):16 行从 +240 排到 −240"""
    return 240 - CELL * r


def cell_x(i):
    return -48 + CELL * i


def row_label(r):
    mode, kind, ti = ROWS[r]
    return f'{mode:8s} {kind:6s} {"染色" if ti else "白色"}'


# ── 合成骨架 ──
def write_spine():
    os.makedirs(SRC, exist_ok=True)
    page = Image.new('RGBA', (CELL * len(TEXELS), CELL))
    for i, t in enumerate(TEXELS):
        page.paste(t, (CELL * i, 0, CELL * (i + 1), CELL))
    page.save(f'{SRC}/{NAME}.png')
    with open(f'{SRC}/{NAME}.atlas', 'w', encoding='utf-8', newline='\n') as f:
        f.write(f'\n{NAME}.png\nsize: {page.width}, {page.height}\nfilter: Linear, Linear\npma: false\ncells\n  bounds: 0, 0, {page.width}, {page.height}\n')
    slots = []
    attachments = {}
    w, h = page.width, page.height
    for r, (mode, kind, ti) in enumerate(ROWS):
        y = row_y(r)
        slot = {'name': f'{mode}_{kind}_{"tint" if ti else "white"}', 'bone': 'root', 'attachment': 'cells'}
        if ti:
            slot['color'] = '%02x%02x%02x%02x' % TINTS[ti]
        if mode != 'normal':
            slot['blend'] = mode
        slots.append(slot)
        if kind == 'region':
            att = {'x': 0, 'y': y, 'width': w, 'height': h}
        else:
            # 四个顶点在骨骼(root)坐标里;uv 的 v 朝下:左下 (0,1) 右下 (1,1) 右上 (1,0) 左上 (0,0)
            hw, hh = w / 2, h / 2
            att = {
                'type': 'mesh', 'path': 'cells',
                'uvs': [0, 1, 1, 1, 1, 0, 0, 0], 'triangles': [0, 1, 2, 0, 2, 3],
                'vertices': [-hw, y - hh, hw, y - hh, hw, y + hh, -hw, y + hh], 'hull': 4, 'width': w, 'height': h,
            }
        attachments[slot['name']] = {'cells': att}
    skel = {
        'skeleton': {'hash': NAME, 'spine': '4.1.24', 'x': -w / 2, 'y': row_y(len(ROWS) - 1) - h / 2, 'width': w, 'height': CELL * len(ROWS), 'images': './', 'audio': ''},
        'bones': [{'name': 'root'}],
        'slots': slots,
        'skins': [{'name': 'default', 'attachments': attachments}],
        'animations': {},
    }
    with open(f'{SRC}/{NAME}.json', 'w', encoding='utf-8', newline='\n') as f:
        json.dump(skel, f, ensure_ascii=False, indent=1)
    return f'{SRC}/{NAME}.json'


def prepare():
    skel = write_spine()
    out = f'{ROOT}/assets/export'
    shutil.rmtree(f'{out}/{NAME}', ignore_errors=True)
    pnpm = shutil.which('pnpm') or 'pnpm'
    r = subprocess.run([pnpm, 'cocos', skel, '--atlas', f'{SRC}/{NAME}.atlas', '--out', out], cwd=REPO, shell=(os.name == 'nt'))
    if r.returncode != 0:
        sys.exit(r.returncode)
    print('exported', f'{out}/{NAME}')


# ── 核对 ──
def expect(mode, texel, tint):
    """Spine 的公式,0..255"""
    s = [texel[c] / 255 * tint[c] / 255 for c in range(3)]
    a = texel[3] / 255 * tint[3] / 255
    d = [c / 255 for c in DST]
    if mode == 'normal':
        out = [s[c] * a + d[c] * (1 - a) for c in range(3)]
    elif mode == 'additive':
        out = [min(1.0, s[c] * a + d[c]) for c in range(3)]
    elif mode == 'multiply':
        out = [d[c] * (s[c] * a + 1 - a) for c in range(3)]
    else:
        out = [s[c] * a + d[c] * (1 - s[c] * a) for c in range(3)]
    return tuple(round(v * 255) for v in out)


def analyze(path):
    im = Image.open(path).convert('RGB')
    assert im.size == (960, 640), im.size
    bad = 0
    bg = im.getpixel((480 - 120, 320))
    bg_err = max(abs(bg[c] - DST[c]) for c in range(3))
    print(f'{os.path.basename(path)}  空白处 {bg} 清屏色 {DST}  {"✓" if bg_err <= TOLERANCE else "✗"}')
    bad += 0 if bg_err <= TOLERANCE else 1
    print(f'    {"行":22s} 最大误差   实测 / Spine 公式 × 4 格')
    for r, (mode, kind, ti) in enumerate(ROWS):
        tint = TINTS[ti]
        sy = 320 - row_y(r)
        cells = []
        err = 0
        for i, texel in enumerate(TEXELS):
            got = im.getpixel((480 + cell_x(i), sy))
            want = expect(mode, texel, tint)
            err = max(err, max(abs(got[c] - want[c]) for c in range(3)))
            cells.append(f'{got}/{want}')
        ok = err <= TOLERANCE
        bad += 0 if ok else 1
        print(f'  {"✓" if ok else "✗"} {row_label(r):18s} {err:3d}      ' + '  '.join(cells))
    return bad


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd == 'prepare':
        prepare()
    elif cmd == 'analyze':
        bad = sum(analyze(p) for p in sys.argv[2:])
        print('全部对上' if bad == 0 else f'{bad} 行对不上')
        sys.exit(bad)
    else:
        print(__doc__)
        sys.exit(2)
