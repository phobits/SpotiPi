from __future__ import annotations

import base64

import pytest
from flask import request

from src.utils.rate_limiting import RateLimitRule, SimpleRateLimiter
from src.utils.request_security import is_same_origin_submission, resolve_cors_allow_origin


def _basic_auth_headers(username: str, password: str) -> dict[str, str]:
    token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def _remote_request() -> dict[str, str]:
    return {"REMOTE_ADDR": "10.0.0.42"}


def _public_request() -> dict[str, str]:
    return {"REMOTE_ADDR": "8.8.8.8"}


def test_private_network_protected_route_is_allowed_without_admin_auth(client):
    response = client.get("/api/settings/spotify", environ_overrides=_remote_request())

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["success"] is True


def test_public_protected_route_is_blocked_without_admin_auth(client):
    response = client.get("/api/settings/spotify", environ_overrides=_public_request())

    assert response.status_code == 403
    payload = response.get_json()
    assert payload["success"] is False
    assert payload["error_code"] == "admin_auth_required"


def test_remote_protected_route_accepts_basic_auth_and_persists_session(client, monkeypatch):
    monkeypatch.setenv("SPOTIPI_ADMIN_PASSWORD", "correct horse battery staple")

    response = client.get(
        "/api/settings",
        headers=_basic_auth_headers("spotipi", "correct horse battery staple"),
        environ_overrides=_public_request(),
    )

    assert response.status_code == 200

    follow_up = client.get("/api/settings/spotify", environ_overrides=_public_request())
    assert follow_up.status_code == 200


def test_public_settings_page_challenges_invalid_basic_auth(client, monkeypatch):
    monkeypatch.setenv("SPOTIPI_ADMIN_PASSWORD", "expected-secret")

    response = client.get(
        "/settings",
        headers=_basic_auth_headers("spotipi", "wrong-secret"),
        environ_overrides=_public_request(),
    )

    assert response.status_code == 401
    assert response.headers["WWW-Authenticate"].startswith('Basic realm="SpotiPi Admin"')


def test_public_api_returns_json_error_without_basic_auth_challenge(client, monkeypatch):
    monkeypatch.setenv("SPOTIPI_ADMIN_PASSWORD", "expected-secret")

    response = client.get(
        "/api/settings",
        environ_overrides=_public_request(),
    )

    assert response.status_code == 403
    assert "WWW-Authenticate" not in response.headers
    payload = response.get_json()
    assert payload["error_code"] == "admin_auth_required"


def test_cross_site_post_is_rejected_even_with_valid_admin_auth(client, monkeypatch):
    monkeypatch.setenv("SPOTIPI_ADMIN_PASSWORD", "csrf-test-secret")

    response = client.post(
        "/api/settings/cache/clear",
        headers={
            **_basic_auth_headers("spotipi", "csrf-test-secret"),
            "Origin": "https://evil.example",
        },
        environ_overrides=_public_request(),
    )

    assert response.status_code == 403
    payload = response.get_json()
    assert payload["success"] is False
    assert payload["error_code"] == "invalid_origin"


def test_remote_cli_request_without_origin_is_allowed_with_basic_auth(client, monkeypatch):
    monkeypatch.setenv("SPOTIPI_ADMIN_PASSWORD", "cli-secret")

    response = client.post(
        "/api/rate-limiting/reset",
        headers=_basic_auth_headers("spotipi", "cli-secret"),
        environ_overrides=_public_request(),
    )

    assert response.status_code == 200


def test_default_cors_does_not_allow_suffix_host_match(client):
    response = client.get("/healthz", headers={"Origin": "http://evilspotipi.local"})

    assert response.status_code == 200
    assert "Access-Control-Allow-Origin" not in response.headers


def test_default_cors_allows_exact_default_host(client):
    response = client.get("/healthz", headers={"Origin": "http://spotipi.local:3000"})

    assert response.status_code == 200
    assert response.headers["Access-Control-Allow-Origin"] == "http://spotipi.local:3000"


def test_wildcard_cors_does_not_satisfy_csrf_check(app, monkeypatch):
    """A wildcard read-CORS policy must NOT disable the same-origin/CSRF protection."""
    monkeypatch.setenv("SPOTIPI_CORS_ORIGINS", "*")

    # Cross-origin state-changing request is rejected despite the wildcard.
    with app.test_request_context(
        "/api/settings", method="POST", headers={"Origin": "https://evil.example"}
    ):
        assert is_same_origin_submission(request) is False

    # Same-origin state-changing request is still accepted.
    with app.test_request_context(
        "/api/settings", method="POST", base_url="http://localhost", headers={"Origin": "http://localhost"}
    ):
        assert is_same_origin_submission(request) is True


def test_wildcard_cors_still_echoes_origin_for_read_cors_header(app, monkeypatch):
    """The read CORS header still honors '*' (allow_wildcard default True)."""
    monkeypatch.setenv("SPOTIPI_CORS_ORIGINS", "*")

    with app.test_request_context("/healthz", headers={"Origin": "https://anything.example"}):
        assert (
            resolve_cors_allow_origin(request, request_origin="https://anything.example")
            == "https://anything.example"
        )
        # …but the CSRF-scoped resolution refuses to honor the wildcard.
        assert (
            resolve_cors_allow_origin(
                request, request_origin="https://anything.example", allow_wildcard=False
            )
            is None
        )


