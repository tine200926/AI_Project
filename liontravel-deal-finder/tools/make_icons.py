"""Draw the toolbar icons (a plane over a calendar with a check) with Pillow.

    python3 tools/make_icons.py
"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(__file__), '..', 'icons')
S = 1024


def draw():
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([40, 40, S - 40, S - 40], radius=230, fill=(75, 91, 220, 255))
    white = (255, 255, 255, 255)
    # Calendar page.
    d.rounded_rectangle([200, 300, 824, 850], radius=70, fill=white)
    d.rectangle([200, 300, 824, 430], fill=(220, 225, 255, 255))
    d.rounded_rectangle([200, 300, 824, 430], radius=70, outline=white, width=0)
    for x in (340, 684):
        d.rounded_rectangle([x - 30, 220, x + 30, 380], radius=30, fill=white)
    # Green check = the deal date.
    g = (26, 158, 85, 255)
    d.line([(330, 640), (460, 760), (700, 500)], fill=g, width=90, joint='curve')
    return img


def main():
    os.makedirs(OUT, exist_ok=True)
    big = draw()
    for size in (16, 32, 48, 128):
        big.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, f'icon{size}.png'))
    print('icons written to', os.path.abspath(OUT))


if __name__ == '__main__':
    main()
