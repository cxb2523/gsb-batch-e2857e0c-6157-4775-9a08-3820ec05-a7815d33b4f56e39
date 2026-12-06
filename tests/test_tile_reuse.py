"""Reusing a stopped tile for a new file must be a clean handover.

Two layers:

* ``test_live_reuse_check`` runs the end-to-end check in a child process
  (``tests/live_reuse_check.py``) with a real libmpv player and two tiny
  videos it makes itself, so a leftover pause / volume / mute / loop / crop
  on a reused tile fails the suite.  It runs the checks in their own process
  because libmpv's shutdown can take an interpreter down on some Windows
  builds while it exits, after every check has already passed.
* The rest of the tests need no libmpv: they check the reset is queued
  before the load, that a late answer about the last file cannot touch the
  new one, and that the sound rules keep a hand-adjusted video audible.
"""

from __future__ import annotations

import os
import subprocess
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)

from polyreel import mpvlib  # noqa: E402

HAVE_MPV = mpvlib.LOAD_ERROR is None


def test_live_reuse_check():
    """End to end with a real player: play, pause, quieten, crop, end, reuse."""
    if not HAVE_MPV:
        pytest.skip(f"libmpv not available: {mpvlib.LOAD_ERROR}")
    env = dict(os.environ, QT_QPA_PLATFORM="offscreen")
    proc = subprocess.run(
        [sys.executable, os.path.join(HERE, "live_reuse_check.py"), "--polyreel", REPO],
        env=env, capture_output=True, text=True, timeout=180)
    print(proc.stdout)
    print(proc.stderr, file=sys.stderr)
    assert proc.returncode == 0, "reuse was not a clean handover:\n" + proc.stdout


class _FakePlayer:
    """Records commands in the order they are handed over."""

    def __init__(self):
        self.commands = []

    def command_async(self, name, *args, callback=None, **kwargs):
        self.commands.append((name,) + args)


_QUIET: list = []


@pytest.fixture(autouse=True)
def qt_app():
    """A QApplication must exist before any widget is made."""
    from PySide6.QtWidgets import QApplication
    return QApplication.instance() or QApplication([])


@pytest.fixture(autouse=True)
def _quiet_tiles():
    """Every tile a test makes is closed at the end of it."""
    yield
    for tile in _QUIET:
        tile._retired = True             # what retire() sets: no more commands
        tile.item = None
        tile._active = False
        tile.deleteLater()
    _QUIET.clear()


def _bare_tile(monkeypatch):
    """A tile with its bookkeeping in place but no native window and no
    libmpv player, so the handover logic can be checked on its own.

    ``VideoTile``'s window is what heavy Qt teardown trips over under the
    tests' headless platform; this keeps the real class (and its signals)
    and only skips the window and the player, which a recording player
    stands in for."""
    import threading
    from PySide6.QtWidgets import QWidget
    from polyreel.tile import VideoTile

    class _Tile(VideoTile):
        def __init__(self):
            QWidget.__init__(self)
            self.num = 1
            self.item = None
            self._active = self._eof_ready = self._retired = False
            self._entry = self._prev_entry = 0
            self._hwdec = "auto-safe"
            self._muted, self._paused = True, False
            self.zoom = 1.0
            self.user_muted = self.keep_sound = False
            self._anim = None
            self._state = {"time-pos": 0.0, "duration": 0.0, "volume": 100.0,
                           "frame-drop-count": 0, "decoder-frame-drop-count": 0,
                           "container-fps": None}
            self._file = 0
            self._poll_sent, self._poll_out, self.polled_at = 0.0, False, 0.0
            self._load_sent, self._stop_sent = 0.0, 0.0
            self._media_logged = True
            self.player = _FakePlayer()
            self._pending, self._retry_due = [], False
            self._stops_sent = self._stops_done = 0
            self._started = threading.Event()
            self._started.set()          # as if the player had come up

    tile = _Tile()
    _QUIET.append(tile)
    return tile


class _Item:
    def __init__(self, path="/v/a.mp4"):
        self.path, self.duration = path, 10.0


def test_reset_is_queued_before_the_load(monkeypatch):
    tile = _bare_tile(monkeypatch)
    # Leave it looking like the last file was paused, quietened and cropped.
    tile._paused = True
    tile._muted = False
    tile._state["volume"] = 23.0
    tile.zoom = 1.6
    tile.keep_sound = True
    tile.user_muted = False

    tile.load(_Item())
    names = [c[0] for c in tile.player.commands]
    assert names[-1] == "loadfile", "the load must be the last thing asked for"
    # A stop clears a file left paused at its end (mpv ignores "pause no"
    # while that state lasts), and it comes first...
    assert tile.player.commands[0] == ("stop",)
    # ...then every part of the reset, all of it ahead of the load.
    reset = tile.player.commands[:-1]
    got = {(c[0], c[1], c[2]) for c in reset if c[0] == "set"}
    assert ("set", "pause", "no") in got
    assert ("set", "mute", "yes") in got
    assert ("set", "volume", "100") in got
    assert ("set", "video-zoom", "0.0000") in got
    assert ("set", "loop-file", "no") in got
    # And the flags a reused tile would otherwise carry over are cleared.
    assert tile._paused is False and tile.keep_sound is False and tile.user_muted is False
    assert tile.zoom == 1.0


