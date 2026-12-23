import datetime
from zoneinfo import ZoneInfo

import pytest

from src.core import alarm, scheduler

TZ = ZoneInfo("Europe/Vienna")


def test_next_alarm_datetime_t_plus_90_seconds():
    reference = datetime.datetime(2025, 1, 1, 6, 58, 30, tzinfo=TZ)
    target = scheduler.next_alarm_datetime("07:00", reference=reference)
    assert target is not None
    delta = (target - reference).total_seconds()
    assert delta == pytest.approx(90.0, abs=0.01)


def test_next_alarm_datetime_handles_dst_forward_gap():
    # Europe/Vienna skips from 02:00 to 03:00 on 2024-03-31
    reference = datetime.datetime(2024, 3, 31, 1, 30, tzinfo=TZ)
    target = scheduler.next_alarm_datetime("02:30", reference=reference)
    assert target is not None
    assert target.hour == 3
    assert target.minute == 30
    # Ensure the alarm still fires on the same calendar day
    assert target.date() == reference.date()


def test_next_alarm_datetime_handles_dst_backward_overlap():
    # Last Sunday in October repeats the 02:00 hour; we expect the earliest slot.
    reference = datetime.datetime(2024, 10, 27, 0, 45, tzinfo=TZ)
    target = scheduler.next_alarm_datetime("02:15", reference=reference)
    assert target is not None
    assert target.hour == 2
    assert target.minute == 15
    assert target.fold == 0  # earliest occurrence


def test_next_alarm_datetime_weekdays_skips_weekend():
    # 2025-01-04 is a Saturday. With Mon-Fri selected, the next alarm is Monday.
    reference = datetime.datetime(2025, 1, 4, 8, 0, tzinfo=TZ)
    target = scheduler.next_alarm_datetime("07:00", reference=reference, weekdays=[0, 1, 2, 3, 4])
    assert target is not None
    assert target.date() == datetime.date(2025, 1, 6)  # Monday
    assert target.weekday() == 0
    assert (target.hour, target.minute) == (7, 0)


def test_next_alarm_datetime_single_weekday_crosses_week():
    # Saturday reference, only Wednesday (2) selected -> next Wednesday.
    reference = datetime.datetime(2025, 1, 4, 8, 0, tzinfo=TZ)
    target = scheduler.next_alarm_datetime("07:00", reference=reference, weekdays=[2])
    assert target is not None
    assert target.date() == datetime.date(2025, 1, 8)
    assert target.weekday() == 2


def test_next_alarm_datetime_weekday_matches_today_later():
    # Wednesday reference before alarm time, Wednesday selected -> fires today.
    reference = datetime.datetime(2025, 1, 1, 6, 0, tzinfo=TZ)
    target = scheduler.next_alarm_datetime("07:00", reference=reference, weekdays=[2])
    assert target is not None
    assert target.date() == datetime.date(2025, 1, 1)
    assert target.weekday() == 2


def test_next_alarm_datetime_none_weekdays_unchanged():
    # No weekdays -> identical to the single-use behaviour (today or tomorrow).
    reference = datetime.datetime(2025, 1, 1, 6, 58, 30, tzinfo=TZ)
    with_none = scheduler.next_alarm_datetime("07:00", reference=reference, weekdays=None)
    legacy = scheduler.next_alarm_datetime("07:00", reference=reference)
    assert with_none == legacy


def test_next_alarm_datetime_empty_weekdays_unchanged():
    reference = datetime.datetime(2025, 1, 4, 8, 0, tzinfo=TZ)  # Saturday
    target = scheduler.next_alarm_datetime("07:00", reference=reference, weekdays=[])
    # Empty list = no restriction -> tomorrow (Sunday).
    assert target is not None
    assert target.date() == datetime.date(2025, 1, 5)


