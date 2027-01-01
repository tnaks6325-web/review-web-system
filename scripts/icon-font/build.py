#!/usr/bin/env python3
"""직원 화면 아이콘 글꼴(RwIcons) 만들기 — 결정 536.

화면 코드의 그림 이모지 글자는 그대로 두고(자동 검사 수백 개가 그 글자를 본다), **보이는 모양만** 한 가지 단색 아이콘으로
바꾸는 작은 글꼴이다. 이모지 코드포인트 → Font Awesome Free 6.4.0 Solid 글리프.

실행(저장소 밖 가상환경 권장 · fonttools + brotli 필요):
    python3 -m venv /tmp/rwicons && /tmp/rwicons/bin/pip install fonttools brotli
    curl -sLo /tmp/fa-solid-900.ttf https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.4.0/webfonts/fa-solid-900.ttf
    /tmp/rwicons/bin/python scripts/icon-font/build.py /tmp/fa-solid-900.ttf

만드는 것:
    frontend/fonts/rw-icons.v<판>.woff2      글꼴
    frontend/fonts/rw-icons.map.json         글꼴에 든 코드포인트 표 + 글꼴 파일 sha256 (가드 workdeskIcons536 이 읽는다)

★ 표(map.json)를 고치면 「판(version)」을 올린다 — 글꼴은 1년 캐시(immutable)라 같은 이름으로 바꾸면 옛 글꼴이 남는다.
★ 색이 뜻인 이모지(빨강·초록 점, 은행 색 네모)는 **색을 지닌 납작한 점·네모**로 넣는다(map.json 의 dots · 결정 537).
  단색 아이콘으로 바꾸면 뜻이 없어지므로, 글꼴 안의 색 표(COLR/CPAL)에 색을 적는다. 색 값은 workdesk.html :root 의 토큰에서 읽는다.
  담당자 표시(🥟🥭)와 표정 이모지는 넣지 않는다(map.json 의 keepColor · 결정 536).
★ 변형 선택자(U+FE0F — 「색 이모지로 그려라」는 표시)는 cmap 14번 표로 받는다. 이게 없으면 크롬이 ✏️ 를 색 이모지로 그린다.
"""
import hashlib
import json
import math
import os
import re
import sys

from fontTools import subset
from fontTools.colorLib.builder import buildCOLR, buildCPAL
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
OUT_DIR = os.path.join(ROOT, 'frontend', 'fonts')
SCALE = 0.9   # 아이콘 크기(글자 크기 대비). 1.0 이면 12px 글자 옆에서 아이콘이 글자보다 커 보인다
DOT = 0.56    # 색 점 지름(글자 크기 대비) — 숫자 옆에서 숫자보다 작게
SQUARE = 0.60  # 색 네모 한 변
RING = 0.075  # 빈 동그라미 선 굵기
DOT_ADVANCE = 0.82  # 색 점·네모가 차지하는 폭 — 1em 이면 「● 3」처럼 숫자와 벌어진다
FA_SHAPE = 0.66  # 색을 지닌 아이콘 모양(shape 가 "fa:이름" — 하트)의 크기
WORKDESK = os.path.join(ROOT, 'frontend', 'workdesk.html')


def token_colors():
    """workdesk.html 첫 :root 묶음의 색 토큰(--bad:#c9302c 등) — 색 점은 화면의 같은 색을 쓴다."""
    html = open(WORKDESK, encoding='utf8').read()
    root = html[html.index(':root{'):]
    root = root[:root.index('}')]
    return {m.group(1): m.group(2).lower() for m in re.finditer(r'(--[a-z0-9-]+):(#[0-9a-fA-F]{6})\b', root)}


def resolve_color(value, tokens):
    if value.startswith('--'):
        if value not in tokens:
            sys.exit('색 토큰을 찾지 못함: %s (workdesk.html :root)' % value)
        return tokens[value]
    if not re.match(r'^#[0-9a-fA-F]{6}$', value):
        sys.exit('색 값은 토큰 이름(--bad) 또는 #rrggbb: %r' % value)
    return value.lower()


def circle(pen, cx, cy, r, clockwise=True):
    """원 하나(2차 곡선 8마디). TrueType 은 바깥 윤곽이 시계 방향, 구멍이 반시계 방향."""
    n = 8
    k = r / math.cos(math.pi / n)
    sign = -1 if clockwise else 1
    pts = []
    for i in range(n):
        a0 = sign * 2 * math.pi * i / n
        am = sign * 2 * math.pi * (i + 0.5) / n
        pts.append(((cx + k * math.cos(am), cy + k * math.sin(am)),
                    (cx + r * math.cos(a0 + sign * 2 * math.pi / n), cy + r * math.sin(a0 + sign * 2 * math.pi / n))))
    pen.moveTo((cx + r, cy))
    for ctrl, end in pts:
        pen.qCurveTo(ctrl, end)
    pen.closePath()