def test_a_late_poll_answer_about_the_last_file_is_ignored(monkeypatch):
    if mpvlib.mpv is None:
        pytest.skip("needs python-mpv (mpv.EventOverflowError)")
    tile = _bare_tile(monkeypatch)
    tile.load(_Item("/v/a.mp4"))
    old_file = tile._file
    tile._state["time-pos"] = 0.0
    # The answer comes back for the file that was stopped, after the new
    # load: it must not move the new file's position.
    tile._on_poll(old_file - 1, None, "7.500000 0 0")
    assert tile._state["time-pos"] == 0.0
    tile._on_poll(old_file, None, "0.200000 0 0")
    assert tile._state["time-pos"] == pytest.approx(0.2)


def test_eof_left_over_from_the_last_file_does_not_finish_the_new_one(monkeypatch):
    tile = _bare_tile(monkeypatch)
    seen = []
    tile.finished.connect(seen.append)
    tile.load(_Item("/v/b.mp4"))
    tile._eof_ready = False            # the new file hasn't loaded yet
    tile._on_eof("eof-reached", True)  # a late report from the old file
    assert seen == [] and tile._active is False
    tile._active = True                # the new file is under way
    tile._eof_ready = True
    tile._on_eof("eof-reached", True)
    assert seen == [tile]


def test_a_retired_tile_takes_no_more_commands(monkeypatch):
    tile = _bare_tile(monkeypatch)
    calls = []
    tile._retired = True                 # what retire() sets
    tile._pending.clear()
    tile.poll()
    tile.seek(3.0)
    tile._command("set", "volume", "50", callback=lambda e, r: calls.append((e, r)))
    assert tile._pending == []           # nothing queued for a player that is gone
    assert calls == [(None, None)]       # the callback still gets an answer


def test_release_clears_the_hand_set_sound_state_before_pooling(monkeypatch):
    """A tile sent back to the pool must not carry the last file's hand-set
    volume / unmute into whatever plays next."""
    from types import SimpleNamespace
    from polyreel.app import MainWindow

    tile = _bare_tile(monkeypatch)
    tile.keep_sound = True
    tile.user_muted = False
    win = SimpleNamespace(pool=[])
    MainWindow._release(win, tile)
    assert win.pool == [tile]
    assert tile.keep_sound is False and tile.user_muted is True
    assert tile.item is None and tile._active is False


def test_sound_mode_is_applied_after_the_clean_start(monkeypatch):
    """The sound mode decides how a new video begins, so the app sets it
    after ``load`` has cleared the last file's state (not before)."""
    from types import SimpleNamespace
    from polyreel.app import MainWindow

    tile = _bare_tile(monkeypatch)
    seen = []
    real_load = tile.load
    tile.load = lambda item, **kw: (seen.append(("load", tile.user_muted)), real_load(item, **kw))
    real_pause = tile.set_paused
    tile.set_paused = lambda p: (seen.append(("pause", p)), real_pause(p))

    it = _Item()
    it.id, it.resume_pos = 1, 0.0
    win = SimpleNamespace(
        tiles={1: tile}, _to_load=[(tile, it)], _loading=[], _load_timer=_NoTimer(),
        settings=SimpleNamespace(sound="hover", hwdec="auto-safe"),
        paused_all=False, bench=None, focus_tile=None, _results_open=False,
        last_double_click=0.0)
    MainWindow._load_next(win)
    assert seen[0][0] == "load"          # ...and the mode is set after it
    assert tile.user_muted is False      # "hover" does not start muted
    assert seen[-1] == ("pause", False)


class _NoTimer:
    def start(self): pass
    def stop(self): pass


def test_hand_set_volume_and_unmute_are_heard_outside_the_hovered_video():
    """The sound modes' existing rule, checked against the real
    ``MainWindow._apply_sound``: a video whose volume was changed (or that
    was unmuted) by hand keeps playing aloud when it isn't hovered, and a
    hand mute always wins."""
    from types import SimpleNamespace
    from polyreel.app import MainWindow

    class _T:
        def __init__(self, user_muted, keep_sound):
            self.user_muted, self.keep_sound = user_muted, keep_sound
            self.muted = None

        def set_muted(self, muted):
            self.muted = muted

    def apply(mode, tiles, hovered=None, focused=None):
        win = SimpleNamespace(settings=SimpleNamespace(sound=mode),
                              focus_tile=focused, tiles={id(t): t for t in tiles})
        MainWindow._apply_sound(win, hovered)
        return {id(t): not t.muted for t in tiles}   # audible?

    hovered = _T(False, False)
    adjusted = _T(False, True)           # volume set by hand: heard unhovered
    untouched = _T(False, False)         # left alone: silent until hovered
    muted = _T(True, False)              # muted by hand: always silent
    tiles = [hovered, adjusted, untouched, muted]

    out = apply("hover", tiles, hovered=hovered)
    assert out[id(hovered)] is True
    assert out[id(adjusted)] is True
    assert out[id(untouched)] is False
    assert out[id(muted)] is False

    # Focus counts as the target too, so a focused video is heard.
    out = apply("hover", [untouched, adjusted], focused=untouched)
    assert out[id(untouched)] is True and out[id(adjusted)] is True

    # In the other modes the hand-set volume stays audible, and a hand mute
    # still wins.
    for mode in ("all", "silent"):
        out = apply(mode, [adjusted, muted])
        assert out[id(adjusted)] is True
        assert out[id(muted)] is False
