const AxeBuilder = require("@axe-core/playwright").default;
const { expect, test } = require("@playwright/test");

const BOOTSTRAP_SCRIPT_RE = /(<script id="spotipi-bootstrap" type="application\/json">)([\s\S]*?)(<\/script>)/;

async function gotoWithBootstrapOverride(page, overrideBootstrap, { go = true } = {}) {
  await page.route("**/*", async (route, request) => {
    const url = new URL(request.url());
    if (request.resourceType() !== "document" || url.pathname !== "/") {
      await route.fallback();
      return;
    }

    const response = await route.fetch();
    const html = await response.text();
    const match = html.match(BOOTSTRAP_SCRIPT_RE);
    if (!match) {
      await route.fulfill({ response, body: html });
      return;
    }

    const bootstrap = JSON.parse(match[2]);
    const nextBootstrap = overrideBootstrap(bootstrap);
    const bootstrapJson = JSON.stringify(nextBootstrap).replace(/</g, "\\u003c");
    const patchedHtml = html.replace(BOOTSTRAP_SCRIPT_RE, `$1${bootstrapJson}$3`);
    await route.fulfill({ response, body: patchedHtml });
  });

  if (go) {
    await page.goto("/");
  }
}

async function gotoWithDashboardOverride(page, overrideDashboard) {
  // The SPA now polls /api/dashboard/status eagerly on mount (and fast-retries while a
  // snapshot is still warming), so the injected bootstrap dashboard would otherwise be
  // overwritten by the live dev-server response within milliseconds. Mock the endpoint to
  // echo back the same overridden dashboard, keeping the injected state stable for the
  // assertions. The returned `state` is mutable so tests that persist a change (e.g. the
  // inline alarm toggle, which is bound to dashboard state) can keep the polled response
  // consistent with what they just saved.
  const state = { dashboard: null };

  await gotoWithBootstrapOverride(
    page,
    (bootstrap) => {
      state.dashboard = overrideDashboard(bootstrap.dashboard);
      return { ...bootstrap, dashboard: state.dashboard };
    },
    { go: false }
  );

  await page.route("**/api/dashboard/status**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true, data: state.dashboard })
    });
  });

  await page.goto("/");
  return state;
}

test("dashboard shell renders primary surfaces without critical accessibility issues", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByTestId("player-card")).toBeVisible();
  await expect(page.getByTestId("alarm-card")).toBeVisible();
  await expect(page.getByTestId("play-card")).toBeVisible();

  const results = await new AxeBuilder({ page }).analyze();
  const blockingViolations = results.violations.filter((violation) =>
    ["serious", "critical"].includes(violation.impact || "")
  );

  expect(blockingViolations).toEqual([]);
});

test("sleep tile is hidden when sleep feature is disabled", async ({ page }) => {
  await gotoWithBootstrapOverride(page, (bootstrap) => ({
    ...bootstrap,
    settings: {
      ...bootstrap.settings,
      feature_flags: {
        ...bootstrap.settings.feature_flags,
        sleep_timer: false
      }
    }
  }));

  await expect(page.getByTestId("sleep-card")).toHaveCount(0);
});

test("sleep tile is visible when sleep feature is enabled", async ({ page }) => {
  await gotoWithBootstrapOverride(page, (bootstrap) => ({
    ...bootstrap,
    settings: {
      ...bootstrap.settings,
      feature_flags: {
        ...bootstrap.settings.feature_flags,
        sleep_timer: true
      }
    }
  }));

  await expect(page.getByTestId("sleep-card")).toBeVisible();
});

test("settings surface opens from the header action", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("settings-trigger").click();
  await expect(page.getByTestId("settings-sheet")).toBeVisible();
});

test("settings surface exposes Spotify credential controls", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("settings-trigger").click();
  await expect(page.getByTestId("settings-sheet")).toBeVisible();
  await expect(page.locator("#spotify-client-id")).toBeVisible();
  await expect(page.locator("#spotify-client-secret")).toBeVisible();
  await expect(page.locator("#spotify-refresh-token")).toBeVisible();
  await expect(
    page.locator("#settings-sheet").getByRole("button", { name: /connect spotify|mit spotify verbinden/i })
  ).toBeVisible();
});

test("alarm flow opens from the primary action card", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("alarm-card").click();
  await expect(page.getByTestId("alarm-sheet")).toBeVisible();
});

