# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What is SpotiPi

Spotify alarm clock and sleep timer for Raspberry Pi. Flask backend + Preact/TypeScript frontend, dashboard-first SPA. Targets Pi Zero W (low CPU/memory) but runs on any platform.

## Commands

```bash
# Backend
source .venv/bin/activate
pip install -r requirements.txt
pytest                                # run all tests
pytest tests/test_api_contract.py     # single file
pytest -k "alarm"                     # pattern match

# Frontend
npm install
npm run build                         # production build (esbuild)
npm run build:dev                     # dev build (source maps)
npm run watch                         # watch mode
npm run typecheck                     # TypeScript check
npm run budget:check                  # performance budget
npm run test:e2e                      # Playwright E2E tests

# Local dev server
./scripts/local_server.sh start       # port 5001
./scripts/local_server.sh stop
./scripts/local_server.sh logs -f

# Deploy to the live Pi (pi5, Docker); deploys what is pushed, not the working tree
./scripts/deploy_docker.sh --check    # read-only: running version + pending commits
./scripts/deploy_docker.sh            # pull, rebuild, wait for the new version on /healthz
# scripts/deploy_to_pi.sh.example is the rsync/systemd variant for non-Docker installations

# Docker (Raspberry Pi 5, see Readme "Docker Setup")
docker compose up -d --build          # Dockerfile + compose.yaml, data in ./data, env in spotipi.env
pytest tests/test_docker_assets.py    # keeps Dockerfile/compose/entrypoint consistent
```

## Quality gates before finishing

- `pytest` for any backend change
- `npm run typecheck && npm run build && npm run budget:check` for frontend changes
- `npm run test:e2e` if UI behavior changed
- Commit rebuilt `static/dist/` together with frontend source changes (Pi can't rebuild)

## Shipping

`/ship-it` (the global workflow) reads this section. Requirements for a SpotiPi release:

- **Pre-ship gates:** the quality gates above — `pytest`; for `frontend/src/` changes also
  `npm run typecheck && npm run build && npm run budget:check`, commit the rebuilt `static/dist/`,
  and run `npm run screenshot:readme` (updates `docs/images/spotipi.png`).
- **Version source of truth:** `src/version.py` (`VERSION` string **and** the `VERSION_INFO`
  major/minor/patch fields). Mirror the version in the title line of `Readme.MD`
  (`# SpotiPi (vX.Y.Z)`) and `AGENTS.md` (`# SpotiPi Agent Guidelines (vX.Y.Z)`), and add a
  `CHANGELOG.md` entry. The frontend footer reads it from the server-injected bootstrap payload
  (`bootstrap.app.version`, set in `src/routes/main.py` from `version.py`), and the `/healthz`
  endpoint returns it — no frontend rebuild needed for a version change.
- **Post-push deploy: `/ship-it` runs `./scripts/deploy_docker.sh`** after a successful push, without
  asking (released by Michi 2026-12-22). Condition: the pushed commits touch something that ends up in
  the container: `src/`, `static/`, `templates/`, `run.py`, `requirements.txt`,
  `config/default_config.json`, `scripts/run_alarm.sh`, `Dockerfile`, `.dockerignore`, `compose.yaml` or
  `deploy/docker/`. Otherwise skip it and say so. Exit code 0 means the new version answers on
  `/healthz`; anything else is a failed deploy: report it with the printed way back, do not roll back
  on your own. The script never touches the Pi's `data/` (config, cache, secrets). Never use the rsync
  script `deploy_to_pi.sh` for pi5: it targets the old systemd installation, and stale per-machine
  copies of it wiped the live alarm config twice (2026-06-15 and 2026-06-17).

## Architecture

**Backend layers** (keep route handlers thin, logic goes deeper):
- `run.py` -> `src/app.py` (Flask factory)
- `src/routes/` - Flask blueprints (thin HTTP layer)
- `src/services/` - business logic, returns `ServiceResult`
- `src/core/` - alarm scheduler, sleep timer entities
- `src/api/spotify.py` + `src/api/http.py` - Spotify Web API client with retry/backoff

**Frontend** (`frontend/src/` -> built to `static/dist/`):
- Preact SPA, esbuild bundler, TypeScript
- `app.tsx` - main app component
- `hooks/` - state management (polling, playback, settings, etc.)
- `lib/api.ts` - fetch wrappers; `lib/types.ts` - interfaces; `lib/view_models.ts` - form state
- New frontend logic goes in `frontend/src/`, NOT in legacy `static/js/modules/`

**Config & thread safety:**
- Never mutate config directly; use `load_config()`, `save_config()`, `config_transaction()`
- Thread-safe helpers in `src/utils/thread_safety.py`
- Secrets live at `~/.spotipi/.env` (canonical), repo `.env` is dev-only override

**Key contract:** `GET /api/dashboard/status` and `GET /playback_status` return `202` while snapshot data is `pending` or `auth_required`. Don't break this.

## Canonical rules

`AGENTS.md` is the authoritative AI instruction file for this repo. It covers Pi guardrails, security, logging, testing, and change checklists. If anything here conflicts with `AGENTS.md`, AGENTS.md wins.
