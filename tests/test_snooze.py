"""Tests for the snooze-on-pause feature.

Covers the core state machine (src/core/snooze.py), the snooze config schema
fields, the /api/snooze/stop route and the snooze surface on the dashboard
status contract.
"""

import time

import pytest

import src.core.snooze as snooze
from src.config_schema import SpotiPiConfig


@pytest.fixture
def snooze_probes(monkeypatch):
    """Capture snooze probe events (journald-visible diagnostics)."""
    events = []
    monkeypatch.setattr(snooze, "log_snooze_probe", lambda state, extra=None: events.append((state, extra or {})))
    return events


@pytest.fixture
def temp_status(tmp_path, monkeypatch):
    """Point the snooze status file at a temp path and reset the cache."""
    path = tmp_path / "snooze_status.json"
    monkeypatch.setattr(snooze, "STATUS_PATH", str(path))
    snooze._STATUS_CACHE = None
    snooze._STATUS_CACHE_TS = 0.0
    yield path
    snooze._STATUS_CACHE = None
    snooze._STATUS_CACHE_TS = 0.0


# ---------------------------------------------------------------------------
# Matching helpers
# ---------------------------------------------------------------------------

def test_device_matches_by_id_and_name():
    pb = {"device": {"id": "dev1", "name": "Forte"}}
    assert snooze._device_matches(pb, "dev1", "Other")
    assert snooze._device_matches(pb, "wrong", "Forte")
    assert not snooze._device_matches(pb, "wrong", "Nope")


def test_context_matches_playlist_track_and_empty():
    playlist_pb = {"context": {"uri": "spotify:playlist:p"}, "item": {"uri": "spotify:track:x"}}
    assert snooze._context_matches(playlist_pb, "spotify:playlist:p")
    assert not snooze._context_matches(playlist_pb, "spotify:playlist:other")

    track_pb = {"item": {"uri": "spotify:track:x"}}
    assert snooze._context_matches(track_pb, "spotify:track:x")
    assert not snooze._context_matches(track_pb, "spotify:track:y")

    # Empty alarm URI matches any playing item
    assert snooze._context_matches({"item": {"uri": "spotify:track:z"}}, "")
    assert not snooze._context_matches({}, "")


def test_classify_armed():
    playing = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 50}, "context": {"uri": "spotify:playlist:p"}}
    paused = {"is_playing": False, "device": {"id": "dev1"}}
    foreign = {"is_playing": True, "device": {"id": "other", "volume_percent": 50}, "context": {"uri": "spotify:playlist:zzz"}}
    # Hardware snooze button mutes (volume -> 0) without pausing: still "our" alarm.
    muted_ours = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 0}, "context": {"uri": "spotify:playlist:p"}}
    muted_low = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 2}, "context": {"uri": "spotify:playlist:p"}}
    # A muted FOREIGN device is a takeover, not a snooze.
    muted_foreign = {"is_playing": True, "device": {"id": "other", "volume_percent": 0}, "context": {"uri": "spotify:playlist:zzz"}}

    assert snooze._classify_armed(playing, "dev1", "Forte", "spotify:playlist:p") == "playing"
    assert snooze._classify_armed(paused, "dev1", "Forte", "spotify:playlist:p") == "paused"
    assert snooze._classify_armed(None, "dev1", "Forte", "spotify:playlist:p") == "gone"
    assert snooze._classify_armed(foreign, "dev1", "Forte", "spotify:playlist:p") == "takeover"
    assert snooze._classify_armed(muted_ours, "dev1", "Forte", "spotify:playlist:p") == "paused"
    assert snooze._classify_armed(muted_low, "dev1", "Forte", "spotify:playlist:p") == "paused"
    assert snooze._classify_armed(muted_foreign, "dev1", "Forte", "spotify:playlist:p") == "takeover"


def test_classify_armed_mute_threshold_boundary():
    at = {"is_playing": True, "device": {"id": "dev1", "volume_percent": snooze.MUTE_THRESHOLD}, "context": {"uri": "spotify:playlist:p"}}
    above = {"is_playing": True, "device": {"id": "dev1", "volume_percent": snooze.MUTE_THRESHOLD + 1}, "context": {"uri": "spotify:playlist:p"}}
    assert snooze._classify_armed(at, "dev1", "Forte", "spotify:playlist:p") == "paused"
    assert snooze._classify_armed(above, "dev1", "Forte", "spotify:playlist:p") == "playing"
    # Threshold is overridable (used by the module default in production).
    low = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 5}, "context": {"uri": "spotify:playlist:p"}}
    assert snooze._classify_armed(low, "dev1", "Forte", "spotify:playlist:p", mute_threshold=10) == "paused"


def test_classify_armed_none_volume_falls_back_to_pause_only():
    # Device without volume control (volume_percent None) -> no mute signal.
    playing_no_vol = {"is_playing": True, "device": {"id": "dev1"}, "context": {"uri": "spotify:playlist:p"}}
    paused_no_vol = {"is_playing": False, "device": {"id": "dev1"}}
    assert snooze._classify_armed(playing_no_vol, "dev1", "Forte", "spotify:playlist:p") == "playing"
    assert snooze._classify_armed(paused_no_vol, "dev1", "Forte", "spotify:playlist:p") == "paused"


# ---------------------------------------------------------------------------
# Status accessor
# ---------------------------------------------------------------------------

def test_get_snooze_status_inactive(temp_status):
    assert snooze.get_snooze_status() == {"active": False}


def test_get_snooze_status_window_elapsed(temp_status):
    snooze._write_status({
        "active": True,
        "state": "armed",
        "window_end": time.time() - 1,
    })
    assert snooze.get_snooze_status() == {"active": False}


def test_get_snooze_status_snoozing_countdown(temp_status):
    now = time.time()
    snooze._write_status({
        "active": True,
        "state": "snoozing",
        "window_end": now + 3600,
        "resume_at": now + 300,
        "snooze_count": 2,
        "snooze_minutes": 9,
        "device_name": "Forte",
    })
    status = snooze.get_snooze_status()
    assert status["active"] is True
    assert status["state"] == "snoozing"
    assert status["snooze_count"] == 2
    assert 290 <= status["resume_in_seconds"] <= 300
    assert status["device_name"] == "Forte"