def rounded_square(pen, cx, cy, side, rad):
    h = side / 2.0
    x0, x1, y0, y1 = cx - h, cx + h, cy - h, cy + h
    pen.moveTo((x0 + rad, y1))
    pen.lineTo((x1 - rad, y1)); pen.qCurveTo((x1, y1), (x1, y1 - rad))
    pen.lineTo((x1, y0 + rad)); pen.qCurveTo((x1, y0), (x1 - rad, y0))
    pen.lineTo((x0 + rad, y0)); pen.qCurveTo((x0, y0), (x0, y0 + rad))
    pen.lineTo((x0, y1 - rad)); pen.qCurveTo((x0, y1), (x0 + rad, y1))
    pen.closePath()


def draw_shape(shape, upm, cy, fa_outline=None):
    pen = TTGlyphPen(None)
    cx = upm * DOT_ADVANCE / 2.0
    if fa_outline:   # (그린 기록, 원래 폭) — Font Awesome 모양을 줄여 가운데에 놓는다
        rec, adv = fa_outline
        rec.replay(TransformPen(pen, (FA_SHAPE, 0, 0, FA_SHAPE, cx - adv / 2.0 * FA_SHAPE, cy - cy * FA_SHAPE)))
    elif shape == 'dot':
        circle(pen, cx, cy, upm * DOT / 2.0)
    elif shape == 'ring':
        circle(pen, cx, cy, upm * DOT / 2.0)
        circle(pen, cx, cy, upm * DOT / 2.0 - upm * RING, clockwise=False)
    elif shape == 'square':
        rounded_square(pen, cx, cy, upm * SQUARE, upm * SQUARE * 0.22)
    else:
        sys.exit('모르는 모양: %r' % shape)
    return pen.glyph()


