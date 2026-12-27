#!/usr/bin/env python3
"""Generate avatar.png: abstract geometric mark, no text.

A long-call payoff curve (flat, then rising) drawn over faint candlestick
bars on a deep navy field — the bot in one picture: bounded downside,
open upside, boring on purpose.
"""

import os

from PIL import Image, ImageDraw

SIZE = 512
OUT = os.path.join(os.path.dirname(__file__), "..", "avatar.png")

BG = (13, 22, 43)        # deep navy
GRID = (32, 48, 82)      # faint grid
BAR_UP = (38, 92, 84)    # muted teal candles
BAR_DOWN = (96, 52, 66)  # muted plum candles
CURVE = (240, 185, 84)   # amber payoff line
DOT = (245, 240, 225)    # warm white marker


def main() -> None:
    img = Image.new("RGB", (SIZE, SIZE), BG)
    d = ImageDraw.Draw(img, "RGBA")

    # Faint grid.
    for i in range(1, 8):
        p = i * SIZE // 8
        d.line([(p, 0), (p, SIZE)], fill=GRID, width=1)
        d.line([(0, p), (SIZE, p)], fill=GRID, width=1)

    # Candlestick bars with a gentle random-walk feel (fixed values, so
    # the avatar is reproducible byte-for-byte in spirit).
    closes = [300, 322, 308, 336, 352, 338, 368, 392, 378, 414]
    bar_w = 26
    gap = (SIZE - 80) // len(closes)
    for i, close in enumerate(closes):
        x = 40 + i * gap + gap // 2
        open_ = closes[i - 1] if i else close - 14
        top, bottom = SIZE - max(close, open_), SIZE - min(close, open_)
        color = BAR_UP if close >= open_ else BAR_DOWN
        d.line([(x, top - 16), (x, bottom + 16)], fill=color, width=4)
        d.rectangle([x - bar_w // 2, top, x + bar_w // 2, bottom], fill=color)

    # Long-call payoff: flat at premium level, then a rising diagonal.
    kink_x, flat_y = 300, 356
    pts = [(56, flat_y), (kink_x, flat_y), (456, 120)]
    d.line(pts, fill=CURVE, width=14, joint="curve")
    for x, y in pts:
        d.ellipse([x - 7, y - 7, x + 7, y + 7], fill=CURVE)
    # Strike marker at the kink.
    d.ellipse([kink_x - 13, flat_y - 13, kink_x + 13, flat_y + 13],
              outline=DOT, width=5)

    # Soft vignette ring to keep it readable at small sizes.
    for r in range(248, 256):
        d.ellipse([256 - r, 256 - r, 256 + r, 256 + r],
                  outline=(0, 0, 0, 28), width=2)

    img.save(OUT, optimize=True)
    print(f"wrote {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()