def _make_execute_env(monkeypatch, fixed_now, config):
    class FixedDateTime(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return fixed_now.replace(tzinfo=None)
            return fixed_now.astimezone(tz)

    class DummyTransaction:
        def __init__(self):
            self._config = config.copy()
            self.saved = None

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def load(self):
            return self._config.copy()

        def save(self, cfg):
            self.saved = cfg.copy()

    transaction = DummyTransaction()
    monkeypatch.setattr(alarm.datetime, "datetime", FixedDateTime)
    monkeypatch.setattr(alarm, "load_config", lambda: config.copy())
    monkeypatch.setattr(alarm, "get_access_token", lambda: "token")
    monkeypatch.setattr(alarm, "get_device_id", lambda token, name: "device-123")
    monkeypatch.setattr(alarm, "set_volume", lambda *args, **kwargs: True)
    monkeypatch.setattr(alarm, "start_playback", lambda *args, **kwargs: True)
    monkeypatch.setattr(alarm, "config_transaction", lambda: transaction)
    monkeypatch.setattr(alarm, "start_snooze_session", lambda *args, **kwargs: True)
    return transaction


def test_execute_alarm_skips_wrong_weekday(monkeypatch):
    # 2025-01-04 is a Saturday; alarm restricted to Mon-Fri must not fire.
    fixed_now = datetime.datetime(2025, 1, 4, 7, 0, tzinfo=TZ)
    config = {
        "enabled": True,
        "time": "07:00",
        "device_name": "Living Room",
        "playlist_uri": "spotify:playlist:test",
        "alarm_volume": 50,
        "fade_in": False,
        "shuffle": False,
        "weekdays": [0, 1, 2, 3, 4],
        "last_known_devices": {},
    }
    transaction = _make_execute_env(monkeypatch, fixed_now, config)
    result = alarm.execute_alarm()
    assert result is False
    assert transaction.saved is None  # not disabled


def test_execute_alarm_recurring_stays_enabled(monkeypatch):
    # 2025-01-06 is a Monday; Mon-Fri alarm fires but must stay enabled.
    fixed_now = datetime.datetime(2025, 1, 6, 7, 0, tzinfo=TZ)
    config = {
        "enabled": True,
        "time": "07:00",
        "device_name": "Living Room",
        "playlist_uri": "spotify:playlist:test",
        "alarm_volume": 50,
        "fade_in": False,
        "shuffle": False,
        "weekdays": [0, 1, 2, 3, 4],
        "last_known_devices": {},
    }
    transaction = _make_execute_env(monkeypatch, fixed_now, config)
    result = alarm.execute_alarm()
    assert result is True
    assert transaction.saved is None  # recurring alarm not auto-disabled


def test_execute_alarm_catchup_within_grace(monkeypatch):
    fixed_now = datetime.datetime(2025, 1, 1, 7, 2, tzinfo=TZ)

    class FixedDateTime(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return fixed_now.replace(tzinfo=None)
            return fixed_now.astimezone(tz)

    config = {
        "enabled": True,
        "time": "07:00",
        "device_name": "Living Room",
        "playlist_uri": "spotify:playlist:test",
        "alarm_volume": 50,
        "fade_in": False,
        "shuffle": False,
        "last_known_devices": {},
    }

    class DummyTransaction:
        def __init__(self):
            self._config = config.copy()
            self.saved = None

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def load(self):
            return self._config.copy()

        def save(self, cfg):
            self.saved = cfg.copy()

    transaction = DummyTransaction()

    monkeypatch.setattr(alarm.datetime, "datetime", FixedDateTime)
    monkeypatch.setattr(alarm, "load_config", lambda: config.copy())
    monkeypatch.setattr(alarm, "get_access_token", lambda: "token")
    monkeypatch.setattr(alarm, "get_device_id", lambda token, name: "device-123")
    monkeypatch.setattr(alarm, "set_volume", lambda *args, **kwargs: True)
    monkeypatch.setattr(alarm, "start_playback", lambda *args, **kwargs: True)
    monkeypatch.setattr(alarm, "config_transaction", lambda: transaction)
    monkeypatch.setattr(alarm, "start_snooze_session", lambda *args, **kwargs: True)

    result = alarm.execute_alarm(
        catchup_grace_seconds=600,
    )
    assert result is True
    assert transaction.saved is not None
    assert transaction.saved["enabled"] is False


def test_execute_alarm_does_not_fire_early(monkeypatch):
    # 06:58:30 for a 07:00 alarm: 90s early. The catch-up grace is for LATE
    # alarms only and must never fire early (firing early also re-fired until the
    # wall clock passed the scheduled time).
    fixed_now = datetime.datetime(2025, 1, 1, 6, 58, 30, tzinfo=TZ)
    config = {
        "enabled": True,
        "time": "07:00",
        "device_name": "Living Room",
        "playlist_uri": "spotify:playlist:test",
        "alarm_volume": 50,
        "fade_in": False,
        "shuffle": False,
        "last_known_devices": {},
    }
    _make_execute_env(monkeypatch, fixed_now, config)
    result = alarm.execute_alarm(catchup_grace_seconds=600)
    assert result is False


def test_window_open_delay_opens_at_alarm_time():
    from src.core.alarm_scheduler import LOCAL_TZ, AlarmScheduler

    sched = AlarmScheduler()
    now = datetime.datetime.now(tz=LOCAL_TZ)

    # Future alarm: sleep the FULL remaining time (open AT T), not 0 (open early).
    future = now + datetime.timedelta(seconds=90)
    assert sched._window_open_delay(future, now=now) == pytest.approx(90.0, abs=0.5)

    # Missed alarm: open immediately so catch-up still works.
    past = now - datetime.timedelta(seconds=120)
    assert sched._window_open_delay(past, now=now) == 0.0


def test_pending_state_alarm_handles_recent_miss(monkeypatch):
    from src.core.alarm_scheduler import AlarmScheduler

    scheduler_instance = AlarmScheduler()
    scheduled_utc = datetime.datetime.now(tz=datetime.timezone.utc) - datetime.timedelta(seconds=120)
    scheduler_instance._state = {
        "scheduled_utc": scheduled_utc.isoformat(),
        "alarm_time": "07:00",
    }
    scheduler_instance._last_alarm_time = "07:00"

    pending = scheduler_instance._pending_state_alarm()
    assert pending is not None
    delta = (datetime.datetime.now(tz=datetime.timezone.utc) - pending.astimezone(datetime.timezone.utc)).total_seconds()
    assert delta == pytest.approx(120, abs=5)


def test_execute_alarm_failed_start_reports_failure(monkeypatch):
    # 2026-12-09 06:30: every /play returned 404, yet execute_alarm reported
    # success and armed a snooze session on the silence. A failed start must
    # return False (so the scheduler retries), arm nothing and leave a
    # one-time alarm enabled.
    fixed_now = datetime.datetime(2025, 1, 1, 7, 0, tzinfo=TZ)
    config = {
        "enabled": True,
        "time": "07:00",
        "device_name": "Living Room",
        "playlist_uri": "spotify:playlist:test",
        "alarm_volume": 50,
        "fade_in": False,
        "shuffle": False,
        "last_known_devices": {},
    }
    transaction = _make_execute_env(monkeypatch, fixed_now, config)
    monkeypatch.setattr(alarm, "start_playback", lambda *args, **kwargs: False)
    sessions = []
    monkeypatch.setattr(alarm, "start_snooze_session", lambda *a, **k: sessions.append(k) or True)
    probes = []
    monkeypatch.setattr(alarm, "log_alarm_probe", lambda probe, state, **kw: probes.append(state))

    assert alarm.execute_alarm() is False
    assert sessions == []
    assert transaction.saved is None
    assert "execute_start_failed" in probes
    assert "execute_playback_started" not in probes
    assert "execute_complete" not in probes


def test_execute_alarm_requires_audible_start(monkeypatch):
    # 2026-12-18 07:00: /play 204 but the device stayed paused, and the lenient
    # verification (progress_ms > 0) counted that as a start. The alarm must ask
    # for strict verification.
    fixed_now = datetime.datetime(2025, 1, 1, 7, 0, tzinfo=TZ)
    config = {
        "enabled": True,
        "time": "07:00",
        "device_name": "Living Room",
        "playlist_uri": "spotify:playlist:test",
        "alarm_volume": 50,
        "fade_in": False,
        "shuffle": False,
        "last_known_devices": {},
    }
    _make_execute_env(monkeypatch, fixed_now, config)
    calls = []
    monkeypatch.setattr(alarm, "start_playback", lambda *a, **k: calls.append(k) or True)

    assert alarm.execute_alarm() is True
    assert len(calls) == 1
    assert calls[0]["require_playing"] is True


def test_retry_delay_slows_down_once_past_trigger_window():
    from src.core.alarm_scheduler import (LATE_RETRY_INTERVAL_SECONDS, LOCAL_TZ,
                                          AlarmScheduler)

    sched = AlarmScheduler()
    now = datetime.datetime.now(tz=LOCAL_TZ)
    inside = sched._retry_delay(0, now - datetime.timedelta(seconds=30), now=now)
    assert inside < LATE_RETRY_INTERVAL_SECONDS
    late = sched._retry_delay(0, now - datetime.timedelta(seconds=200), now=now)
    assert late >= LATE_RETRY_INTERVAL_SECONDS


@pytest.mark.parametrize("seconds_late,expect_pending", [(590, True), (700, False)])
def test_unexecuted_alarm_stays_pending_until_catchup_grace(seconds_late, expect_pending):
    # A failed execution records no executed_utc, so the scheduler keeps
    # re-entering catch-up for the same alarm until CATCHUP_GRACE_SECONDS (600).
    from src.core.alarm_scheduler import CATCHUP_GRACE_SECONDS, AlarmScheduler

    assert CATCHUP_GRACE_SECONDS == 600
    sched = AlarmScheduler()
    scheduled_utc = datetime.datetime.now(tz=datetime.timezone.utc) - datetime.timedelta(seconds=seconds_late)
    sched._state = {"scheduled_utc": scheduled_utc.isoformat(), "alarm_time": "07:00"}
    sched._last_alarm_time = "07:00"
    assert (sched._pending_state_alarm() is not None) is expect_pending


def _expire(monkeypatch, config, next_alarm_is_retry=False, before=None):
    """Run the expiry of a missed 06:00 alarm against an in-memory config."""
    from contextlib import contextmanager

    from src.core import alarm_scheduler

    class _Transaction:
        def load(self):
            return dict(config)

        def save(self, new):
            config.clear()
            config.update(new)

    @contextmanager
    def fake_transaction():
        yield _Transaction()

    monkeypatch.setattr(alarm_scheduler, "config_transaction", fake_transaction)
    monkeypatch.setattr(alarm_scheduler, "log_alarm_probe", lambda *a, **k: None)
    monkeypatch.setattr(alarm_scheduler.AlarmScheduler, "_load_persisted_state", lambda self: {})
    sched = alarm_scheduler.AlarmScheduler()
    missed = datetime.datetime(2026, 1, 2, 6, 0, tzinfo=TZ)
    sched._missed_alarm = (missed, "06:00")
    if before:
        before(sched)
    return sched._expire_missed_single_alarm(
        missed if next_alarm_is_retry else missed + datetime.timedelta(days=1)
    )


def test_missed_single_alarm_is_disabled_after_catchup(monkeypatch):
    config = {"enabled": True, "time": "06:00", "weekdays": None}
    assert _expire(monkeypatch, config) is True
    assert config["enabled"] is False


def test_missed_single_alarm_stays_enabled_while_retrying(monkeypatch):
    config = {"enabled": True, "time": "06:00", "weekdays": None}
    assert _expire(monkeypatch, config, next_alarm_is_retry=True) is False
    assert config["enabled"] is True


@pytest.mark.parametrize("change", [{"weekdays": [0, 1]}, {"time": "07:00"}])
def test_missed_alarm_keeps_recurring_and_changed_alarms(monkeypatch, change):
    config = {"enabled": True, "time": "06:00", "weekdays": None, **change}
    assert _expire(monkeypatch, config) is False
    assert config["enabled"] is True


def test_missed_alarm_switched_off_and_on_again_is_a_new_alarm(monkeypatch):
    config = {"enabled": True, "time": "06:00", "weekdays": None}
    assert _expire(
        monkeypatch, config, before=lambda sched: sched._on_config_changed({**config, "enabled": False})
    ) is False
    assert config["enabled"] is True
