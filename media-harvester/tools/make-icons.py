#!/usr/bin/env python3
"""
生成扩展图标（纯标准库，无需 Pillow）。
形状：紫蓝渐变圆角方块 + 白色下载箭头，4x4 超采样抗锯齿。

用法：python tools/make-icons.py
输出：icons/icon16.png icon32.png icon48.png icon128.png
"""
import os
import struct
import zlib

SS = 4  # 超采样倍数
OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "icons")

C1 = (79, 70, 229)    # indigo-600
C2 = (139, 92, 246)   # violet-500


def in_round_rect(x, y, r):
    """圆角方块（覆盖整个 0..1 画布）"""
    cx = min(max(x, r), 1 - r)
    cy = min(max(y, r), 1 - r)
    if x <= r and y <= r:
        return (x - r) ** 2 + (y - r) ** 2 <= r * r
    if x >= 1 - r and y <= r:
        return (x - (1 - r)) ** 2 + (y - r) ** 2 <= r * r
    if x <= r and y >= 1 - r:
        return (x - r) ** 2 + (y - (1 - r)) ** 2 <= r * r
    if x >= 1 - r and y >= 1 - r:
        return (x - (1 - r)) ** 2 + (y - (1 - r)) ** 2 <= r * r
    return True


def in_arrow(x, y):
    # 竖杆
    if 0.22 <= y <= 0.50 and abs(x - 0.5) <= 0.058:
        return True
    # 箭头三角
    if 0.42 <= y <= 0.685:
        half = 0.215 * (0.685 - y) / (0.685 - 0.42)
        if abs(x - 0.5) <= half:
            return True
    # 底部托盘
    if 0.755 <= y <= 0.818 and 0.275 <= x <= 0.725:
        return True
    return False


def gradient(x, y):
    t = max(0.0, min(1.0, (x + y) / 2))
    return tuple(round(a + (b - a) * t) for a, b in zip(C1, C2))


def render(size):
    rows = []
    n = SS * SS
    for py in range(size):
        row = bytearray()
        for px in range(size):
            r = g = b = 0
            hits = 0
            for sy in range(SS):
                for sx in range(SS):
                    fx = (px + (sx + 0.5) / SS) / size
                    fy = (py + (sy + 0.5) / SS) / size
                    if not in_round_rect(fx, fy, 0.235):
                        continue
                    if in_arrow(fx, fy):
                        cr, cg, cb = 255, 255, 255
                    else:
                        cr, cg, cb = gradient(fx, fy)
                    r += cr
                    g += cg
                    b += cb
                    hits += 1
            if hits == 0:
                row += b"\x00\x00\x00\x00"
            else:
                row += bytes(
                    (
                        round(r / hits),
                        round(g / hits),
                        round(b / hits),
                        round(255 * hits / n),
                    )
                )
        rows.append(bytes(row))
    return rows


def write_png(path, size, rows):
    raw = b"".join(b"\x00" + row for row in rows)

    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as f:
        f.write(png)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in (16, 32, 48, 128):
        path = os.path.join(OUT_DIR, f"icon{size}.png")
        write_png(path, size, render(size))
        print("written", path)


if __name__ == "__main__":
    main()