def main():
    if len(sys.argv) < 2:
        sys.exit('usage: build.py <fa-solid-900.ttf>')
    src = json.load(open(os.path.join(HERE, 'map.json'), encoding='utf8'))
    version = int(src['version'])
    icons = src['icons']           # { "이모지": "font-awesome 아이콘 이름" }
    fa_names = src['faCodepoints']  # { "아이콘 이름": "f071" } — Font Awesome 6.4.0 의 코드포인트(고정)
    dots = src.get('dots', {})      # { "이모지": {shape, color, why} } — 색 점·네모(색을 지닌 글리프)
    tokens = token_colors()
    both = set(icons) & set(dots)
    if both:
        sys.exit('icons 와 dots 에 함께 있는 글자: %r' % sorted(both))

    font = TTFont(sys.argv[1])
    cmap = font.getBestCmap()
    newmap, missing = {}, []
    for ch, name in icons.items():
        cp = ord(ch[0])
        hexcp = fa_names.get(name)
        glyph = cmap.get(int(hexcp, 16)) if hexcp else None
        if not glyph:
            missing.append((ch, name))
            continue
        newmap[cp] = glyph
    if missing:
        sys.exit('아이콘을 찾지 못함: %r' % missing)
    # 색 점이 쓸 글리프 자리 — 글리프를 새로 더하지 않고(fontTools 의 glyf 표가 받지 않는다), 아이콘으로 쓰지 않는
    # Font Awesome 글리프를 점 하나에 하나씩 빌려 윤곽만 갈아 끼운다. 고르는 순서는 코드포인트 순(다시 만들어도 같다).
    used = set(newmap.values())
    spare = [g for cp, g in sorted(cmap.items()) if 0xE000 <= cp <= 0xF8FF and g not in used]
    spare = list(dict.fromkeys(spare))
    if len(spare) < len(dots):
        sys.exit('빌릴 글리프가 모자람')
    dot_glyph = {}
    for (ch, spec), g in zip(sorted(dots.items(), key=lambda kv: ord(kv[0][0])), spare):
        newmap[ord(ch[0])] = g
        dot_glyph[g] = (ch, spec)

    # 모양이 "fa:이름" 인 것(색을 지닌 하트)은 그 아이콘의 윤곽을 줄여서 쓴다 — 글리프를 추리기 전에 떠 둔다
    fa_outline = {}
    for g, (ch, spec) in dot_glyph.items():
        if spec['shape'].startswith('fa:'):
            name = spec['shape'][3:]
            src_g = cmap.get(int(fa_names[name], 16)) if name in fa_names else None
            if not src_g:
                sys.exit('아이콘을 찾지 못함: %r' % spec['shape'])
            rec = DecomposingRecordingPen(font.getGlyphSet())
            font.getGlyphSet()[src_g].draw(rec)
            fa_outline[g] = (rec, font['hmtx'][src_g][0])

    for t in font['cmap'].tables:
        if t.isUnicode():
            t.cmap = dict(newmap) if t.format != 4 else {k: v for k, v in newmap.items() if k <= 0xFFFF}

    opts = subset.Options()
    opts.glyph_names = True
    opts.notdef_outline = True
    opts.layout_features = []
    opts.name_IDs = ['*']
    sub = subset.Subsetter(opts)
    sub.populate(unicodes=list(newmap.keys()))
    sub.subset(font)

    # 폭을 그림 이모지와 같게(1em) 맞추고 크기를 한글 글자 높이에 맞춘다(0.9배 · 가운데 정렬).
    #   Font Awesome 원래 폭은 0.75~1.25em 으로 제각각이라, 그대로 쓰면 이모지 자리에 들어갈 때 칸 폭이 달라지고
    #   「아이콘 + 글자」 목록에서 글자 시작 자리가 들쭉날쭉해진다. 폭이 같으면 바꾸기 전과 줄바꿈·칸 폭이 같다.
    upm = font['head'].unitsPerEm
    glyf, hmtx, gset = font['glyf'], font['hmtx'], font.getGlyphSet()
    cy = (font['hhea'].ascent + font['hhea'].descent) / 2.0
    for g in sorted(set(newmap.values())):
        if g in dot_glyph:
            glyf[g] = draw_shape(dot_glyph[g][1]['shape'], upm, cy, fa_outline.get(g))
            glyf[g].recalcBounds(glyf)
            hmtx[g] = (int(round(upm * DOT_ADVANCE)), glyf[g].xMin)
            continue
        rec = DecomposingRecordingPen(gset)
        gset[g].draw(rec)
        adv = hmtx[g][0]
        pen = TTGlyphPen(None)
        # (x - adv/2) * S + upm/2 , (y - cy) * S + cy
        rec.replay(TransformPen(pen, (SCALE, 0, 0, SCALE, upm / 2.0 - adv / 2.0 * SCALE, cy - cy * SCALE)))
        glyf[g] = pen.glyph()
        glyf[g].recalcBounds(glyf)
        hmtx[g] = (upm, glyf[g].xMin if glyf[g].numberOfContours else 0)

    # 변형 선택자(U+FE0F) 뒤따르는 글자도 같은 글리프로 — 없으면 크롬이 색 이모지 글꼴로 넘긴다(실측)
    uvs = CmapSubtable.newSubtable(14)
    uvs.platformID, uvs.platEncID, uvs.language, uvs.cmap = 0, 5, 0, {}
    uvs.uvsDict = {0xFE0F: [(cp, None) for cp in sorted(newmap)]}
    font['cmap'].tables.append(uvs)

    # 색 점의 색 — 글꼴 안의 색 표(COLR 0판 · CPAL). 색 표를 못 읽는 브라우저에서는 그 자리 글자색의 단색 점으로 보인다.
    dot_table = {}
    if dot_glyph:
        palette, layers = [], {}
        for g, (ch, spec) in sorted(dot_glyph.items(), key=lambda kv: ord(kv[1][0][0])):
            hexc = resolve_color(spec['color'], tokens)
            if hexc not in palette:
                palette.append(hexc)
            layers[g] = [(g, palette.index(hexc))]
            dot_table['%X' % ord(ch[0])] = {'shape': spec['shape'], 'color': spec['color'], 'hex': hexc}
        font['CPAL'] = buildCPAL([[(int(h[1:3], 16) / 255.0, int(h[3:5], 16) / 255.0, int(h[5:7], 16) / 255.0, 1.0) for h in palette]])
        font['COLR'] = buildCOLR(layers, version=0)

    for rec in font['name'].names:
        if rec.nameID in (1, 4, 6, 16):
            rec.string = 'RwIcons'
    font['name'].setName('Derived from Font Awesome Free 6.4.0 Solid (fontawesome.com). Renamed subset; emoji code points mapped to icons.', 10, 3, 1, 0x409)
    font['name'].setName('SIL Open Font License 1.1', 13, 3, 1, 0x409)
    font['name'].setName('https://openfontlicense.org', 14, 3, 1, 0x409)

    os.makedirs(OUT_DIR, exist_ok=True)
    out = os.path.join(OUT_DIR, 'rw-icons.v%d.woff2' % version)
    font.flavor = 'woff2'
    font.save(out)
    sha = hashlib.sha256(open(out, 'rb').read()).hexdigest()
    table = {
        'version': version,
        'file': 'fonts/rw-icons.v%d.woff2' % version,
        'sha256': sha,
        'source': 'Font Awesome Free 6.4.0 Solid (SIL OFL 1.1) — scripts/icon-font/build.py',
        'icons': {('%X' % ord(ch[0])): name for ch, name in sorted(icons.items(), key=lambda kv: ord(kv[0][0]))},
        'dots': dot_table,
        'keepColor': src['keepColor'],
    }
    json.dump(table, open(os.path.join(OUT_DIR, 'rw-icons.map.json'), 'w', encoding='utf8'), ensure_ascii=False, indent=1)
    print('glyphs', len(font.getGlyphOrder()), 'mapped', len(newmap), 'dots', len(dot_table), 'bytes', os.path.getsize(out), 'sha256', sha[:16])


if __name__ == '__main__':
    main()