test("alarm card shows time, speaker and selected music", async ({ page }) => {
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    alarm: {
      ...dashboard.alarm,
      enabled: true,
      time: "06:00",
      device_name: "Schlafzimmer",
      playlist_uri: "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
      playlist_name: "Morning Energy"
    }
  }));

  const alarmCard = page.getByTestId("alarm-card");
  await expect(alarmCard).toContainText("06:00");
  await expect(alarmCard).toContainText("Schlafzimmer");
  await expect(alarmCard).toContainText("Morning Energy");
});

test("alarm sheet surfaces recently picked playlists from localStorage", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "spotipi.recents.alarm",
      JSON.stringify({
        v: 1,
        items: [
          {
            uri: "spotify:playlist:test-recent-1",
            name: "Wake Up Mix",
            image_url: null,
            meta: "phobo",
            type: "playlist",
            picked_at: Date.now()
          }
        ]
      })
    );
  });

  await page.goto("/");
  await page.getByTestId("alarm-card").click();
  await expect(page.getByTestId("alarm-sheet")).toBeVisible();

  await page.getByTestId("music-row").click();

  const recents = page.locator('#alarm-sheet [data-testid="library-recents"]');
  await expect(recents).toBeVisible();
  await expect(recents).toContainText("Wake Up Mix");

  // Escape leaves the music view first and only then closes the sheet.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("alarm-sheet")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#alarm-sheet")).toBeHidden();
});

test("alarm weekday picker sends selected weekdays to the backend", async ({ page }) => {
  let savedWeekdays;

  // Ensure the save handler's guards pass (needs a device + valid time).
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    alarm: {
      ...dashboard.alarm,
      enabled: false,
      time: "07:00",
      device_name: "Test Speaker",
      weekdays: []
    }
  }));

  // Registered AFTER the bootstrap catch-all so this handler wins for /save_alarm
  // (Playwright runs the most recently registered matching route first).
  await page.route("**/save_alarm", async (route, request) => {
    const params = new URLSearchParams(request.postData() || "");
    savedWeekdays = JSON.parse(params.get("weekdays") || "null");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        message: "ok",
        data: {
          enabled: false,
          time: "07:00",
          alarm_volume: 20,
          next_alarm: "",
          playlist_uri: "",
          device_name: "Test Speaker",
          fade_in: false,
          shuffle: false,
          weekdays: savedWeekdays
        }
      })
    });
  });

  await page.getByTestId("alarm-card").click();
  await expect(page.getByTestId("alarm-sheet")).toBeVisible();

  const picker = page.locator("#alarm-sheet .weekday-picker");
  await expect(picker).toBeVisible();

  // The label sums up the selection; no days means a single-use alarm.
  await expect(picker).toContainText(/once|einmal/i);
  for (const day of [/^(Mo|Mon)$/, /^(Di|Tue)$/, /^(Mi|Wed)$/, /^(Do|Thu)$/, /^(Fr|Fri)$/]) {
    await picker.locator(".weekday-chip", { hasText: day }).click();
  }
  await expect.poll(() => savedWeekdays).toEqual([0, 1, 2, 3, 4]);
  await expect(picker).toContainText(/weekdays|werktags/i);

  const saturday = picker.locator(".weekday-chip", { hasText: /^(Sa|Sat)$/ });
  await saturday.click();
  await expect.poll(() => savedWeekdays).toEqual([0, 1, 2, 3, 4, 5]);
  await expect(saturday).toHaveAttribute("aria-pressed", "true");
  await saturday.click();
  await expect.poll(() => savedWeekdays).toEqual([0, 1, 2, 3, 4]);
});

