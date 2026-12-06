"""Make two tiny video files (uncompressed AVI) for the live reuse check.

No external tools are needed: an AVI of uncompressed frames is simple enough
to lay out here, and mpv plays it like any other video.  The two differ in
size and colour so a screenshot or a probe can tell them apart.
"""

from __future__ import annotations

import os
import struct

FPS = 12
SECONDS = 2.0


def _chunk(tag: str, payload: bytes) -> bytes:
    return tag.encode("ascii") + struct.pack("<I", len(payload)) + payload


def _list(kind: str, payload: bytes) -> bytes:
    return b"LIST" + struct.pack("<I", len(payload) + 4) + kind.encode("ascii") + payload


def _frame(width: int, height: int, rgb) -> bytes:
    """One bottom-up 24-bit BGR frame, as an uncompressed AVI wants it."""
    row = bytes((rgb[2], rgb[1], rgb[0])) * width
    return row * height


def write_avi(path: str, width: int, height: int, rgb, seconds: float = SECONDS,
              fps: int = FPS) -> None:
    frames = max(2, int(seconds * fps))
    frame = _frame(width, height, rgb)
    size = len(frame)

    avih = struct.pack("<IIIIIIIIII4I", int(1_000_000 / fps), size * fps, 0,
                       0x10, frames, 0, 1, size, width, height, 0, 0, 0, 0)
    strh = (b"vids" + b"DIB " + struct.pack("<IHHIIIIIIII", 0, 0, 0, 0,
                                             1, fps, 0, frames, size, 0xFFFFFFFF, 0)
            + struct.pack("<hhhh", 0, 0, width, height))
    strf = struct.pack("<IiiHHIIiiII", 40, width, height, 1, 24, 0, size, 0, 0, 0, 0)
    hdrl = _list("hdrl", _chunk("avih", avih) + _list("strl", _chunk("strh", strh) + _chunk("strf", strf)))

    movi = b""
    offsets = []
    for _ in range(frames):
        offsets.append(len(movi) + 4)          # chunk id, from the start of "movi"
        movi += _chunk("00db", frame)
    movi_list = _list("movi", movi)

    idx = b"".join(struct.pack("<4sIII", b"00db", 0x10, off, size) for off in offsets)
    body = hdrl + movi_list + _chunk("idx1", idx)
    with open(path, "wb") as f:
        f.write(b"RIFF" + struct.pack("<I", len(body) + 4) + b"AVI " + body)


def make_samples(folder: str) -> tuple[str, str]:
    os.makedirs(folder, exist_ok=True)
    a = os.path.join(folder, "a.avi")
    b = os.path.join(folder, "b.avi")
    write_avi(a, 96, 54, (200, 40, 40))       # landscape, red
    write_avi(b, 54, 96, (40, 120, 220))      # portrait, blue
    return a, b


if __name__ == "__main__":
    import sys
    out = sys.argv[1] if len(sys.argv) > 1 else "../scratch/videos"
    a, b = make_samples(out)
    print(a)
    print(b)