def test_rate_limiter_ignores_spoofed_forwarded_for_by_default(app):
    limiter = SimpleRateLimiter()
    limiter.add_rule(RateLimitRule("strict_test", 2, 60.0, 30.0))

    for forwarded_for in ("198.51.100.10", "198.51.100.11"):
        with app.test_request_context(
            "/healthz",
            headers={"X-Forwarded-For": forwarded_for},
            environ_overrides={"REMOTE_ADDR": "10.0.0.10"},
        ):
            status = limiter.check_rate_limit("strict_test")
            assert status.is_blocked is False

    with app.test_request_context(
        "/healthz",
        headers={"X-Forwarded-For": "198.51.100.12"},
        environ_overrides={"REMOTE_ADDR": "10.0.0.10"},
    ):
        blocked = limiter.check_rate_limit("strict_test")

    assert blocked.is_blocked is True


def test_rate_limiter_can_trust_configured_proxy_headers(app, monkeypatch):
    monkeypatch.setenv("SPOTIPI_TRUST_PROXY_HEADERS", "1")
    monkeypatch.setenv("SPOTIPI_TRUSTED_PROXIES", "10.0.0.10")

    limiter = SimpleRateLimiter()
    limiter.add_rule(RateLimitRule("strict_test", 2, 60.0, 30.0))

    with app.test_request_context(
        "/healthz",
        headers={"X-Forwarded-For": "198.51.100.20"},
        environ_overrides={"REMOTE_ADDR": "10.0.0.10"},
    ):
        first = limiter.check_rate_limit("strict_test")

    with app.test_request_context(
        "/healthz",
        headers={"X-Forwarded-For": "198.51.100.21"},
        environ_overrides={"REMOTE_ADDR": "10.0.0.10"},
    ):
        second = limiter.check_rate_limit("strict_test")

    with app.test_request_context(
        "/healthz",
        headers={"X-Forwarded-For": "198.51.100.20"},
        environ_overrides={"REMOTE_ADDR": "10.0.0.10"},
    ):
        third = limiter.check_rate_limit("strict_test")

    assert first.is_blocked is False
    assert second.is_blocked is False
    assert third.is_blocked is False


_LAN = {"REMOTE_ADDR": "192.168.1.50"}


@pytest.mark.parametrize("origin", ["https://evil.example", "http://pi5.local:8090", "null", "http://[", "http://x:abc"])
def test_trusted_lan_client_cannot_be_driven_by_foreign_origin(client, origin):
    """LAN trust skips the admin login, not the CSRF check."""
    response = client.post(
        "/api/settings/cache/clear",
        base_url="http://pi5.local:5000",
        headers={"Origin": origin},
        environ_overrides=_LAN,
    )

    assert response.status_code == 403
    assert response.get_json()["error_code"] == "invalid_origin"


@pytest.mark.parametrize("host", ["pi5.local:5000", "192.168.1.10:5000", "[fd00::1]:5000"])
def test_trusted_lan_client_same_origin_post_is_allowed(client, host):
    response = client.post(
        "/api/rate-limiting/reset",
        base_url=f"http://{host}",
        headers={"Origin": f"http://{host}"},
        environ_overrides=_LAN,
    )

    assert response.status_code == 200


def test_trusted_lan_script_without_origin_is_allowed(client):
    response = client.post("/api/rate-limiting/reset", environ_overrides=_LAN)

    assert response.status_code == 200


def test_oauth_callback_accepts_cross_site_redirect_from_spotify(client):
    """Spotify redirects here cross-site; the handler's own state check must decide."""
    response = client.get(
        "/api/settings/spotify/oauth/callback?state=forged&error=attacker-text",
        headers={"Referer": "https://accounts.spotify.com/", "Sec-Fetch-Site": "cross-site"},
        environ_overrides=_LAN,
    )

    assert response.status_code == 302
    with client.session_transaction() as sess:
        assert "Invalid OAuth state" in sess["error_message"]


@pytest.mark.parametrize("host", ["evil.example:5000", "pi5.local.evil.example", "192.168.1.10.evil.example"])
def test_foreign_host_header_is_rejected(client, host):
    response = client.get("/api/settings/spotify", base_url=f"http://{host}", environ_overrides=_LAN)

    assert response.status_code == 403
    assert response.get_json()["error_code"] == "invalid_host"


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1:5000", "pi5", "pi5.local:5000", "PI5.local", "[::1]:5000"])
def test_local_host_names_are_accepted(client, host):
    assert client.get("/healthz", base_url=f"http://{host}").status_code == 200


@pytest.mark.parametrize(
    "name, value",
    [
        ("SPOTIPI_ALLOWED_HOSTS", "other.example.org, alarm.example.org"),
        ("SPOTIPI_ALLOWED_HOSTS", "Alarm.example.org:5000"),
        ("SPOTIPI_DEFAULT_HOST", "http://alarm.example.org:5000"),
        ("SPOTIPI_SPOTIFY_REDIRECT_URI", "https://alarm.example.org/api/settings/spotify/oauth/callback"),
    ],
)
def test_configured_host_name_is_accepted(client, monkeypatch, name, value):
    monkeypatch.setenv(name, value)

    assert client.get("/healthz", base_url="http://alarm.example.org").status_code == 200


def test_failed_manual_alarm_reports_reason_instead_of_crashing(client, monkeypatch):
    from src.routes import alarm
    from src.services import ServiceResult

    class _FailingAlarm:
        def execute_alarm_now(self):
            return ServiceResult(success=False, message="no device", error_code="execution_failed")

    monkeypatch.setattr(alarm, "get_service", lambda _name: _FailingAlarm())
    response = client.post("/api/alarm/execute", environ_overrides=_LAN)

    assert response.status_code == 400
    assert response.get_json()["message"] == "no device"