test("alarm card inline toggle saves enabled state without opening the sheet", async ({ page }) => {
  let savedEnabled;

  // Needs a valid device + time so the save handler's activation guards pass.
  const state = await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    alarm: {
      ...dashboard.alarm,
      enabled: true,
      time: "07:00",
      device_name: "Test Speaker",
      playlist_uri: "spotify:playlist:inline-toggle",
      playlist_name: "Wake Mix",
      weekdays: []
    }
  }));

  await page.route("**/save_alarm", async (route, request) => {
    const params = new URLSearchParams(request.postData() || "");
    savedEnabled = params.get("enabled");
    // Keep the polled dashboard consistent with the persisted toggle so a background
    // refresh can't flip the inline toggle back to its injected (enabled) state.
    state.dashboard = {
      ...state.dashboard,
      alarm: { ...state.dashboard.alarm, enabled: savedEnabled === "on" }
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        message: "ok",
        data: {
          enabled: savedEnabled === "on",
          time: "07:00",
          alarm_volume: 20,
          next_alarm: "",
          playlist_uri: "spotify:playlist:inline-toggle",
          playlist_name: "Wake Mix",
          device_name: "Test Speaker",
          fade_in: false,
          shuffle: false,
          weekdays: []
        }
      })
    });
  });

  const toggle = page.getByTestId("alarm-enable-toggle");
  const toggleInput = toggle.locator("input");
  await expect(toggleInput).toBeChecked();

  // Turning the alarm off persists enabled=off and must NOT open the alarm sheet.
  await toggle.click();
  await expect.poll(() => savedEnabled).toBe("off");
  await expect(page.getByTestId("alarm-sheet")).toBeHidden();
  await expect(toggleInput).not.toBeChecked();
});

test("sheet closes with Escape and restores focus to trigger", async ({ page }) => {
  await page.goto("/");

  const trigger = page.getByTestId("settings-trigger");
  await trigger.focus();
  await trigger.click();

  const sheet = page.locator("#settings-sheet");
  await expect(sheet).toBeVisible();

  await expect.poll(async () => page.evaluate(() => {
    const active = document.activeElement;
    const dialog = document.querySelector("#settings-sheet");
    return Boolean(active && dialog && dialog.contains(active));
  })).toBeTruthy();

  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect.poll(async () => page.evaluate(() => {
    const active = document.activeElement;
    const trigger = document.querySelector('[data-testid="settings-trigger"]');
    return active === trigger;
  })).toBeTruthy();
});

test("custom dropdown closes with Escape and restores focus to its trigger", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("settings-trigger").click();
  await expect(page.getByTestId("settings-sheet")).toBeVisible();

  const languageSelect = page.locator("#settings-language");
  const trigger = languageSelect.locator(".device-dropdown-trigger");
  const listbox = languageSelect.locator('[role="listbox"]');

  await trigger.click();
  await expect(listbox).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  await page.keyboard.press("Escape");

  await expect(listbox).toBeHidden();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect.poll(async () => page.evaluate(() => {
    const active = document.activeElement;
    const trigger = document.querySelector("#settings-language .device-dropdown-trigger");
    return active === trigger;
  })).toBeTruthy();
});

test("sheet traps keyboard focus", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("alarm-card").click();
  await expect(page.getByTestId("alarm-sheet")).toBeVisible();
  await expect.poll(async () => page.evaluate(() => {
    const active = document.activeElement;
    const dialog = document.querySelector("#alarm-sheet");
    return Boolean(active && dialog && dialog.contains(active));
  })).toBeTruthy();

  for (let i = 0; i < 20; i += 1) {
    await page.keyboard.press("Tab");
  }

  const focusStaysInside = await page.evaluate(() => {
    const active = document.activeElement;
    const dialog = document.querySelector("#alarm-sheet");
    return Boolean(active && dialog && dialog.contains(active));
  });
  expect(focusStaysInside).toBeTruthy();
});

test("open sheet locks document scroll and uses internal sheet scroll container", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("settings-trigger").click();
  await expect(page.getByTestId("settings-sheet")).toBeVisible();
  await expect.poll(async () => page.evaluate(() => getComputedStyle(document.body).overflow)).toBe("hidden");
  await expect.poll(async () => page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe("hidden");

  const styles = await page.evaluate(() => {
    const sheetBody = document.querySelector("#settings-sheet .sheet-body");
    const sheetBackdrop = document.querySelector(".sheet-backdrop");
    return {
      bodyOverflow: getComputedStyle(document.body).overflow,
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      sheetBodyOverflowY: sheetBody ? getComputedStyle(sheetBody).overflowY : "",
      backdropOverflow: sheetBackdrop ? getComputedStyle(sheetBackdrop).overflow : ""
    };
  });

  expect(styles.bodyOverflow).toBe("hidden");
  expect(styles.htmlOverflow).toBe("hidden");
  expect(["auto", "scroll"]).toContain(styles.sheetBodyOverflowY);
  expect(styles.backdropOverflow).toBe("hidden");
});