# ---------------------------------------------------------------------------
# Session lifecycle + transition writers
# ---------------------------------------------------------------------------

def test_start_snooze_session_writes_status(temp_status, monkeypatch):
    monkeypatch.setattr(snooze, "_spawn_monitor", lambda: None)
    ok = snooze.start_snooze_session(
        device_id="dev1",
        device_name="Forte",
        playlist_uri="spotify:playlist:p",
        volume=20,
        shuffle=True,
        window_minutes=120,
        snooze_minutes=9,
    )
    assert ok is True
    status = snooze.get_snooze_status()
    assert status["active"] is True
    assert status["state"] == "armed"
    assert status["snooze_minutes"] == 9
    assert status["device_name"] == "Forte"
    assert status["window_remaining_seconds"] > 7000  # ~120 min


def test_start_snooze_session_rejects_bad_durations(temp_status, monkeypatch):
    monkeypatch.setattr(snooze, "_spawn_monitor", lambda: None)
    assert snooze.start_snooze_session(
        device_id="d", device_name="F", playlist_uri="", volume=20,
        window_minutes=0, snooze_minutes=9,
    ) is False


def test_stop_snooze_session(temp_status, monkeypatch):
    monkeypatch.setattr(snooze, "_spawn_monitor", lambda: None)
    snooze.start_snooze_session(
        device_id="dev1", device_name="Forte", playlist_uri="spotify:playlist:p", volume=20,
    )
    assert snooze.get_snooze_status()["active"] is True
    assert snooze.stop_snooze_session() is True
    assert snooze.get_snooze_status() == {"active": False}


def test_arm_snooze_sets_resume_at(temp_status):
    base = {
        "active": True, "state": "armed", "window_end": time.time() + 3600,
        "snooze_minutes": 9, "snooze_count": 0,
    }
    snooze._write_status(base)
    snooze._arm_snooze("tok", base)  # no device_id -> no pause call
    status = snooze.get_snooze_status()
    assert status["state"] == "snoozing"
    assert 530 <= status["resume_in_seconds"] <= 540  # ~9 min


def test_arm_snooze_pauses_playback(temp_status, monkeypatch):
    paused_calls = []
    monkeypatch.setattr(
        snooze, "stop_playback",
        lambda token, device_id=None: paused_calls.append((token, device_id)) or True,
    )
    base = {
        "active": True, "state": "armed", "window_end": time.time() + 3600,
        "device_id": "dev1", "snooze_minutes": 9, "snooze_count": 0,
    }
    snooze._write_status(base)
    snooze._arm_snooze("tok", base)
    # Arming a snooze actively pauses the (possibly only muted) stream.
    assert paused_calls == [("tok", "dev1")]
    assert snooze.get_snooze_status()["state"] == "snoozing"


def test_arm_snooze_noop_when_already_snoozing(temp_status, monkeypatch):
    # Fade trigger and monitor debounce can race on the same press: the loser
    # must not pause again or push resume_at later.
    monkeypatch.setattr(
        snooze, "stop_playback",
        lambda *args, **kwargs: pytest.fail("must not pause again while snoozing"),
    )
    now = time.time()
    live = {
        "active": True, "state": "snoozing", "window_end": now + 3600,
        "device_id": "dev1", "resume_at": now + 120, "snooze_minutes": 9,
    }
    snooze._write_status(live)
    stale_armed = dict(live, state="armed", resume_at=0)
    snooze._arm_snooze("tok", stale_armed)
    assert snooze._read_status_from_disk()["resume_at"] == pytest.approx(now + 120, abs=1)


def test_trigger_snooze_arms_immediately(temp_status, monkeypatch):
    paused_calls = []
    monkeypatch.setattr(
        snooze, "stop_playback",
        lambda token, device_id=None: paused_calls.append((token, device_id)) or True,
    )
    now = time.time()
    snooze._write_status({
        "active": True, "state": "armed", "window_end": now + 3600,
        "device_id": "dev1", "device_name": "Forte", "snooze_minutes": 9, "snooze_count": 0,
    })
    assert snooze.trigger_snooze("tok") is True
    status = snooze.get_snooze_status()
    assert status["state"] == "snoozing"
    assert 530 <= status["resume_in_seconds"] <= 540  # ~9 min from the press
    assert paused_calls == [("tok", "dev1")]


def test_trigger_snooze_without_session(temp_status):
    assert snooze.trigger_snooze("tok") is False


def test_trigger_snooze_window_elapsed(temp_status):
    snooze._write_status({
        "active": True, "state": "armed", "window_end": time.time() - 1,
    })
    assert snooze.trigger_snooze("tok") is False


def test_trigger_snooze_already_snoozing_keeps_resume_at(temp_status, monkeypatch):
    monkeypatch.setattr(
        snooze, "stop_playback",
        lambda *args, **kwargs: pytest.fail("must not pause again while snoozing"),
    )
    now = time.time()
    snooze._write_status({
        "active": True, "state": "snoozing", "window_end": now + 3600,
        "resume_at": now + 120, "snooze_minutes": 9,
    })
    assert snooze.trigger_snooze("tok") is True
    assert snooze._read_status_from_disk()["resume_at"] == pytest.approx(now + 120, abs=1)


def test_do_resume_full_volume_and_rearm(temp_status, monkeypatch):
    calls = {}
    sequence = []

    def fake_set_volume(token, volume_percent, device_id=None):
        sequence.append("set_volume")
        calls["volume"] = (token, volume_percent, device_id)
        return True

    def fake_start(token, device_id, playlist_uri, volume_percent=50, shuffle=False):
        sequence.append("start_playback")
        calls["args"] = (token, device_id, playlist_uri, volume_percent, shuffle)
        return True

    monkeypatch.setattr(snooze, "set_volume", fake_set_volume)
    monkeypatch.setattr(snooze, "start_playback", fake_start)
    monkeypatch.setattr(snooze, "get_current_playback", lambda token: PLAYING)
    status = {
        "active": True, "state": "snoozing", "window_end": time.time() + 3600,
        "resume_at": time.time() - 1, "device_id": "dev1",
        "playlist_uri": "spotify:playlist:p", "volume": 20, "shuffle": False,
        "snooze_minutes": 9, "snooze_count": 1,
    }
    snooze._write_status(status)
    assert snooze._do_resume("tok", status) is True

    # Resume must override the mute (raise volume) BEFORE starting playback,
    # and use the full alarm volume (no fade-in).
    assert calls["volume"] == ("tok", 20, "dev1")
    assert calls["args"] == ("tok", "dev1", "spotify:playlist:p", 20, False)
    assert sequence == ["set_volume", "start_playback"]
    after = snooze.get_snooze_status()
    assert after["state"] == "armed"
    assert after["snooze_count"] == 2


