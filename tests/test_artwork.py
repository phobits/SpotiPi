"""Cover artwork is resolved from the saved Spotify URI, not from per-browser storage."""

from __future__ import annotations

import pytest

import src.api.spotify as spotify_api
from src.app import app
from src.routes import music as music_routes

ID = "37i9dQZF1DXcBWIGoYBM5M"
IMAGES = [
    {"url": "https://i.scdn.co/image/large", "width": 640},
    {"url": "https://i.scdn.co/image/medium", "width": 300},
]


class _Response:
    def __init__(self, status_code, payload=None):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload


@pytest.fixture(autouse=True)
def _clear_cache():
    spotify_api._artwork_cache.clear()
    yield
    spotify_api._artwork_cache.clear()


@pytest.mark.parametrize(
    ("kind", "payload", "path"),
    [
        ("playlist", IMAGES, f"/v1/playlists/{ID}/images"),
        ("playlist", [{"url": "https://i.scdn.co/image/medium", "width": None}], f"/v1/playlists/{ID}/images"),
        ("album", {"images": IMAGES}, f"/v1/albums/{ID}"),
        ("artist", {"images": IMAGES}, f"/v1/artists/{ID}"),
        ("track", {"album": {"images": IMAGES}}, f"/v1/tracks/{ID}"),
    ],
)
def test_artwork_is_resolved_per_kind_and_cached(monkeypatch, kind, payload, path):
    calls = []

    def fake_request(method, url, **kwargs):
        calls.append(url)
        return _Response(200, payload)

    monkeypatch.setattr(spotify_api, "_spotify_request", fake_request)
    uri = f"spotify:{kind}:{ID}"

    assert spotify_api.get_artwork_url("a", uri) == "https://i.scdn.co/image/medium"
    assert spotify_api.get_artwork_url("b", uri) == "https://i.scdn.co/image/medium"
    assert len(calls) == 1
    assert calls[0].endswith(path)


def _count_status(monkeypatch, status):
    calls = []
    monkeypatch.setattr(
        spotify_api, "_spotify_request", lambda method, url, **kw: calls.append(url) or _Response(status, {})
    )
    return calls


def test_missing_artwork_is_cached(monkeypatch):
    calls = _count_status(monkeypatch, 404)
    assert spotify_api.get_artwork_url("a", f"spotify:playlist:{ID}") is None
    assert spotify_api.get_artwork_url("a", f"spotify:playlist:{ID}") is None
    assert len(calls) == 1


def test_temporary_failure_is_reported_and_not_cached(monkeypatch):
    calls = _count_status(monkeypatch, 429)
    monkeypatch.setattr(music_routes, "get_access_token", lambda: "token")
    with app.test_client() as client:
        for _ in range(2):
            assert client.get(f"/api/artwork?uri=spotify:playlist:{ID}").status_code == 503
    assert len(calls) == 2


def test_artwork_route(monkeypatch):
    monkeypatch.setattr(music_routes, "get_access_token", lambda: "token")
    monkeypatch.setattr(music_routes, "get_artwork_url", lambda token, uri: "https://i.scdn.co/image/x")

    with app.test_client() as client:
        ok = client.get(f"/api/artwork?uri=spotify:playlist:{ID}")
        assert ok.status_code == 200
        assert ok.get_json()["data"]["image_url"] == "https://i.scdn.co/image/x"

        for bad in ("", "spotify:playlist:../../me", f"https://open.spotify.com/playlist/{ID}"):
            assert client.get("/api/artwork", query_string={"uri": bad}).status_code == 400

        monkeypatch.setattr(music_routes, "get_access_token", lambda: None)
        assert client.get(f"/api/artwork?uri=spotify:playlist:{ID}").status_code == 401
