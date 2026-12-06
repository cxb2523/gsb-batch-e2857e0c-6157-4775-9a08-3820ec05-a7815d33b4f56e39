"""One on-screen video: a native child window that libmpv renders into."""

from __future__ import annotations

import math
import os
import queue
import threading
import time

from PySide6.QtCore import QEasingCurve, QPropertyAnimation, QRect, Qt, QTimer, Signal
from PySide6.QtGui import QColor, QPalette
from PySide6.QtWidgets import QWidget

from .mpvlib import mpv
from .perf import Sample
from .profiler import PROFILER

ANIM_MS = 260
DEFAULT_VOLUME = 100
# Properties watched continuously; they change rarely.  Position and
# dropped-frame counts change with nearly every frame, and a Python callback
# per frame per video swamps a big wall, so those are asked for (``poll``).
WATCHED = ("duration", "volume", "container-fps")
POLL_TEXT = "${=time-pos} ${=frame-drop-count} ${=decoder-frame-drop-count}"
# For the performance log: how a file is actually being played.
MEDIA_TEXT = ("hwdec=${=hwdec-current} vo=${=current-vo} size=${=video-params/w}x${=video-params/h} "
              "fps=${=container-fps} codec=${=video-format} file=${=file-size} bytes")
_numbers = iter(range(1, 1 << 30))
# Starting a player (and its video output) can take a good fraction of a
# second, so players start on background threads, a few at a time.
_starting = threading.BoundedSemaphore(4)
# Spare players are shut down one at a time: tearing many down at once can
# stall drawing across the whole desktop for seconds.
_retiring: queue.Queue = queue.Queue()
_retirer: threading.Thread | None = None


def take_retiring() -> list:
    """Players still waiting to be shut down (for closing the app)."""
    out = []
    while True:
        try:
            out.append(_retiring.get_nowait())
        except queue.Empty:
            return out


def _retire_loop() -> None:
    while True:
        tile = _retiring.get()
        tile.shutdown()
        tile.retired.emit(tile)