def test_do_resume_overrides_mute_even_if_start_fails(temp_status, monkeypatch):
    volume_calls = []
    monkeypatch.setattr(
        snooze, "set_volume",
        lambda token, volume_percent, device_id=None: volume_calls.append((token, volume_percent, device_id)) or True,
    )
    monkeypatch.setattr(snooze, "start_playback", lambda *a, **k: False)
    status = {
        "active": True, "state": "snoozing", "window_end": time.time() + 3600,
        "resume_at": time.time() - 1, "device_id": "dev1",
        "playlist_uri": "spotify:playlist:p", "volume": 20, "shuffle": False,
        "snooze_minutes": 9, "snooze_count": 0,
    }
    snooze._write_status(status)
    assert snooze._do_resume("tok", status) is False

    # Volume is raised even when playback fails to start. The session stays
    # snoozing with a short retry: re-arming it let the armed monitor read the
    # silence as a snooze press and snooze another full 9 minutes (issue #6).
    assert volume_calls == [("tok", 20, "dev1")]
    after = snooze._read_status_from_disk()
    assert after["state"] == "snoozing"
    assert after["snooze_count"] == 0
    assert after["resume_at"] == pytest.approx(time.time() + snooze.RESUME_RETRY_SECONDS, abs=2)


# A paused player still on the alarm context at the old position: what
# /me/player reports after the snooze pause, and what start_playback's own
# verification wrongly accepts (progress_ms > 0).
STALE_PAUSED = {"is_playing": False, "progress_ms": 81234,
                "device": {"id": "dev1", "volume_percent": 20}, "context": {"uri": "spotify:playlist:p"}}
PLAYING = {"is_playing": True, "progress_ms": 1200,
           "device": {"id": "dev1", "volume_percent": 20}, "context": {"uri": "spotify:playlist:p"}}


def _snoozing_due(**overrides):
    base = {
        "active": True, "state": "snoozing", "window_end": time.time() + 3600,
        "resume_at": time.time() - 1, "device_id": "dev1", "device_name": "Forte",
        "playlist_uri": "spotify:playlist:p", "volume": 20, "shuffle": False,
        "snooze_minutes": 9, "snooze_count": 0,
    }
    base.update(overrides)
    return base


def _scripted_reads(monkeypatch, reads):
    calls = {"reads": 0}

    def fake(token):
        i = calls["reads"]
        calls["reads"] += 1
        return reads[i] if i < len(reads) else reads[-1]

    monkeypatch.setattr(snooze, "get_current_playback", fake)
    return calls


def test_do_resume_retries_play_when_not_confirmed(temp_status, monkeypatch, snooze_probes):
    # start_playback claims success, but the player stays paused for the whole
    # first confirmation window; the second /play gets it going.
    monkeypatch.setattr(snooze.time, "sleep", lambda *_: None)
    monkeypatch.setattr(snooze, "set_volume", lambda *a, **k: True)
    plays = []
    monkeypatch.setattr(snooze, "start_playback", lambda *a, **k: plays.append(1) or True)
    _scripted_reads(monkeypatch, [STALE_PAUSED] * snooze.RESUME_CONFIRM_READS + [PLAYING])
    status = _snoozing_due()
    snooze._write_status(status)

    assert snooze._do_resume("tok", status) is True
    assert len(plays) == 2
    after = snooze._read_status_from_disk()
    assert after["state"] == "armed" and after["snooze_count"] == 1
    resumed = [extra for state, extra in snooze_probes if state == "resumed"]
    assert resumed[0]["confirmed"] is True and resumed[0]["attempts"] == 2


def test_do_resume_never_playing_stays_snoozing(temp_status, monkeypatch, snooze_probes):
    monkeypatch.setattr(snooze.time, "sleep", lambda *_: None)
    monkeypatch.setattr(snooze, "set_volume", lambda *a, **k: True)
    plays = []
    monkeypatch.setattr(snooze, "start_playback", lambda *a, **k: plays.append(1) or True)
    _scripted_reads(monkeypatch, [STALE_PAUSED])
    status = _snoozing_due(snooze_count=1)
    snooze._write_status(status)

    assert snooze._do_resume("tok", status) is False
    assert len(plays) == snooze.RESUME_PLAY_ATTEMPTS
    after = snooze._read_status_from_disk()
    assert after["state"] == "snoozing"
    assert after["snooze_count"] == 1
    assert after["resume_at"] == pytest.approx(time.time() + snooze.RESUME_RETRY_SECONDS, abs=2)
    resumed = [extra for state, extra in snooze_probes if state == "resumed"]
    assert resumed[0]["started"] is True and resumed[0]["confirmed"] is False
    assert resumed[0]["retry_in_s"] == snooze.RESUME_RETRY_SECONDS


def test_do_resume_backs_off_after_max_retries(temp_status, monkeypatch, snooze_probes):
    # Bounded hammering: the last allowed unconfirmed retry schedules a regular
    # snooze_minutes wait and resets the counter for the next round.
    monkeypatch.setattr(snooze.time, "sleep", lambda *_: None)
    monkeypatch.setattr(snooze, "set_volume", lambda *a, **k: True)
    monkeypatch.setattr(snooze, "start_playback", lambda *a, **k: True)
    _scripted_reads(monkeypatch, [STALE_PAUSED])

    status = _snoozing_due(resume_retries=snooze.RESUME_MAX_RETRIES - 2)
    snooze._write_status(status)
    snooze._do_resume("tok", status)
    after = snooze._read_status_from_disk()
    assert after["resume_retries"] == snooze.RESUME_MAX_RETRIES - 1
    assert after["resume_at"] == pytest.approx(time.time() + snooze.RESUME_RETRY_SECONDS, abs=2)

    snooze._do_resume("tok", after)
    after = snooze._read_status_from_disk()
    assert after["state"] == "snoozing"
    assert after["resume_retries"] == 0
    assert after["resume_at"] == pytest.approx(time.time() + 9 * 60, abs=2)
    resumed = [extra for state, extra in snooze_probes if state == "resumed"]
    assert resumed[-1]["retry_in_s"] == 9 * 60