test("settings sheet content does not overflow horizontally on small screens", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("settings-trigger").click();
  await expect(page.getByTestId("settings-sheet")).toBeVisible();

  const overflowing = await page.evaluate(() => {
    const selectors = [
      "#settings-sheet .sheet-header",
      "#settings-sheet .sheet-body",
      "#settings-sheet .sheet-stack",
      "#settings-sheet .settings-group",
      "#settings-sheet .account-card",
      "#settings-sheet .sheet-actions",
      "#settings-sheet .toggle-field"
    ];

    return selectors.flatMap((selector) =>
      Array.from(document.querySelectorAll(selector)).flatMap((element) => {
        const htmlElement = /** @type {HTMLElement} */ (element);
        const style = getComputedStyle(htmlElement);
        if (style.display === "none" || style.visibility === "hidden") {
          return [];
        }

        if (htmlElement.scrollWidth <= htmlElement.clientWidth + 1) {
          return [];
        }

        return [`${selector}:${htmlElement.scrollWidth}>${htmlElement.clientWidth}`];
      })
    );
  });

  expect(overflowing).toEqual([]);
});

test("credential toggles switch aria-pressed and stored preview value", async ({ page }) => {
  await page.route("**/api/settings/spotify", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.data.credentials.client_id.set = true;
    payload.data.credentials.client_id.value = "demo-client-id-1234";
    payload.data.credentials.client_id.masked = "demo...1234";
    payload.data.credentials.client_secret.set = true;
    payload.data.credentials.client_secret.masked = "abcd...wxyz";
    payload.data.credentials.refresh_token.set = true;
    payload.data.credentials.refresh_token.masked = "tokn...z999";
    await route.fulfill({ response, json: payload });
  });

  await page.goto("/");
  await page.getByTestId("settings-trigger").click();
  await expect(page.getByTestId("settings-sheet")).toBeVisible();

  const clientIdToggle = page.locator('button[aria-controls*="spotify-client-id"]');
  const clientIdDisplay = page.locator("#spotify-client-id-display");
  const secretToggle = page.locator('button[aria-controls*="spotify-client-secret"]');
  const secretDisplay = page.locator("#spotify-client-secret-display");

  await expect(clientIdDisplay).toHaveText("************");
  await expect(clientIdToggle).toHaveAttribute("aria-pressed", "false");
  await expect(secretToggle).toHaveAttribute("aria-pressed", "false");
  await expect(secretDisplay).toHaveText("************");

  await clientIdToggle.click();
  await expect(clientIdToggle).toHaveAttribute("aria-pressed", "true");
  await expect(clientIdDisplay).toHaveText("demo-client-id-1234");

  await secretToggle.click();
  await expect(secretToggle).toHaveAttribute("aria-pressed", "true");
  await expect(secretDisplay).toHaveText("abcd...wxyz");
});

test("library picker supports keyboard tab switching and offline retry state", async ({ page }) => {
  await page.goto("/");

  await page.getByTestId("play-card").click();
  await expect(page.locator("#play-sheet")).toBeVisible();
  await expect(page.getByRole("button", { name: /start playback|wiedergabe starten/i })).toHaveCount(0);

  const tabs = page.locator("#play-sheet [role='tab']");
  await tabs.nth(0).evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });

  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");

  await page.context().setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));

  const offlineCard = page.locator("#play-sheet .library-picker .state-card");
  await expect(offlineCard).toContainText(/offline|offline-modus/i);
  await offlineCard.getByRole("button").click();
  await expect(offlineCard).toContainText(/offline|offline-modus/i);
});

test("search does not refetch unchanged query on unrelated rerenders", async ({ page }) => {
  let searchCalls = 0;

  await page.route("**/api/music-search**", async (route) => {
    searchCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        timestamp: "2026-01-01T00:00:00.000Z",
        request_id: `search-${searchCalls}`,
        data: {
          query: "red ho",
          types: ["track", "album", "artist", "playlist"],
          results: {
            tracks: [
              {
                uri: "spotify:track:1",
                name: "Can't Stop",
                artist: "Red Hot Chili Peppers",
                type: "track"
              }
            ],
            albums: [],
            artists: [],
            playlists: []
          },
          total: 1
        }
      })
    });
  });

  await page.goto("/");
  await page.getByTestId("play-card").click();
  await expect(page.locator("#play-sheet")).toBeVisible();

  const searchInput = page.locator("#play-sheet input[type='search']");
  await searchInput.fill("red ho");

  await expect.poll(() => searchCalls, { timeout: 10000 }).toBe(1);
  await expect(page.locator("#play-sheet .library-results")).toContainText("Can't Stop");
  await page.waitForTimeout(2600);

  expect(searchCalls).toBe(1);
});