class VideoTile(QWidget):
    # Signals are emitted from mpv's event thread; Qt queues them to the GUI thread.
    double_clicked = Signal(object)
    right_clicked = Signal(object)
    finished = Signal(object)
    failed = Signal(object, str)
    shape_changed = Signal(object, float)
    ready = Signal(object)          # the player has started
    retired = Signal(object)        # the player has been shut down
    _player_started = Signal()      # internal: from the starter thread

    def __init__(self, parent: QWidget, hwdec: str = "auto-safe") -> None:
        super().__init__(parent)
        self.setAttribute(Qt.WA_DontCreateNativeAncestors)
        self.setAttribute(Qt.WA_NativeWindow)
        pal = self.palette()
        pal.setColor(QPalette.Window, QColor("black"))
        self.setPalette(pal)
        self.setAutoFillBackground(True)
        self.setMouseTracking(True)
        # mpv can leave its video window hidden if the parent window isn't
        # visible yet when the player starts, so show the tile first
        # (as a 1x1 speck until the layout gives it a real place).
        self.setGeometry(0, 0, 1, 1)
        self.show()

        self.num = next(_numbers)   # for the performance log
        self.item = None
        self._active = False     # true once the current file has loaded
        self._entry = 0          # playlist entry of the file on screen (0 = none)
        self._prev_entry = 0     # entry of the file it replaced (late answers name it)
        self._eof_ready = False  # the current file has been seen not-at-its-end
        self._retired = False    # shut down for good: just ignore it
        self._hwdec = hwdec
        self._muted = True
        self._paused = False
        self.zoom = 1.0          # >1 enlarges the fitted video, cropping its edges
        self.user_muted = False  # muted with its own speaker button (or by the sound mode)
        self.keep_sound = False  # volume changed by hand: heard even when not hovered
        self._anim: QPropertyAnimation | None = None
        # Values the player reported, so the GUI never has to wait on a busy
        # player to read them.
        self._state = {"time-pos": 0.0, "duration": 0.0, "volume": 100.0,
                       "frame-drop-count": 0, "decoder-frame-drop-count": 0,
                       "container-fps": None}
        self._file = 0           # bumped per file, so late answers about the last one are ignored
        self._poll_sent = 0.0    # when the last poll went out
        self._poll_out = False   # a poll is waiting for its answer
        self.polled_at = 0.0     # when the last answer about this file arrived
        self._load_sent = 0.0    # for the performance log
        self._stop_sent = 0.0
        self._media_logged = True

        opts = dict(
            wid=str(int(self.winId())),
            hwdec=hwdec,
            keep_open="yes",          # hold the last frame; we notice eof-reached
            idle="yes",
            force_window="yes",
            mute="yes",
            osc="no",
            osd_level=0,
            input_default_bindings="no",
            input_vo_keyboard="no",    # let keyboard shortcuts reach the app
            cursor_autohide="no",
            ytdl="no",
            sub_auto="no",
            audio_display="no",
            # Read ahead a few seconds, in bigger and fewer reads, even from
            # "local" files: with many videos on one disk or network share
            # (mpv treats a share like a local disk), small reads as they go
            # mean constant seeking or round trips, and the videos stall
            # each other.
            stream_buffer_size="1MiB",
            cache="yes",
            cache_secs="10",
            demuxer_max_bytes="32MiB",
            demuxer_max_back_bytes="8MiB",
        )
        vo = os.environ.get("POLYREEL_VO")  # e.g. "x11" for headless testing
        if vo:
            opts["vo"] = vo
        ao = os.environ.get("POLYREEL_AO")  # e.g. "null" for headless testing
        if ao:
            opts["ao"] = ao
        self.player = None
        self._pending: list[tuple] = []   # commands waiting to be sent, in order
        self._retry_due = False
        # Stops asked for and stops carried out (each written by one thread).
        self._stops_sent = 0
        self._stops_done = 0
        self._started = threading.Event()
        self._player_started.connect(self._flush)
        threading.Thread(target=self._start_player, args=(opts,), daemon=True,
                         name="mpv-start").start()

    def _start_player(self, opts: dict) -> None:
        """Starter thread: create the player without holding up the GUI."""
        player = None
        t0 = time.monotonic()
        with _starting:
            waited = time.monotonic() - t0
            try:
                player = mpv.MPV(**opts)
                try:
                    player["drag-and-drop"] = "no"   # drops go to the app, not one tile
                except Exception:
                    pass
                for name in WATCHED:
                    player.observe_property(name, self._on_state)
                player.observe_property("eof-reached", self._on_eof)
                player.observe_property("video-params", self._on_video_params)
                player.register_event_callback(self._on_event)
                player.register_key_binding("MBTN_LEFT_DBL", self._on_double)
                player.register_key_binding("MBTN_RIGHT", self._on_right)
            except Exception as e:
                PROFILER.log("player", f"#{self.num} could not start: {e!r}")
                player = None
        if player is not None and PROFILER.enabled and PROFILER.note_once("libmpv"):
            try:
                PROFILER.log("player", f"libmpv {player.mpv_version}")
            except Exception:
                pass
        if player is not None:
            PROFILER.log("player", f"#{self.num} started in {time.monotonic() - t0:.2f}s "
                                   f"(waited {waited:.2f}s for its turn)")
        self.player = player
        self._started.set()
        self._player_started.emit()

    @property
    def is_ready(self) -> bool:
        return self._started.is_set()

    def _flush(self) -> None:
        """GUI thread: send what was asked of the player while it started."""
        if self.player is None:
            pending, self._pending = self._pending, []
            for _args, kwargs in pending:
                if kwargs.get("callback"):
                    kwargs["callback"](None, None)
            self._stops_done = self._stops_sent
            if self.item is not None:
                self.failed.emit(self, "player could not start")
        else:
            self._send_pending()
        self.ready.emit(self)

    def _send_pending(self) -> None:
        self._retry_due = False
        while self._pending:
            args, kwargs = self._pending[0]
            if not self._send(args, kwargs):
                self._retry_later()
                return
            self._pending.pop(0)

    def _retry_later(self) -> None:
        if not self._retry_due:
            PROFILER.log("player", f"#{self.num} message queue full; retrying {len(self._pending)} command(s)")
            self._retry_due = True
            QTimer.singleShot(100, self._send_pending)

    def _reset_for(self, start: float, loop: bool, hwdec: str | None) -> None:
        """Put the player back to how a brand-new file starts.

        A reused tile otherwise keeps the last video's pause, mute, volume,
        loop and crop, so the next file appears paused, silent or zoomed.
        The commands are queued in order and mpv runs them in order, so the
        reset always lands before the load that follows it."""
        # Clear the last file first.  A file that played to its end is held
        # paused at its last frame, and mpv ignores "pause no" until that is
        # cleared, which would leave the new file paused.  (Stopping an idle
        # player is harmless, and a stop already queued is simply repeated.)
        self._command("stop")
        self.set_paused(False)          # never start a new file held up
        self._set("pause", False)       # (...even if its flag already says so)
        self.set_muted(True)            # the sound mode's own state is applied again after
        self._set("mute", True)
        self.set_volume(DEFAULT_VOLUME)
        self.keep_sound = False         # a hand-set volume belonged to the last file
        self.user_muted = False         # ...and so did its own speaker button
        self.set_zoom_now(1.0)          # no crop from the last file's cell
        self._set("loop-file", "inf" if loop else "no")
        self._set("start", f"{start:.3f}" if start > 0 else "none")
        self._set("hwdec", hwdec or self._hwdec)
        self._state.update({"time-pos": 0.0, "volume": float(DEFAULT_VOLUME)})

    # -- mpv callbacks (event thread) ----------------------------------------
    def _on_event(self, event) -> None:
        name = event.event_id.value
        if name == mpv.MpvEventID.START_FILE:
            # The player has taken on the file we just loaded: its playlist
            # entry is now the one the events below are about, and any event
            # naming an older entry is about the file before it.
            entry = getattr(event.data, "playlist_entry_id", 0)
            if entry:
                self._entry = entry
        elif name == mpv.MpvEventID.FILE_LOADED:
            if self.item is None:
                return          # a load nobody is waiting for (e.g. from before a stop)
            self._active = True
            # From here the file can end; an "ended" report still queued for
            # the file before it has already been delivered by now.
            self._eof_ready = True
            if self._load_sent:
                PROFILER.log("player", f"#{self.num} loaded in {time.monotonic() - self._load_sent:.2f}s")
        elif name == mpv.MpvEventID.END_FILE:
            data = event.data
            if data is None:
                return
            entry = getattr(data, "playlist_entry_id", 0)
            if entry and entry == self._prev_entry:
                return      # about the file this one replaced, however late
            if self.item is None:
                return      # the file was stopped: its ending says nothing
            if data.reason == mpv.MpvEventEndFile.ERROR:
                # (A file that fails to open never becomes active.)
                self._active = False
                self._eof_ready = False
                self.failed.emit(self, "could not be played")

    def _on_state(self, name, value) -> None:
        # Only answers about the file on screen count; a property that
        # changed as the last file was stopped must not be recorded as the
        # new file's own.
        if value is not None and self.item is not None:
            self._state[name] = value

    def _on_eof(self, _name, value) -> None:
        # Only a file that has really been playing can report its end; a
        # "reached the end" left over from the last file, delivered as the
        # tile is handed over, must not finish the new one.
        if not value or not self._eof_ready:
            return
        if self._active and self.item is not None:
            self._active = False
            self._eof_ready = False
            self.finished.emit(self)

    def _on_video_params(self, _name, params) -> None:
        if not params or not self._active or self.item is None:
            return
        try:
            w, h = float(params.get("dw") or 0), float(params.get("dh") or 0)
            if (params.get("rotate") or 0) in (90, 270):
                w, h = h, w
        except (TypeError, ValueError, AttributeError):
            return
        if w > 0 and h > 0:
            self.shape_changed.emit(self, w / h)

    def _on_double(self, state, *_):
        if state and state[0] in "dp" and self.item is not None:   # mpv reports a double-click as down or press
            self.double_clicked.emit(self)

    def _on_right(self, state, *_):
        if state and state[0] == "d" and self.item is not None:
            self.right_clicked.emit(self)

    # -- control (GUI thread) -------------------------------------------------
    def _command(self, *args, **kwargs) -> None:
        """Send a command without waiting for the player to carry it out
        (kept, in order, while the player starts or its queue is full)."""
        if self._retired:
            callback = kwargs.get("callback")
            if callback:
                callback(None, None)        # nothing is listening there any more
        elif self.player is None and self._started.is_set():
            callback = kwargs.get("callback")
            if callback:
                callback(None, None)        # no player: nothing to do
        elif self.player is None or self._pending:
            self._pending.append((args, kwargs))
        elif not self._send(args, kwargs):
            self._pending.append((args, kwargs))
            self._retry_later()

    def _send(self, args: tuple, kwargs: dict) -> bool:
        """False if the player's message queue is full (try again later)."""
        try:
            self.player.command_async(*args, **kwargs)
        except MemoryError:
            return False
        except Exception:
            callback = kwargs.get("callback")
            if callback:
                callback(None, None)
        return True

    def poll(self) -> None:
        """Ask for the position and dropped-frame counters; the answer
        arrives in the background."""
        if not self._active or self.player is None or self._retired:
            return
        # (Once it is under way: the decoder isn't settled straight after loading.)
        if PROFILER.enabled and not self._media_logged and self._state["time-pos"] > 0.5:
            self._media_logged = True
            path = getattr(self.item, "path", "") or ""
            name, folder = os.path.basename(path), os.path.dirname(path)
            self._command("expand-text", MEDIA_TEXT, callback=lambda e, r: PROFILER.log(
                "player", f"#{self.num} playing {name} (in {folder}): {r if e is None else e!r}"))
        now = time.monotonic()
        if now - self._poll_sent < 0.1 or (self._poll_out and now - self._poll_sent < 3.0):
            return
        self._poll_sent, self._poll_out = now, True
        file = self._file
        self._command("expand-text", POLL_TEXT, callback=lambda e, r: self._on_poll(file, e, r))

    def _on_poll(self, file: int, error, result) -> None:   # event thread
        if isinstance(error, mpv.EventOverflowError):
            PROFILER.log("player", f"#{self.num} message queue overflowed")
        if error is not None or file != self._file or not isinstance(result, str):
            return
        self._poll_out = False      # an answer about this file, not the last one
        parts = result.split(" ")
        if len(parts) != 3:
            return
        for name, text, kind in zip(("time-pos", "frame-drop-count", "decoder-frame-drop-count"),
                                    parts, (float, int, int)):
            try:
                self._state[name] = kind(float(text))
            except ValueError:
                pass
        self.polled_at = time.monotonic()

    def _set(self, name: str, value) -> None:
        """Change a property without waiting for the player to apply it."""
        if isinstance(value, bool):
            value = "yes" if value else "no"
        self._command("set", name, str(value))

    def load(self, item, start: float = 0.0, loop: bool = False, hwdec: str | None = None) -> None:
        self.item = item
        self._active = False
        self._prev_entry = self._entry or self._prev_entry
        self._entry = 0                  # the player reports it on START_FILE
        self._eof_ready = False
        self._file += 1
        self.polled_at = 0.0
        self._poll_out = False           # the answer in flight is about the last file
        self._load_sent = time.monotonic()
        self._media_logged = False
        self._state.update({"time-pos": 0.0, "duration": item.duration or 0.0,
                            "frame-drop-count": 0, "decoder-frame-drop-count": 0})
        # The whole handover goes into the player's queue in this order, and
        # a player that is still stopping works through its queue in order:
        # the reset, then the load.  Nothing from the last file can land in
        # between and change the new one.
        self._reset_for(start, loop, hwdec)
        self._command("loadfile", item.path)

    def stop(self) -> None:
        self.item = None
        self._active = False
        self._prev_entry = self._entry or self._prev_entry
        self._entry = 0
        self._eof_ready = False
        if self._anim:
            self._anim.stop()
        self._file += 1
        self.polled_at = 0.0                  # nothing left over from the last file
        self._poll_out = False
        self._state["time-pos"] = 0.0
        self._load_sent = 0.0
        self._stop_sent = time.monotonic()
        self._stops_sent += 1
        n = self._stops_sent
        self._command("stop", callback=lambda e, r: self._stop_done(n, e))
        self.hide()

    def _stop_done(self, n: int, error) -> None:   # event thread
        # python-mpv reports a message-queue overflow to every waiting
        # command; that isn't the answer, which still follows.
        if not isinstance(error, mpv.EventOverflowError):
            self._stops_done = max(self._stops_done, n)
            took = time.monotonic() - self._stop_sent
            if took > 0.2:
                PROFILER.log("player", f"#{self.num} took {took:.2f}s to stop")

    @property
    def load_started(self) -> float:
        """When the current file was asked for (0 if none)."""
        return self._load_sent

    @property
    def is_playing(self) -> bool:
        """The current file has loaded (frames are on their way)."""
        return self._active

    @property
    def is_stopped(self) -> bool:
        """True once every stop asked for has been carried out (a busy
        player can take a while to get to it)."""
        return self._stops_done >= self._stops_sent

    def retire(self) -> None:
        """Shut the player down in the background, then delete the tile."""
        global _retirer
        self._retired = True
        self.item = None
        self._active = False
        self._file += 1
        self._pending.clear()           # nothing more for a player that is going
        self._poll_out = False
        self.hide()
        self.retired.connect(self.deleteLater)   # queued to the GUI thread
        if _retirer is None:
            _retirer = threading.Thread(target=_retire_loop, daemon=True, name="mpv-retire")
            _retirer.start()
        _retiring.put(self)

    def shutdown(self, wait: float = 2.0) -> None:
        """Stop the player for good (any thread)."""
        self._retired = True
        self.item = None
        self._active = False
        self._started.wait(wait)
        t0 = time.monotonic()
        try:
            if self.player is not None:
                self.player.terminate()
        except Exception:
            pass
        PROFILER.log("player", f"#{self.num} shut down in {time.monotonic() - t0:.2f}s")

    def set_paused(self, paused: bool) -> None:
        if paused != self._paused:
            self._paused = paused
            self._set("pause", paused)

    @property
    def paused(self) -> bool:
        return self._paused

    def duration(self) -> float:
        return float(self._state["duration"] or 0.0)

    def position(self) -> float:
        return float(self._state["time-pos"] or 0.0)

    def seek(self, seconds: float, exact: bool = True) -> None:
        self._state["time-pos"] = seconds
        self._command("seek", str(max(0.0, seconds)), "absolute" if exact else "absolute+keyframes")

    @property
    def volume(self) -> int:
        return int(round(float(self._state["volume"])))

    def set_volume(self, volume: int) -> None:
        volume = max(0, min(100, volume))
        self._state["volume"] = volume
        self._set("volume", volume)

    def set_zoom(self, zoom: float) -> None:
        if abs(zoom - self.zoom) > 1e-3:
            self.zoom = zoom
            self._set("video-zoom", f"{math.log2(zoom):.4f}")

    def set_zoom_now(self, zoom: float) -> None:
        """Set the zoom even if it is already this (for a reused tile)."""
        self.zoom = zoom
        self._set("video-zoom", f"{math.log2(zoom):.4f}")

    def set_muted(self, muted: bool) -> None:
        if muted != self._muted:
            self._muted = muted
            self._set("mute", muted)

    def sample(self) -> Sample | None:
        """Cumulative dropped-frame counters as of the last poll, or None if
        nothing is playing (or no answer has come back yet)."""
        if not self._active or not self.polled_at:
            return None
        st = self._state
        dropped = int(st["frame-drop-count"] or 0) + int(st["decoder-frame-drop-count"] or 0)
        return Sample(dropped, float(st["container-fps"] or 30.0), self.polled_at,
                      float(st["time-pos"] or 0.0))

    def move_to(self, rect: QRect, animate: bool) -> None:
        if self._anim:
            self._anim.stop()
            self._anim = None
        if not animate or not self.isVisible() or self.geometry() == rect:
            self.setGeometry(rect)
            self.show()
            return
        anim = QPropertyAnimation(self, b"geometry", self)
        anim.setDuration(ANIM_MS)
        anim.setEasingCurve(QEasingCurve.OutCubic)
        anim.setStartValue(self.geometry())
        anim.setEndValue(rect)
        anim.start()
        self._anim = anim