def test_do_resume_confirmed_resets_retries(temp_status, monkeypatch):
    monkeypatch.setattr(snooze.time, "sleep", lambda *_: None)
    monkeypatch.setattr(snooze, "set_volume", lambda *a, **k: True)
    monkeypatch.setattr(snooze, "start_playback", lambda *a, **k: True)
    _scripted_reads(monkeypatch, [PLAYING])
    status = _snoozing_due(resume_retries=4)
    snooze._write_status(status)
    assert snooze._do_resume("tok", status) is True
    assert snooze._read_status_from_disk()["resume_retries"] == 0


def test_do_resume_without_device_ends_session(temp_status, monkeypatch, snooze_probes):
    plays = []
    monkeypatch.setattr(snooze, "start_playback", lambda *a, **k: plays.append(1) or True)
    status = _snoozing_due(device_id=None)
    snooze._write_status(status)
    assert snooze._do_resume("tok", status) is False
    assert plays == []
    assert snooze.get_snooze_status() == {"active": False}
    stopped = [extra for state, extra in snooze_probes if state == "session_stopped"]
    assert stopped[0]["reason"] == "no_device"


def test_do_resume_does_not_resurrect_stopped_session(temp_status, monkeypatch):
    monkeypatch.setattr(snooze.time, "sleep", lambda *_: None)
    monkeypatch.setattr(snooze, "set_volume", lambda *a, **k: True)

    def start_then_user_stops(*a, **k):
        snooze.stop_snooze_session("user")
        return True

    monkeypatch.setattr(snooze, "start_playback", start_then_user_stops)
    _scripted_reads(monkeypatch, [PLAYING])
    status = _snoozing_due()
    snooze._write_status(status)

    assert snooze._do_resume("tok", status) is False
    assert snooze.get_snooze_status() == {"active": False}


def _resume_with_interruption(monkeypatch, interrupt):
    """Run _do_resume; ``interrupt`` fires during the first, unconfirmed /play."""
    calls = []
    monkeypatch.setattr(snooze.time, "sleep", lambda *_: None)
    monkeypatch.setattr(snooze, "set_volume", lambda *a, **k: True)
    monkeypatch.setattr(snooze, "stop_playback", lambda *a, **k: calls.append("pause") or True)

    def play(*a, **k):
        calls.append("play")
        interrupt()
        return True

    monkeypatch.setattr(snooze, "start_playback", play)
    _scripted_reads(monkeypatch, [STALE_PAUSED])
    status = _snoozing_due(alarm_started_at=1000.0)
    snooze._write_status(status)
    assert snooze._do_resume("tok", status) is False
    return calls


def test_do_resume_dismissed_midway_stops_the_music(temp_status, monkeypatch):
    calls = _resume_with_interruption(monkeypatch, lambda: snooze.stop_snooze_session("user"))
    assert calls == ["play", "pause"]
    assert snooze.get_snooze_status() == {"active": False}


def test_do_resume_leaves_a_newer_session_alone(temp_status, monkeypatch):
    newer = _armed_initial(alarm_started_at=2000.0, device_id="dev2")
    calls = _resume_with_interruption(monkeypatch, lambda: snooze._write_status(newer))
    assert calls == ["play"]  # no pause: the new alarm owns the speaker
    assert snooze._get_status_snapshot(force_refresh=True) == newer


def test_do_resume_already_dismissed_sends_nothing(temp_status, monkeypatch):
    calls = []
    for name in ("set_volume", "start_playback", "stop_playback"):
        monkeypatch.setattr(snooze, name, lambda *a, _n=name, **k: calls.append(_n))
    snooze._write_status({"active": False})
    assert snooze._do_resume("tok", _snoozing_due()) is False
    assert calls == []


def test_maybe_resume_monitor(temp_status, monkeypatch):
    spawned = {"count": 0}
    monkeypatch.setattr(snooze, "_spawn_monitor", lambda: spawned.__setitem__("count", spawned["count"] + 1))

    # No active session -> no spawn
    assert snooze.maybe_resume_snooze_monitor() is False
    assert spawned["count"] == 0

    # Active within window -> spawn
    snooze._write_status({"active": True, "state": "armed", "window_end": time.time() + 3600})
    assert snooze.maybe_resume_snooze_monitor() is True
    assert spawned["count"] == 1

    # Active but window elapsed -> cleaned up, no spawn
    snooze._write_status({"active": True, "state": "armed", "window_end": time.time() - 1})
    assert snooze.maybe_resume_snooze_monitor() is False
    assert snooze.get_snooze_status() == {"active": False}


# ---------------------------------------------------------------------------
# Monitor loop (driven deterministically)
# ---------------------------------------------------------------------------

def _drive_monitor(monkeypatch, temp_status, initial_status, playback_script, spotify_calls=None):
    """Run _monitor_snooze in-thread with a scripted playback sequence.

    Captures every status write so transitions can be asserted. The script is
    consumed one entry per loop iteration; when exhausted the session is
    stopped so the loop terminates. Spotify commands are appended to
    ``spotify_calls`` when a list is passed.
    """
    calls = spotify_calls if spotify_calls is not None else []

    def _cmd(name):
        def _call(*a, **k):
            calls.append(name)
            return True
        return _call

    monkeypatch.setattr(snooze.time, "sleep", lambda *_: None)
    monkeypatch.setattr(snooze, "get_access_token", lambda: "tok")
    monkeypatch.setattr(snooze, "refresh_access_token", lambda: "tok")
    monkeypatch.setattr(snooze, "start_playback", _cmd("start_playback"))
    monkeypatch.setattr(snooze, "set_volume", _cmd("set_volume"))
    monkeypatch.setattr(snooze, "stop_playback", _cmd("stop_playback"))

    writes = []
    original_write = snooze._write_status

    def spy_write(data):
        writes.append(dict(data))
        original_write(data)

    monkeypatch.setattr(snooze, "_write_status", spy_write)

    state = {"i": 0}

    def fake_playback(token):
        i = state["i"]
        state["i"] += 1
        if i >= len(playback_script):
            snooze.stop_snooze_session()
            return None
        if i > 50:  # safety against runaway loops
            raise AssertionError("monitor loop did not terminate")
        return playback_script[i]

    monkeypatch.setattr(snooze, "get_current_playback", fake_playback)

    snooze._monitor_epoch = 1
    original_write(initial_status)
    writes.clear()
    snooze._monitor_snooze(1)
    return writes