test("initial load stays within runtime budget and avoids legacy assets", async ({ page }) => {
  const requestUrls = [];
  page.on("requestfinished", (request) => {
    requestUrls.push(request.url());
  });

  await page.goto("/");
  await expect(page.getByTestId("player-card")).toBeVisible();
  await page.waitForTimeout(1800);

  const apiCalls = requestUrls.filter((url) => url.includes("/api/")).length;
  expect(apiCalls).toBeLessThanOrEqual(4);

  const legacyAssetRequests = requestUrls.filter(
    (url) => url.includes("/static/js/main.js") || url.includes("/static/js/modules/")
  );
  expect(legacyAssetRequests).toEqual([]);

  const timing = await page.evaluate(() => {
    const navEntry = performance.getEntriesByType("navigation")[0];
    return navEntry && typeof navEntry.domInteractive === "number"
      ? navEntry.domInteractive
      : 0;
  });

  expect(timing).toBeGreaterThan(0);
  expect(timing).toBeLessThanOrEqual(7000);
});

test("player keeps idle copy when playback snapshot is stale but already hydrated", async ({ page }) => {
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    playback_status: "empty",
    playback: {
      ...dashboard.playback,
      current_track: null,
      is_playing: false
    },
    hydration: {
      ...dashboard.hydration,
      playback: {
        ...dashboard.hydration.playback,
        pending: true,
        has_data: true
      }
    }
  }));

  const playerCard = page.getByTestId("player-card");
  await expect(playerCard).not.toContainText(/spotify is waking up|spotify wacht auf/i);
  await expect(playerCard).toContainText(/nothing playing|gerade läuft nichts/i);
});

test("player shows waking copy only during initial playback hydration", async ({ page }) => {
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    playback_status: "pending",
    playback: {
      ...dashboard.playback,
      current_track: null,
      is_playing: false
    },
    hydration: {
      ...dashboard.hydration,
      playback: {
        ...dashboard.hydration.playback,
        pending: true,
        has_data: false
      }
    }
  }));

  await expect(page.getByTestId("player-card")).toContainText(/spotify is waking up|spotify wacht auf/i);
});

test("player shows dummy cover when no artwork is available", async ({ page }) => {
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    playback_status: "empty",
    playback: {
      ...dashboard.playback,
      current_track: null,
      is_playing: false
    }
  }));

  await expect(page.getByTestId("player-fallback-artwork")).toBeVisible();
});

test("player shows track artwork when image is available", async ({ page }) => {
  await page.route("https://example.com/cover.jpg", (route) =>
    route.fulfill({ path: "static/icons/icon-pwa-dark-192.png" })
  );
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    playback_status: "ready",
    playback: {
      ...dashboard.playback,
      current_track: {
        name: "Demo Track",
        artist: "Demo Artist",
        album_image: "https://example.com/cover.jpg"
      },
      is_playing: true
    }
  }));

  await expect(page.getByTestId("player-fallback-artwork")).toHaveCount(0);
  await expect(page.locator("[data-testid='player-card'] .player-artwork img")).toBeVisible();
});

test("play and pause are reachable on a phone without scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    playback_status: "ready",
    alarm: { ...dashboard.alarm, enabled: true, time: "06:00", weekdays: [] },
    playback: { current_track: { name: "Demo Track", artist: "Demo Artist" }, is_playing: true }
  }));

  const pause = page.getByRole("button", { name: "Pause", exact: true });
  await expect(pause).toBeInViewport({ ratio: 1 });
});

test("alarm cover comes from Spotify when this browser has never picked the playlist", async ({ page }) => {
  const uri = "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M";
  const requested = [];
  await page.route("**/cover.png", (route) => route.fulfill({ path: "static/icons/icon-pwa-dark-192.png" }));
  await page.route("**/api/artwork**", async (route, request) => {
    requested.push(new URL(request.url()).searchParams.get("uri"));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true, data: { uri, image_url: "/cover.png" } })
    });
  });
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    alarm: { ...dashboard.alarm, enabled: true, time: "06:00", playlist_uri: uri, playlist_name: "Morning" }
  }));

  await expect(page.locator("img.alarm-hero-cover")).toHaveAttribute("src", /cover\.png$/);
  expect(requested).toEqual([uri]);
});

