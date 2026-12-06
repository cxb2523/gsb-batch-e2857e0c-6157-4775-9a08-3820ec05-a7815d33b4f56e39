"""Live check through the real MainWindow: a finished tile goes back to the
pool and the next video picks it up, which must start clean.

Run it on its own (it needs libmpv):

    python -m tests.live_app_reuse [--polyreel <dir holding polyreel/ package>]

It drives the real window's own code paths (schedule-free: it calls the
private steps directly with a fake benchmark/plan so the test is quick and
deterministic), then reads the state back from each tile's mpv player.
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


def _wait(app, cond, timeout=20.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        app.processEvents()
        if cond():
            return True
        time.sleep(0.01)
    return False


def main(polyreel_dir: str) -> int:
    sys.path.insert(0, polyreel_dir)
    os.environ.setdefault("POLYREEL_VO", "null")
    os.environ.setdefault("POLYREEL_AO", "null")
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

    from PySide6.QtWidgets import QApplication
    from polyreel import layout as L
    from polyreel.app import MainWindow
    from polyreel.playlist import Item
    from make_sample_videos import make_samples

    here = os.path.join(REPO, "tests")
    sys.path.insert(0, here)          # for make_sample_videos
    scratch = tempfile.mkdtemp(prefix="polyreel-app-")
    a, b = make_samples(scratch)

    app = QApplication.instance() or QApplication([])
    win = MainWindow([])
    win.settings.sound = "silent"
    win.settings.max_streams = 2
    win.settings.benchmark_asked = True       # no benchmark on the first videos

    failures: list[str] = []

    def check(name, ok, detail=""):
        print(("  ok   " if ok else "  FAIL ") + name + (f"  ({detail})" if detail else ""))
        if not ok:
            failures.append(name)

    def make_item(path):
        it = Item(path)
        it.aspect, it.duration, it.probed = 16 / 9, 2.0, True
        return it

    def planned(*items):
        """What _apply_plan would receive from a scheduling pass."""
        lay = L.solve([(it.id, 16 / 9) for it in items], *win.stage_size(),
                      effort=0, crop=0.0)
        return type("P", (), {"start": [], "demote": [], "layout": lay, "more": False})()

    print("1. two videos on the wall, the first left paused/quiet/cropped")
    first, second = make_item(a), make_item(b)
    win.pl.add([a, b])
    items = win.pl.queued[:]                  # (already created by add())
    win.pl.queued = []
    win.pl.playing = items[:1]
    win.pl.queued = items[1:]
    tile1 = win._acquire()
    win.tiles[items[0].id] = tile1
    tile1.user_muted = True
    tile1.load(items[0])
    win._loading.append(tile1)
    if not _wait(app, lambda: tile1.is_playing):
        print("FAIL: the first video never loaded")
        return 1
    _wait(app, lambda: (tile1.poll(), tile1.position() > 0.2)[1], 15)
    tile1.set_paused(True)
    tile1.set_volume(27)
    tile1.set_zoom(1.7)
    tile1.keep_sound = True
    _pump(app, 0.3)

    print("2. it ends; its tile goes back to the pool")
    win._tile_finished(tile1)
    check("the tile is in the pool", tile1 in win.pool, f"pool={len(win.pool)}")
    check("the pool cleared its sound state",
          tile1.keep_sound is False and tile1.user_muted is True)

    print("3. the next video takes that same tile from the pool")
    win.pl.queued.insert(0, items[1]) if items[1] not in win.pl.queued else None
    win.pl.playing.append(items[1])
    if items[1] in win.pl.queued:
        win.pl.queued.remove(items[1])
    reused = win._acquire()
    check("the pool handed back the same player", reused is tile1)
    win.tiles[items[1].id] = reused
    reused.load(items[1])                     # as _load_next does
    reused.user_muted = win.settings.sound == "silent"
    reused.set_paused(win.paused_all)
    if not _wait(app, lambda: reused.is_playing):
        print("FAIL: the reused tile never loaded the second video")
        return 1
    _wait(app, lambda: (reused.poll(), reused.position() > 0.0)[1], 15)

    p = reused.player
    check("not paused", p.pause is False, f"pause={p.pause}")
    check("default volume", abs(p.volume - 100) < 0.5, f"volume={p.volume}")
    check("no crop", abs(p.video_zoom) < 1e-3, f"video-zoom={p.video_zoom}")
    check("it is the second video", reused.item is items[1])
    check("no hand-set sound state", reused.keep_sound is False)

    print()
    if failures:
        print(f"RESULT: FAIL ({len(failures)}): " + ", ".join(failures))
        return 1
    print("RESULT: PASS")
    return 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--polyreel", default=REPO)
    args = ap.parse_args()
    code = main(args.polyreel)
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)          # libmpv teardown can crash some Windows builds