def test_monitor_arms_after_debounce(temp_status, monkeypatch):
    playing = {"is_playing": True, "device": {"id": "dev1"}, "context": {"uri": "spotify:playlist:p"}}
    paused = {"is_playing": False, "device": {"id": "dev1"}}
    initial = {
        "active": True, "state": "armed", "window_end": time.time() + 3600,
        "device_id": "dev1", "device_name": "Forte", "playlist_uri": "spotify:playlist:p",
        "volume": 20, "shuffle": False, "snooze_minutes": 9, "snooze_count": 0,
    }
    # A lone pause (then playing) must NOT arm; two consecutive pauses must arm.
    script = [paused, playing, paused, paused]
    writes = _drive_monitor(monkeypatch, temp_status, initial, script)

    snoozing_writes = [w for w in writes if w.get("state") == "snoozing"]
    assert len(snoozing_writes) == 1


def test_monitor_arms_on_mute(temp_status, monkeypatch):
    # Hardware snooze button mutes (volume 0) without flipping is_playing.
    muted = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 0}, "context": {"uri": "spotify:playlist:p"}}
    initial = {
        "active": True, "state": "armed", "window_end": time.time() + 3600,
        "device_id": "dev1", "device_name": "Forte", "playlist_uri": "spotify:playlist:p",
        "volume": 20, "shuffle": False, "snooze_minutes": 9, "snooze_count": 0,
    }
    # Two consecutive muted-but-playing reads must arm the snooze (debounce).
    writes = _drive_monitor(monkeypatch, temp_status, initial, [muted, muted])
    snoozing_writes = [w for w in writes if w.get("state") == "snoozing"]
    assert len(snoozing_writes) == 1


def test_monitor_mute_debounce_single_read_no_arm(temp_status, monkeypatch):
    muted = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 0}, "context": {"uri": "spotify:playlist:p"}}
    full = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 50}, "context": {"uri": "spotify:playlist:p"}}
    initial = {
        "active": True, "state": "armed", "window_end": time.time() + 3600,
        "device_id": "dev1", "device_name": "Forte", "playlist_uri": "spotify:playlist:p",
        "volume": 20, "shuffle": False, "snooze_minutes": 9, "snooze_count": 0,
    }
    # A lone mute (then full volume) must NOT arm; only two consecutive mutes do.
    writes = _drive_monitor(monkeypatch, temp_status, initial, [muted, full, muted, muted])
    snoozing_writes = [w for w in writes if w.get("state") == "snoozing"]
    assert len(snoozing_writes) == 1


def test_monitor_resumes_when_due(temp_status, monkeypatch):
    initial = {
        "active": True, "state": "snoozing", "window_end": time.time() + 3600,
        "resume_at": time.time() - 1, "device_id": "dev1", "device_name": "Forte",
        "playlist_uri": "spotify:playlist:p", "volume": 20, "shuffle": False,
        "snooze_minutes": 9, "snooze_count": 0,
    }
    # First iteration is due to resume (poll + confirming read); subsequent
    # reads end the session.
    writes = _drive_monitor(monkeypatch, temp_status, initial, [None, PLAYING])
    rearmed = [w for w in writes if w.get("state") == "armed" and w.get("snooze_count") == 1]
    assert len(rearmed) == 1


def test_monitor_silent_resume_does_not_resnooze(temp_status, monkeypatch):
    # Issue #6 (2026-11-12): resume "started" but the speaker stayed paused.
    # The monitor must not take that silence for a snooze press and snooze
    # another 9 minutes; it keeps retrying on the short resume cadence.
    initial = _snoozing_due()
    reads = 1 + snooze.RESUME_PLAY_ATTEMPTS * snooze.RESUME_CONFIRM_READS + 4
    writes = _drive_monitor(monkeypatch, temp_status, initial, [None] + [STALE_PAUSED] * (reads - 1))
    assert not any(w.get("state") == "armed" for w in writes)
    snoozing = [w for w in writes if w.get("state") == "snoozing"]
    assert snoozing
    assert all(w["resume_at"] < time.time() + 60 for w in snoozing)


def test_monitor_late_start_after_unconfirmed_resume_rearms(temp_status, monkeypatch):
    # The resume could not be confirmed, but the speaker starts a little later:
    # the snoozing branch sees our alarm playing and re-arms.
    initial = _snoozing_due()
    script = [None] + [STALE_PAUSED] * (snooze.RESUME_PLAY_ATTEMPTS * snooze.RESUME_CONFIRM_READS) + [PLAYING]
    writes = _drive_monitor(monkeypatch, temp_status, initial, script)
    assert [w.get("state") for w in writes if w.get("active")] == ["snoozing", "armed"]


def test_monitor_dismisses_on_takeover(temp_status, monkeypatch):
    foreign = {"is_playing": True, "device": {"id": "other"}, "context": {"uri": "spotify:playlist:zzz"}}
    initial = {
        "active": True, "state": "armed", "window_end": time.time() + 3600,
        "device_id": "dev1", "device_name": "Forte", "playlist_uri": "spotify:playlist:p",
        "volume": 20, "shuffle": False, "snooze_minutes": 9, "snooze_count": 0,
    }
    writes = _drive_monitor(monkeypatch, temp_status, initial, [foreign])
    # Takeover -> session ended, never snoozed
    assert not any(w.get("state") == "snoozing" for w in writes)
    assert snooze.get_snooze_status() == {"active": False}


def _armed_initial(**overrides):
    base = {
        "active": True, "state": "armed", "window_end": time.time() + 3600,
        "device_id": "dev1", "device_name": "Forte", "playlist_uri": "spotify:playlist:p",
        "volume": 20, "shuffle": False, "snooze_minutes": 9, "snooze_count": 0,
    }
    base.update(overrides)
    return base