test("night line shows only within twelve hours before the alarm", async ({ page }) => {
  await page.clock.install({ time: new Date(2026, 11, 22, 20, 14) });
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    alarm: { ...dashboard.alarm, enabled: true, time: "06:00", weekdays: [0, 1, 2, 3, 4] }
  }));

  const card = page.getByTestId("alarm-card");
  await expect(card).toContainText(/9 (h|Std) 46 (min|Min)/);
  await expect(page.getByTestId("night-line")).toBeVisible();

  // Friday evening: the next weekday alarm is on Monday.
  await page.clock.setFixedTime(new Date(2026, 11, 25, 20, 0));
  await page.reload();
  await expect(card).toContainText(/(on|am) (Monday|Montag)/);
  await expect(page.getByTestId("night-line")).toHaveCount(0);
});

test("dashboard and sheets have no serious accessibility issues", async ({ page }) => {
  for (const [trigger, sheet] of [
    ["alarm-card", "#alarm-sheet"],
    ["play-card", "#play-sheet"],
    ["settings-trigger", "#settings-sheet"]
  ]) {
    await page.goto("/");
    await page.getByTestId(trigger).click();
    await expect(page.locator(sheet)).toBeVisible();
    await page.waitForTimeout(400);
    const results = await new AxeBuilder({ page }).include(sheet).analyze();
    const blocking = results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact || ""));
    expect(blocking.map((violation) => `${sheet} ${violation.id}: ${violation.nodes[0].html}`)).toEqual([]);
  }
});

test("playback without a track (podcast) can still be paused", async ({ page }) => {
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    playback_status: "ready",
    playback: { current_track: null, is_playing: true, device: { id: "d1", name: "Radio", volume_percent: 30 } }
  }));
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
  await expect(page.getByTestId("player-card")).not.toContainText(/nothing playing|gerade läuft nichts/i);
});

test("search covers the whole library and hides hits of the previous query", async ({ page }) => {
  await page.route("**/api/music-library/sections**", (route, request) => {
    const section = new URL(request.url()).searchParams.get("sections");
    const items = section === "albums" ? [{ uri: "spotify:album:1", name: "Queen Live", type: "album" }] : [];
    return route.fulfill({ json: { success: true, data: { [section]: items } } });
  });
  await page.route("**/api/music-search**", async (route, request) => {
    if (new URL(request.url()).searchParams.get("q") !== "queen") {
      await route.fulfill({ status: 500, json: { success: false, message: "boom" } });
      return;
    }
    const tracks = [{ uri: "spotify:track:1", name: "Queen Song", type: "track" }];
    await route.fulfill({ json: { success: true, data: { results: { tracks } } } });
  });

  await page.goto("/");
  await page.getByTestId("play-card").click();
  const results = page.locator("#play-sheet .library-results");
  const search = page.locator("#play-sheet input[type='search']");
  await search.fill("queen");
  await expect(results).toContainText("Queen Live");
  await expect(results).toContainText("Queen Song");
  await search.fill("metallica");
  await expect(results).not.toContainText("Queen");
  await expect(results).toContainText("boom");
  await expect(results).not.toContainText("Queen");
});

test("cover falls back once when both image addresses fail", async ({ page }) => {
  let requests = 0;
  await page.route("**/broken-*.png", (route) => {
    requests += 1;
    return route.abort();
  });
  const uri = "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M";
  await page.addInitScript((value) => {
    window.localStorage.setItem(
      "spotipi.recents.alarm",
      JSON.stringify({ v: 1, items: [{ uri: value, name: "Mix", image_url: "/broken-a.png", type: "playlist", picked_at: Date.now() }] })
    );
  }, uri);
  await page.route("**/api/artwork**", (route) =>
    route.fulfill({ json: { success: true, data: { uri, image_url: "/broken-b.png" } } })
  );
  await gotoWithDashboardOverride(page, (dashboard) => ({
    ...dashboard,
    alarm: { ...dashboard.alarm, enabled: true, time: "06:00", playlist_uri: uri }
  }));
  await expect.poll(() => requests).toBe(2);
  await page.waitForTimeout(500);
  expect(requests).toBe(2);
  await expect(page.locator(".alarm-hero-cover.artwork-fallback")).toBeVisible();
});
