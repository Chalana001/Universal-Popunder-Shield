#!/usr/bin/env python3
"""
make_icons.py
Generate the extension's PNG icons using ONLY the Python standard library
(zlib + struct). Draws a purple shield with a white check-slash mark on a
transparent background at 16/32/48/128 px.

Run:  python make_icons.py
"""
import struct
import zlib


def _chunk(tag, data):
    return (struct.pack(">I", len(data)) + tag + data +
            struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))


def write_png(path, size, pixels):
    """pixels: list of rows; each row is list of (r,g,b,a) tuples."""
    raw = bytearray()
    for row in pixels:
        raw.append(0)  # filter type 0 (None) per scanline
        for (r, g, b, a) in row:
            raw += bytes((r, g, b, a))
    compressed = zlib.compress(bytes(raw), 9)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # RGBA, 8-bit
    png = (b"\x89PNG\r\n\x1a\n" +
           _chunk(b"IHDR", ihdr) +
           _chunk(b"IDAT", compressed) +
           _chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)


def in_shield(x, y, size):
    """Return True if (x,y) is inside a simple shield silhouette."""
    cx = size / 2.0
    nx = (x - cx) / (size * 0.42)          # normalized -1..1 horizontally
    top = size * 0.10
    ny = (y - top) / (size * 0.82)         # 0 at top .. 1 at bottom
    if ny < 0 or ny > 1:
        return False
    # Width tapers from full at top to a point at the bottom.
    if ny < 0.55:
        half = 1.0
    else:
        half = 1.0 - (ny - 0.55) / 0.45
    return abs(nx) <= half


def in_check(x, y, size):
    """A bold check mark stroke inside the shield (drawn in white)."""
    s = size
    # Two line segments forming a check: (0.30,0.52)->(0.45,0.66)->(0.72,0.34)
    pts = [(0.30, 0.52, 0.45, 0.66), (0.45, 0.66, 0.72, 0.34)]
    thick = max(1.0, s * 0.10)
    px, py = x + 0.5, y + 0.5
    for (x1, y1, x2, y2) in pts:
        ax, ay = x1 * s, y1 * s
        bx, by = x2 * s, y2 * s
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        if L2 == 0:
            continue
        t = ((px - ax) * dx + (py - ay) * dy) / L2
        t = max(0.0, min(1.0, t))
        projx, projy = ax + t * dx, ay + t * dy
        dist = ((px - projx) ** 2 + (py - projy) ** 2) ** 0.5
        if dist <= thick / 2.0:
            return True
    return False


PURPLE = (124, 58, 237, 255)
PURPLE_DARK = (91, 33, 182, 255)
WHITE = (255, 255, 255, 255)
CLEAR = (0, 0, 0, 0)


def build(size):
    rows = []
    for y in range(size):
        row = []
        for x in range(size):
            if in_shield(x, y, size):
                if in_check(x, y, size):
                    row.append(WHITE)
                else:
                    # subtle vertical gradient
                    frac = y / size
                    r = int(PURPLE[0] * (1 - frac) + PURPLE_DARK[0] * frac)
                    g = int(PURPLE[1] * (1 - frac) + PURPLE_DARK[1] * frac)
                    b = int(PURPLE[2] * (1 - frac) + PURPLE_DARK[2] * frac)
                    row.append((r, g, b, 255))
            else:
                row.append(CLEAR)
        rows.append(row)
    return rows


def main():
    for size in (16, 32, 48, 128):
        write_png(f"icon{size}.png", size, build(size))
        print(f"wrote icon{size}.png")


if __name__ == "__main__":
    main()