def test_monitor_ignores_stale_startup_silence(temp_status, monkeypatch):
    # Right after the alarm starts, /me/player can report stale pause/204 reads
    # while the device is audibly playing. Two such reads, before we ever saw the
    # alarm playing and within the settle window, must NOT arm a snooze.
    paused = {"is_playing": False, "device": {"id": "dev1"}}
    initial = _armed_initial(alarm_started_at=time.time())
    writes = _drive_monitor(monkeypatch, temp_status, initial, [paused, paused])
    assert not any(w.get("state") == "snoozing" for w in writes)


def test_monitor_arms_after_confirmed_play(temp_status, monkeypatch):
    # Once the monitor has confirmed the alarm playing, a subsequent mute counts
    # even inside the settle window.
    playing = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 45}, "context": {"uri": "spotify:playlist:p"}}
    muted = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 0}, "context": {"uri": "spotify:playlist:p"}}
    initial = _armed_initial(alarm_started_at=time.time())
    writes = _drive_monitor(monkeypatch, temp_status, initial, [playing, muted, muted])
    assert len([w for w in writes if w.get("state") == "snoozing"]) == 1


def test_monitor_arms_after_settle_window_without_confirmed_play(temp_status, monkeypatch):
    # Fallback: even if we never caught a clean "playing" read, once the settle
    # window has elapsed a sustained silence still snoozes (fast mute case).
    paused = {"is_playing": False, "device": {"id": "dev1"}}
    initial = _armed_initial(alarm_started_at=time.time() - (snooze.STARTUP_SETTLE_SECONDS + 5))
    writes = _drive_monitor(monkeypatch, temp_status, initial, [paused, paused])
    assert len([w for w in writes if w.get("state") == "snoozing"]) == 1


MUTED = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 0}, "context": {"uri": "spotify:playlist:p"}}
PAUSED = {"is_playing": False, "device": {"id": "dev1", "volume_percent": 45}, "context": {"uri": "spotify:playlist:p"}}
PAUSED_AT_ZERO = {"is_playing": False, "device": {"id": "dev1", "volume_percent": 0}, "context": {"uri": "spotify:playlist:p"}}


def _stop_reasons(probes):
    return [extra.get("reason") for state, extra in probes if state == "session_stopped"]


def test_monitor_power_off_dismisses_without_spotify_command(temp_status, monkeypatch, snooze_probes):
    # Issue #7 (2026-11-16 07:20): radio switched off while the alarm played ->
    # /me/player went straight from playing to 204. That ends the session, and
    # no command may reach Spotify (a pause re-activates the switched-off radio).
    calls = []
    writes = _drive_monitor(monkeypatch, temp_status, _armed_initial(), [PLAYING, None, None], calls)
    assert _stop_reasons(snooze_probes) == ["power_off"]
    assert not any(w.get("state") == "snoozing" for w in writes)
    assert calls == []
    assert snooze.get_snooze_status() == {"active": False}


@pytest.mark.parametrize("script", [
    [PLAYING, MUTED, None],
    [PLAYING, None, MUTED],
    [PLAYING, PAUSED, PAUSED],
    [PLAYING, PAUSED, None, PAUSED],
    [PLAYING, PAUSED, None, MUTED],
    [PLAYING, PAUSED_AT_ZERO, None],
    [PLAYING, None, PAUSED],
])
def test_monitor_204_mixed_with_pause_or_mute_snoozes(temp_status, monkeypatch, snooze_probes, script):
    writes = _drive_monitor(monkeypatch, temp_status, _armed_initial(), script)
    assert len([w for w in writes if w.get("state") == "snoozing"]) == 1
    assert "power_off" not in _stop_reasons(snooze_probes)


def test_monitor_power_off_caught_halfway_dismisses(temp_status, monkeypatch, snooze_probes):
    # 2026-12-23 08:48: the poll caught the radio while it switched off (paused
    # at volume 45), then 204. It was snoozed, and the pause command woke the
    # radio, so the alarm rang again 9 minutes later.
    calls = []
    writes = _drive_monitor(
        monkeypatch, temp_status, _armed_initial(), [PLAYING, PAUSED, None, None], calls,
    )
    assert _stop_reasons(snooze_probes) == ["power_off"]
    assert not any(w.get("state") == "snoozing" for w in writes)
    assert calls == []


def test_monitor_single_204_between_playing_reads_is_ignored(temp_status, monkeypatch, snooze_probes):
    writes = _drive_monitor(monkeypatch, temp_status, _armed_initial(), [PLAYING, None, PLAYING, None, PLAYING])
    assert not any(w.get("state") == "snoozing" for w in writes)
    assert _stop_reasons(snooze_probes) == ["user"]  # only the test driver's stop


def test_monitor_204_without_preceding_play_restarts_instead_of_snoozing(temp_status, monkeypatch, snooze_probes):
    # 2026-12-09 06:30: /play never reached the speaker, the monitor saw only
    # 204 reads and (before the fix) snoozed the silent alarm for 9 minutes.
    # A 204 streak before the alarm was ever heard now restarts it at once:
    # no pause command, no snooze counted, no power-off.
    initial = _armed_initial(alarm_started_at=time.time() - (snooze.STARTUP_SETTLE_SECONDS + 5))
    calls = []
    before = time.time()
    writes = _drive_monitor(
        monkeypatch, temp_status, initial, [None, None, None, PLAYING, PLAYING], calls,
    )
    states = [w.get("state") for w in writes if w.get("active")]
    assert states == ["snoozing", "armed"]
    restart = writes[0]
    assert restart["unheard_restart"] is True
    assert restart["resume_at"] <= time.time() and restart["resume_at"] >= before
    rearmed = writes[1]
    assert rearmed["snooze_count"] == 0
    assert "unheard_restart" not in rearmed
    assert "start_playback" in calls
    assert "stop_playback" not in calls
    probe_states = [state for state, _ in snooze_probes]
    assert "unheard_restart" in probe_states
    assert "snoozed" not in probe_states
    assert "power_off" not in _stop_reasons(snooze_probes)


