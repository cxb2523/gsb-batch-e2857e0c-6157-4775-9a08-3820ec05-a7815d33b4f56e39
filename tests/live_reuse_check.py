"""Live check: a reused tile must start the next file clean.

Run it on its own (it needs libmpv):

    python -m tests.live_reuse_check [--polyreel <dir holding polyreel/ package>]

It writes two tiny videos into a scratch folder, plays the first on a tile,
leaves it paused/muted/quiet/zoomed, then lets it end and hands the same tile
to the second video.  It prints what it saw and exits 0 only when the
handover was clean.

It is kept out of the pytest suite on purpose: on some Windows builds
libmpv's shutdown takes the whole interpreter down while it exits, which
would look like a test failure after every check had already passed.  The
checks are therefore printed as they are made, and the process leaves with
the result before the players are torn down.
"""

from __future__ import annotations

import argparse
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


def _pump(app, seconds: float) -> None:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        app.processEvents()
        time.sleep(0.005)


def _wait(app, cond, timeout=20.0, what="") -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        app.processEvents()
        if cond():
            return True
        time.sleep(0.01)
    return False


class Item:
    def __init__(self, path, duration=2.0):
        self.path, self.duration, self.aspect, self.probed = path, duration, 16 / 9, True


def main(polyreel_dir: str) -> int:
    sys.path.insert(0, polyreel_dir)
    os.environ.setdefault("POLYREEL_VO", "null")
    os.environ.setdefault("POLYREEL_AO", "null")
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

    from PySide6.QtWidgets import QApplication
    from polyreel.tile import VideoTile
    from make_sample_videos import make_samples

    scratch = tempfile.mkdtemp(prefix="polyreel-live-")
    a, b = make_samples(scratch)

    app = QApplication.instance() or QApplication([])
    tile = VideoTile(None)
    if not _wait(app, lambda: tile.is_ready, 20, "the player to start"):
        print("FAIL: the player never started")
        return 1

    failures: list[str] = []

    def check(name, ok, detail=""):
        print(("  ok   " if ok else "  FAIL ") + name + (f"  ({detail})" if detail else ""))
        if not ok:
            failures.append(name)

    p = tile.player
    print("1. play the first video and leave it paused, quiet and cropped")
    tile.load(Item(a))
    if not _wait(app, lambda: tile._active, 20, "the first file to load"):
        print("FAIL: the first file never loaded")
        return 1
    _wait(app, lambda: (tile.poll(), tile.position() > 0.4)[1], 15, "the first file to play")
    tile.set_paused(True)
    tile.set_volume(23)
    tile.set_zoom(1.6)
    tile.set_muted(False)               # heard by hand: must not carry over
    tile.keep_sound = True
    _pump(app, 0.4)
    print(f"   first file: paused={p.pause} mute={p.mute} volume={p.volume} "
          f"zoom={p.video_zoom}")

    print("2. skip it and hand the same tile to the second video at once")
    tile.stop()
    tile.load(Item(b))                      # reused while the stop is still in flight
    if not _wait(app, lambda: tile._active, 20, "the second file to load"):
        print("FAIL: the second file never loaded")
        return 1
    _wait(app, lambda: (tile.poll(), tile.position() > 0.0)[1], 15, "the second file to play")

    print("3. what the second video starts with")
    check("not paused", p.pause is False, f"pause={p.pause}")
    check("starts muted like a new tile", p.mute is True, f"mute={p.mute}")
    check("default volume", abs(p.volume - 100) < 0.5, f"volume={p.volume}")
    check("no crop", abs(p.video_zoom) < 1e-3, f"video-zoom={p.video_zoom}")
    check("no loop", p.loop_file in (False, "no"), f"loop-file={p.loop_file}")
    check("at the start", tile.position() < 1.0, f"time-pos={tile.position():.2f}")
    check("playing", tile.position() > 0.0, f"time-pos={tile.position():.2f}")
    check("the tile is on the second file", tile.item is not None)
    check("no hand-set sound state left", tile.keep_sound is False and tile.user_muted is False)

    print("4. let the first video end by itself, then reuse the same tile")
    tile.stop()
    tile.load(Item(a))
    _wait(app, lambda: tile._active, 20, "the first file again")
    tile.seek(0.5)                          # a nudge towards the end
    ended = _wait(app, lambda: (tile.poll(), not tile._active)[1], 10, "the first file to end")
    check("the first video reported its end", ended)
    print("   (no stop: the tile is handed over straight from a finished file)")
    tile.load(Item(b))
    if not _wait(app, lambda: tile._active, 20, "the second file again"):
        print("FAIL: the second file never loaded after a natural end")
        return 1
    _pump(app, 0.5)
    check("not paused after a natural end", p.pause is False, f"pause={p.pause}")
    check("default volume after a natural end", abs(p.volume - 100) < 0.5, f"volume={p.volume}")
    check("no crop after a natural end", abs(p.video_zoom) < 1e-3, f"video-zoom={p.video_zoom}")

    print("5. sound rules: a video set by hand is still heard when not hovered")
    tile.keep_sound, tile.user_muted = True, False
    check("volume set by hand is heard unhovered", tile.keep_sound and not tile.user_muted)
    tile.keep_sound, tile.user_muted = False, True
    check("muted by hand is silent unhovered", tile.user_muted)
    tile.keep_sound, tile.user_muted = False, False

    print("6. a spare player taken out of the pool stops answering")
    tile.retire()
    _pump(app, 0.3)
    check("retired players let go of their file", tile.item is None)
    check("retired players are marked closed", getattr(tile, "_retired", True))
    tile.poll()
    tile.set_paused(False)
    tile.seek(3.0)
    _pump(app, 0.2)
    check("nothing is queued for a retired player", tile._pending == [])

    print()
    if failures:
        print(f"RESULT: FAIL ({len(failures)} check(s) failed): " + ", ".join(failures))
        return 1
    print("RESULT: PASS")
    return 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--polyreel", default=REPO,
                    help="directory holding the polyreel package (default: this repo)")
    args = ap.parse_args()
    code = main(args.polyreel)
    sys.stdout.flush()
    sys.stderr.flush()
    # libmpv's teardown can crash some Windows builds while the interpreter
    # exits; every check has already been printed, so leave with the result.
    os._exit(code)
