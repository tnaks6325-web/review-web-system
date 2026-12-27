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
★ 색이 뜻인 이모지(빨강·초록 점, 은행 색 네모)와 장식·표정 이모지는 넣지 않는다(map.json 의 keepColor · 결정 536).
★ 변형 선택자(U+FE0F — 「색 이모지로 그려라」는 표시)는 cmap 14번 표로 받는다. 이게 없으면 크롬이 ✏️ 를 색 이모지로 그린다.
"""
import hashlib
import json
import os
import sys

from fontTools import subset
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
OUT_DIR = os.path.join(ROOT, 'frontend', 'fonts')
SCALE = 0.9   # 아이콘 크기(글자 크기 대비). 1.0 이면 12px 글자 옆에서 아이콘이 글자보다 커 보인다


def main():
    if len(sys.argv) < 2:
        sys.exit('usage: build.py <fa-solid-900.ttf>')
    src = json.load(open(os.path.join(HERE, 'map.json'), encoding='utf8'))
    version = int(src['version'])
    icons = src['icons']           # { "이모지": "font-awesome 아이콘 이름" }
    fa_names = src['faCodepoints']  # { "아이콘 이름": "f071" } — Font Awesome 6.4.0 의 코드포인트(고정)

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
        'keepColor': src['keepColor'],
    }
    json.dump(table, open(os.path.join(OUT_DIR, 'rw-icons.map.json'), 'w', encoding='utf8'), ensure_ascii=False, indent=1)
    print('glyphs', len(font.getGlyphOrder()), 'mapped', len(newmap), 'bytes', os.path.getsize(out), 'sha256', sha[:16])


if __name__ == '__main__':
    main()