def test_monitor_pause_without_preceding_play_restarts_instead_of_snoozing(temp_status, monkeypatch, snooze_probes):
    # 2026-12-18 07:00: /play 204, but the device stayed paused (is_playing
    # False) and was never heard. Two paused reads after the settle window
    # snoozed it for 9 minutes; they now restart it like the 204 case.
    initial = _armed_initial(alarm_started_at=time.time() - (snooze.STARTUP_SETTLE_SECONDS + 5))
    calls = []
    writes = _drive_monitor(
        monkeypatch, temp_status, initial, [PAUSED, PAUSED, PLAYING, PLAYING], calls,
    )
    states = [w.get("state") for w in writes if w.get("active")]
    assert states == ["snoozing", "armed"]
    assert writes[0]["unheard_restart"] is True
    assert writes[1]["snooze_count"] == 0
    assert "start_playback" in calls
    assert "stop_playback" not in calls
    probe_states = [state for state, _ in snooze_probes]
    assert "unheard_restart" in probe_states
    assert "snoozed" not in probe_states


def test_monitor_mute_before_play_still_snoozes(temp_status, monkeypatch, snooze_probes):
    # The hardware snooze button mutes (is_playing True, volume 0). A fast mute
    # before any "playing" read is a real snooze press, not an unheard alarm.
    initial = _armed_initial(alarm_started_at=time.time() - (snooze.STARTUP_SETTLE_SECONDS + 5))
    writes = _drive_monitor(monkeypatch, temp_status, initial, [MUTED, MUTED, MUTED])
    snoozing = [w for w in writes if w.get("state") == "snoozing"]
    assert snoozing and not snoozing[0].get("unheard_restart")
    assert "unheard_restart" not in [state for state, _ in snooze_probes]


def test_monitor_single_204_before_play_does_not_restart(temp_status, monkeypatch, snooze_probes):
    # The restart is debounced like a snooze press: one stray 204 is ignored.
    initial = _armed_initial(alarm_started_at=time.time() - (snooze.STARTUP_SETTLE_SECONDS + 5))
    writes = _drive_monitor(monkeypatch, temp_status, initial, [None, PLAYING, None, PLAYING])
    assert not any(w.get("state") == "snoozing" for w in writes)
    assert "unheard_restart" not in [state for state, _ in snooze_probes]


def test_monitor_204_before_play_inside_settle_window_is_ignored(temp_status, monkeypatch, snooze_probes):
    # Stale 204 reads right after the start: neither snooze nor restart.
    initial = _armed_initial(alarm_started_at=time.time())
    writes = _drive_monitor(monkeypatch, temp_status, initial, [None, None, None])
    assert not any(w.get("state") == "snoozing" for w in writes)


def test_monitor_unconfirmed_restart_counts_no_snooze_once_playing(temp_status, monkeypatch, snooze_probes):
    # The first restart is not confirmed (speaker still unreachable): the session
    # stays snoozing with the short retry and keeps the unheard flag, so the
    # later confirmed resume still does not count as a snooze.
    initial = _armed_initial(alarm_started_at=time.time() - (snooze.STARTUP_SETTLE_SECONDS + 5))
    monkeypatch.setattr(snooze, "RESUME_PLAY_ATTEMPTS", 1)
    monkeypatch.setattr(snooze, "RESUME_CONFIRM_READS", 1)
    writes = _drive_monitor(monkeypatch, temp_status, initial, [None, None, None, None])
    snoozing = [w for w in writes if w.get("state") == "snoozing"]
    assert len(snoozing) == 2
    retry = snoozing[1]
    assert retry["unheard_restart"] is True
    assert retry["resume_retries"] == 1
    assert retry["resume_at"] > time.time() + snooze.RESUME_RETRY_SECONDS - 5
    assert retry.get("snooze_count", 0) == 0


def _drive_with_clock(monkeypatch, temp_status, script, calls):
    """Drive a session started just now; every read takes ARMED_INTERVAL seconds."""
    start = time.time()
    clock = {"now": start}
    monkeypatch.setattr(snooze.time, "time", lambda: clock["now"])

    class _Ticking(list):
        def __getitem__(self, i):
            clock["now"] = start + (i + 1) * 15
            return list.__getitem__(self, i)

    return _drive_monitor(
        monkeypatch, temp_status, _armed_initial(alarm_started_at=start), _Ticking(script), calls,
    )


@pytest.mark.parametrize("reads", [
    [MUTED],
    [PLAYING],
    [MUTED, PAUSED_AT_ZERO],
    [MUTED, PAUSED],
    [PLAYING, PAUSED],
], ids=["preset", "audible", "preset-halfway", "preset-halfway-louder", "audible-halfway"])
def test_monitor_power_off_during_startup_dismisses(temp_status, monkeypatch, snooze_probes, reads):
    # Switched off seconds after the start: neither restarted at full volume
    # ("never heard") nor snoozed (the pause command wakes the radio).
    monkeypatch.setattr(snooze, "_fade_was_audible", True)
    calls = []
    writes = _drive_with_clock(monkeypatch, temp_status, reads + [None] * 6, calls)
    assert _stop_reasons(snooze_probes) == ["power_off"]
    assert not any(w.get("state") == "snoozing" for w in writes)
    assert calls == []


def test_monitor_speaker_lost_before_first_audible_step_restarts(temp_status, monkeypatch, snooze_probes):
    # Playing at the 0% preset, then gone before the fade-in raised the volume:
    # nobody heard the alarm, so it is restarted instead of dismissed.
    monkeypatch.setattr(snooze, "_fade_was_audible", False)
    calls = []
    _drive_with_clock(monkeypatch, temp_status, [MUTED] + [None] * 5 + [PLAYING] * 3, calls)
    assert "unheard_restart" in [state for state, _ in snooze_probes]
    assert "power_off" not in _stop_reasons(snooze_probes)
    assert "start_playback" in calls


def test_monitor_stale_204_during_startup_keeps_alarm(temp_status, monkeypatch, snooze_probes):
    calls = []
    writes = _drive_with_clock(monkeypatch, temp_status, [MUTED, None, None, PLAYING, PLAYING], calls)
    assert _stop_reasons(snooze_probes) == ["user"]  # only the test driver's stop
    assert not any(w.get("state") == "snoozing" for w in writes)
    assert calls == []


def test_monitor_mute_during_startup_still_snoozes(temp_status, monkeypatch, snooze_probes):
    writes = _drive_with_clock(monkeypatch, temp_status, [PLAYING, MUTED, None], [])
    assert len([w for w in writes if w.get("state") == "snoozing"]) == 1
    assert "power_off" not in _stop_reasons(snooze_probes)


def test_monitor_power_off_after_resume_dismisses(temp_status, monkeypatch, snooze_probes):
    # The 2026-11-16 sequence: resume confirmed, one playing read, then 204 x2.
    initial = _snoozing_due(alarm_started_at=time.time() - 3000)
    writes = _drive_monitor(monkeypatch, temp_status, initial, [None, PLAYING, PLAYING, None, None])
    assert [w.get("state") for w in writes if w.get("active")] == ["armed"]
    assert _stop_reasons(snooze_probes) == ["power_off"]


def test_monitor_204_while_snoozing_keeps_waiting(temp_status, monkeypatch, snooze_probes):
    # A 204 shows up ~5 min into every snooze pause; it must not end anything.
    initial = _armed_initial(state="snoozing", resume_at=time.time() + 300)
    writes = _drive_monitor(monkeypatch, temp_status, initial, [None, None, None])
    assert not any(w.get("state") == "armed" for w in writes)
    assert _stop_reasons(snooze_probes) == ["user"]


# ---------------------------------------------------------------------------
# Config schema
# ---------------------------------------------------------------------------

def test_snooze_config_defaults():
    c = SpotiPiConfig()
    assert c.snooze_enabled is True
    assert c.snooze_minutes == 9
    assert c.snooze_window_minutes == 120


def test_snooze_config_ranges():
    with pytest.raises(Exception):
        SpotiPiConfig(snooze_minutes=0)
    with pytest.raises(Exception):
        SpotiPiConfig(snooze_minutes=61)
    with pytest.raises(Exception):
        SpotiPiConfig(snooze_window_minutes=0)
    with pytest.raises(Exception):
        SpotiPiConfig(snooze_window_minutes=481)


# ---------------------------------------------------------------------------
# Routes + dashboard contract
# ---------------------------------------------------------------------------

def test_snooze_stop_no_active(client, monkeypatch):
    import src.services.snooze_service as svc
    monkeypatch.setattr(svc, "get_snooze_status", lambda: {"active": False})
    resp = client.post("/api/snooze/stop", headers={"Accept": "application/json"})
    assert resp.status_code == 400
    data = resp.get_json()
    assert data["success"] is False
    assert data["error_code"] == "NO_ACTIVE_SNOOZE"


def test_snooze_stop_active(client, monkeypatch):
    import src.services.snooze_service as svc
    stopped = {}
    monkeypatch.setattr(svc, "get_snooze_status", lambda: {"active": True, "state": "snoozing"})
    monkeypatch.setattr(svc, "stop_snooze_session", lambda: stopped.setdefault("done", True) or True)
    resp = client.post("/api/snooze/stop", headers={"Accept": "application/json"})
    assert resp.status_code == 200
    data = resp.get_json()
    assert data["success"] is True
    assert stopped.get("done") is True


def test_dashboard_status_includes_snooze(client):
    resp = client.get("/api/dashboard/status")
    assert resp.status_code in (200, 202, 503)
    payload = resp.get_json()["data"]
    assert "snooze" in payload
    assert isinstance(payload["snooze"], dict)
    assert "snooze_enabled" in payload["alarm"]


def test_save_alarm_persists_snooze_toggle(client):
    resp = client.post("/save_alarm", data={
        "time": "07:30",
        "enabled": "true",
        "alarm_volume": "40",
        "snooze_enabled": "off",
    })
    data = resp.get_json()
    assert data["success"] is True
    assert data["data"]["snooze_enabled"] is False


# ---------------------------------------------------------------------------
# Probe events (journald-visible snooze diagnostics)
# ---------------------------------------------------------------------------

def test_probe_trigger_snooze_reports_source_and_pause(temp_status, monkeypatch, snooze_probes):
    monkeypatch.setattr(snooze, "stop_playback", lambda token, device_id=None: True)
    snooze._write_status(_armed_initial())
    assert snooze.trigger_snooze("tok") is True
    snoozed = [extra for state, extra in snooze_probes if state == "snoozed"]
    assert len(snoozed) == 1
    assert snoozed[0]["source"] == "fade_trigger"
    assert snoozed[0]["pause_ok"] is True
    assert snoozed[0]["snooze_minutes"] == 9
    assert snoozed[0]["resume_at_local"]


def test_probe_monitor_polls_and_resume(temp_status, monkeypatch, snooze_probes):
    initial = _armed_initial(state="snoozing", resume_at=time.time() - 1)
    _drive_monitor(monkeypatch, temp_status, initial, [None, PLAYING])
    states = [state for state, _ in snooze_probes]
    assert states[0] == "snoozing_poll"
    resumed = [extra for state, extra in snooze_probes if state == "resumed"]
    assert len(resumed) == 1
    assert resumed[0]["started"] is True and resumed[0]["snooze_count"] == 1
    assert resumed[0]["confirmed"] is True
    assert resumed[0]["late_s"] >= 0
    assert "armed_poll" in states


def test_probe_monitor_manual_resume_and_takeover(temp_status, monkeypatch, snooze_probes):
    ours = {"is_playing": True, "device": {"id": "dev1", "volume_percent": 20}, "context": {"uri": "spotify:playlist:p"}}
    foreign = {"is_playing": True, "device": {"id": "other"}, "context": {"uri": "spotify:playlist:zzz"}}
    initial = _armed_initial(state="snoozing", resume_at=time.time() + 300,
                             alarm_started_at=time.time() - 600)
    _drive_monitor(monkeypatch, temp_status, initial, [ours, foreign])
    states = [state for state, _ in snooze_probes]
    assert "manual_resume_rearm" in states
    stopped = [extra for state, extra in snooze_probes if state == "session_stopped"]
    assert stopped[0]["reason"] == "takeover"


def test_probe_session_start_and_user_stop(temp_status, monkeypatch, snooze_probes):
    monkeypatch.setattr(snooze, "_spawn_monitor", lambda: None)
    assert snooze.start_snooze_session(device_id="dev1", device_name="Forte",
                                       playlist_uri="spotify:playlist:p", volume=45) is True
    assert snooze.stop_snooze_session() is True
    assert [state for state, _ in snooze_probes] == ["session_started", "session_stopped"]
    assert snooze_probes[1][1]["reason"] == "user"
