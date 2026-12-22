/** @jsxImportSource preact */
import { Fragment } from "preact";
import type { JSX } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

import { Artwork } from "./components/Artwork";
import { NightLine } from "./components/NightLine";
import { describeAlarmDay, minutesUntil, nextAlarmDate } from "./lib/alarm_time";
import { getJson, patchJson, postForm, postJson } from "./lib/api";
import { useDashboardPolling } from "./hooks/useDashboardPolling";
import { useLibraryData } from "./hooks/useLibraryData";
import { useLibraryRecents, type RecentEntry } from "./hooks/useLibraryRecents";
import { useNetworkStatus } from "./hooks/useNetworkStatus";
import { usePlaybackActions } from "./hooks/usePlaybackActions";
import { useSettingsMutations } from "./hooks/useSettingsMutations";
import { useTheme } from "./hooks/useTheme";
import { useToasts } from "./hooks/useToasts";
import type {
  AlarmFormState,
  AlarmSummary,
  AppBootstrap,
  ArtistDrilldown,
  AsyncStatus,
  CollectionState,
  LibraryItem,
  LibrarySection,
  PlayFormState,
  PlaybackQueuePayload,
  PrimaryFlowSnapshot,
  SettingsData,
  SleepFormState,
  SpotifyDevice,
  SpotifySettingsPayload,
  SpotifyProfile,
  SurfaceName,
  ToastItem
} from "./lib/types";
import {
  createAlarmFormModel,
  createPlayFormModel,
  createSleepFormModel,
  getPreferredDevice,
  SLEEP_DURATION_PRESETS,
  toPrimaryFlowSnapshot
} from "./lib/view_models";

// Catalog search is not a tab: typing in the search field covers it.
const LIBRARY_SECTIONS: LibrarySection[] = ["recent", "playlists", "albums", "artists", "tracks", "top"];
const SEARCHED_SECTIONS: LibrarySection[] = ["playlists", "albums", "artists"];
const DURATION_OPTIONS = SLEEP_DURATION_PRESETS;
const LAST_DEVICE_STORAGE_KEY = "spotipi.last_device_id";
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([type='hidden']):not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])"
].join(",");

interface AccountLoadState {
  status:
    | "idle"
    | "loading"
    | "connected"
    | "missing_credentials"
    | "auth_required"
    | "offline"
    | "error";
  profile?: SpotifyProfile;
  errorMessage?: string;
}

interface SpotifyCredentialFormState {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  username: string;
}

interface SpotifyCredentialTouchedState {
  clientId: boolean;
  clientSecret: boolean;
  refreshToken: boolean;
  username: boolean;
}

type TranslateFn = (
  key: string,
  fallback: string,
  params?: Record<string, string | number>
) => string;

const ICONS: Record<string, string> = {
  sleep: "M13.5 2.2a8.9 8.9 0 1 0 8.3 12.2A9.8 9.8 0 0 1 13.5 2.2Z",
  play: "M8 6.2v11.6a1 1 0 0 0 1.5.9l8.8-5.8a1 1 0 0 0 0-1.8L9.5 5.3a1 1 0 0 0-1.5.9Z",
  pause: "M7 5h4v14H7zm6 0h4v14h-4z",
  next: "M5 6v12l9-6-9-6Zm11 0h2.6v12H16V6Z",
  previous: "M19 6v12l-9-6 9-6ZM5.4 6H8v12H5.4V6Z",
  settings: "M19.4 13a7.7 7.7 0 0 0 .1-1l2-1.5-1.8-3.1-2.4.8a7.8 7.8 0 0 0-1.7-1l-.3-2.5H8.7l-.3 2.5a7.8 7.8 0 0 0-1.7 1l-2.4-.8-1.8 3.1 2 1.5a7.7 7.7 0 0 0 0 2l-2 1.5 1.8 3.1 2.4-.8a7.8 7.8 0 0 0 1.7 1l.3 2.5h6.6l.3-2.5a7.8 7.8 0 0 0 1.7-1l2.4.8 1.8-3.1-2-1.5ZM12 15.2A3.2 3.2 0 1 1 12 8.8a3.2 3.2 0 0 1 0 6.4Z",
  volume: "M4 9.5v5h3.2L11 18V6L7.2 9.5H4Zm10.7-2.8v2.2a3.8 3.8 0 0 1 0 6.2v2.2a5.9 5.9 0 0 0 0-10.6Zm2.9-2.7v2.1a7.7 7.7 0 0 1 0 11.8V20a9.8 9.8 0 0 0 0-16Z",
  note: "M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6Z",
  close: "M6.7 5.3 12 10.6l5.3-5.3 1.4 1.4L13.4 12l5.3 5.3-1.4 1.4L12 13.4l-5.3 5.3-1.4-1.4L10.6 12 5.3 6.7l1.4-1.4Z",
  check: "M9.5 16.2 5.3 12l1.4-1.4 2.8 2.8 7.8-7.8 1.4 1.4-9.2 9.2Z",
  eye: "M12 5c-5 0-9 4-10 7 1 3 5 7 10 7s9-4 10-7c-1-3-5-7-10-7Zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm0-2.2a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6Z",
  "eye-off":
    "m4.8 4 14.4 16-1.4 1.4-2.7-3A12.5 12.5 0 0 1 12 19c-5 0-9-4-10-7 .7-2 2.3-4 4.7-5.6L3.4 2.6 4.8 4Zm8.7 9.7-3.3-3.6a2 2 0 0 0 3.3 3.6ZM12 5c5 0 9 4 10 7-.5 1.3-1.4 2.8-2.9 4.1l-1.4-1.6A9.6 9.6 0 0 0 20 12c-1-2.3-4.2-5-8-5-1 0-1.9.2-2.7.4L7.8 5.8A12.2 12.2 0 0 1 12 5Zm-.2 2.8a4 4 0 0 1 4 4c0 .5-.1 1-.3 1.4l-1.6-1.7a2.1 2.1 0 0 0-2-2l-1.7-1.8c.5-.1 1-.2 1.6-.2Z",
  forward: "m9 5.5 1.4-1.4L18.3 12l-7.9 7.9L9 18.5l6.5-6.5L9 5.5Z",
  back: "m15 5.5-1.4-1.4L5.7 12l7.9 7.9 1.4-1.4L8.5 12 15 5.5Z",
  search: "M10.5 4a6.5 6.5 0 1 0 4 11.6l4.4 4.4 1.4-1.4-4.4-4.4A6.5 6.5 0 0 0 10.5 4Zm0 2a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Z",
  chevron: "M12 15.4 4.6 8 6 6.6l6 6 6-6 1.4 1.4L12 15.4Z",
  spotify: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4.5 14.5a.7.7 0 0 1-1 .2c-2.7-1.7-6.1-2.1-10-.9a.7.7 0 1 1-.4-1.4c4.3-1.3 8.1-.9 11.2 1.1.3.2.4.7.2 1Zm1.4-3a.9.9 0 0 1-1.2.3c-3.1-1.9-7.8-2.5-11.5-1.2a.9.9 0 0 1-.6-1.7c4.3-1.4 9.5-.8 13.1 1.4.4.3.6.8.2 1.2Zm.1-3.2C14.2 8.1 8 7.8 4.8 8.8A1 1 0 0 1 4.2 7c3.8-1.2 10.7-.9 14.8 1.7a1 1 0 1 1-1 1.6Z"
};

function localized(language: string, en: string, de: string): string {
  return language === "de" ? de : en;
}

function stripMarkup(value: string): string {
  return value.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function createTranslator(
  language: string,
  translations: Record<string, string>
): TranslateFn {
  return (key, fallback, params) => {
    const template = stripMarkup(translations[key] || fallback);
    if (!params) {
      return template;
    }

    return template.replace(/\{(\w+)\}/g, (_, token) => {
      if (token in params) {
        return String(params[token]);
      }
      return `{${token}}`;
    });
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isValidTimeInput(value: string): boolean {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(value);
}

function hasPassedToday(value: string): boolean {
  if (!isValidTimeInput(value)) {
    return false;
  }
  const [hour, minute] = value.split(":").map((segment) => Number(segment));
  const now = new Date();
  const selected = new Date(now);
  selected.setHours(hour, minute, 0, 0);
  return selected.getTime() <= now.getTime();
}

function readLastDeviceId(): string {
  try {
    return window.localStorage.getItem(LAST_DEVICE_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function writeLastDeviceId(deviceId: string): void {
  if (!deviceId) {
    return;
  }
  try {
    window.localStorage.setItem(LAST_DEVICE_STORAGE_KEY, deviceId);
  } catch {
    // Ignore quota/storage errors on constrained devices.
  }
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => {
    if (element.hasAttribute("disabled") || element.getAttribute("aria-hidden") === "true") {
      return false;
    }
    return element.tabIndex >= 0 && element.offsetParent !== null;
  });
}

function buildRecentMeta(item: LibraryItem, language: string): string {
  if (item.artist) {
    return item.artist;
  }
  if (item.track_count) {
    return localized(language, `${item.track_count} tracks`, `${item.track_count} Titel`);
  }
  return item.type || "";
}

function formatTimeLabel(value: string, language: string): string {
  if (!value) {
    return "--:--";
  }

  const [hour, minute] = value.split(":");
  return `${hour?.padStart(2, "0") || "--"}:${minute?.padStart(2, "0") || "--"}`;
}

function formatDateTime(now: Date, language: string): { date: string; time: string } {
  return {
    date: new Intl.DateTimeFormat(language, {
      weekday: "long",
      month: "long",
      day: "numeric"
    }).format(now),
    time: `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`
  };
}

function formatAlarmCountdown(minutes: number, language: string): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) {
    return localized(language, `${rest} min`, `${rest} Min`);
  }
  return localized(language, `${hours} h ${rest} min`, `${hours} Std ${rest} Min`);
}

function formatCountdown(value: number | undefined, language: string): string {
  const totalSeconds = Math.max(0, Math.floor(value || 0));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return language === "de"
      ? `${hours} Std ${minutes} Min`
      : `${hours}h ${minutes}m`;
  }

  if (minutes > 0) {
    return language === "de"
      ? `${minutes} Min ${seconds.toString().padStart(2, "0")} Sek`
      : `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
  }

  return language === "de" ? `${seconds} Sek` : `${seconds}s`;
}

function createEmptySpotifyCredentialForm(): SpotifyCredentialFormState {
  return {
    clientId: "",
    clientSecret: "",
    refreshToken: "",
    username: ""
  };
}

function createEmptySpotifyCredentialTouched(): SpotifyCredentialTouchedState {
  return {
    clientId: false,
    clientSecret: false,
    refreshToken: false,
    username: false
  };
}

function toAccountLoadState(
  spotifySettings: SpotifySettingsPayload,
  language: string
): AccountLoadState {
  const connection = spotifySettings.connection;
  const fallbackMessage = localized(language, "Spotify account unavailable", "Spotify-Konto nicht verfügbar");

  if (connection.status === "connected") {
    return {
      status: "connected",
      profile: connection.profile || undefined,
      errorMessage: connection.message
    };
  }

  if (connection.status === "missing_credentials") {
    return {
      status: "missing_credentials",
      errorMessage: connection.message || fallbackMessage
    };
  }

  if (connection.status === "auth_required") {
    return {
      status: "auth_required",
      errorMessage: connection.message || fallbackMessage
    };
  }

  if (connection.status === "offline") {
    return {
      status: "offline",
      errorMessage: connection.message || fallbackMessage
    };
  }

  return {
    status: "error",
    errorMessage: connection.message || fallbackMessage
  };
}

function icon(name: string, className = "icon"): JSX.Element {
  return (
    <svg class={className} viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

interface VolumeSliderProps {
  label: string;
  value: number;
  onInput: (value: number) => void;
  onCommit?: (value: number) => void;
}

function VolumeSlider({ label, value, onInput, onCommit }: VolumeSliderProps) {
  return (
    <div class="volume-slider">
      {icon("volume")}
      <input
        type="range"
        min="0"
        max="100"
        value={value}
        style={`--value:${value}%`}
        aria-label={label}
        onInput={(event) => onInput(Number((event.currentTarget as HTMLInputElement).value))}
        // `change` fires on commit for mouse, touch AND keyboard. The committed value is
        // passed on explicitly: on keyboard, `input` and `change` fire synchronously before
        // Preact flushes state, so reading the form state there would save the old value.
        onChange={onCommit ? (event) => onCommit(Number((event.currentTarget as HTMLInputElement).value)) : undefined}
      />
      <span class="volume-slider-value">{value} %</span>
    </div>
  );
}

interface ToastStackProps {
  items: ToastItem[];
  onDismiss: (id: number) => void;
  dismissLabel: string;
}

function ToastStack({ items, onDismiss, dismissLabel }: ToastStackProps) {
  // No live region on the container: that + aria-atomic="true" made assistive tech
  // re-announce the entire stack on every add/auto-dismiss. Instead each toast is its
  // own atomic live region — errors assertive (role="alert", interrupts) so failures
  // aren't missed, info/success polite (role="status").
  return (
    <div class="toast-stack">
      {items.map((item) => (
        <div
          class={`toast toast-${item.type}`}
          key={item.id}
          role={item.type === "error" ? "alert" : "status"}
          aria-live={item.type === "error" ? "assertive" : "polite"}
          aria-atomic="true"
        >
          <span>{item.message}</span>
          <button
            type="button"
            class="icon-button"
            aria-label={dismissLabel}
            onClick={() => onDismiss(item.id)}
          >
            {icon("close")}
          </button>
        </div>
      ))}
    </div>
  );
}

interface SheetProps {
  id: string;
  title: string;
  open: boolean;
  onClose: () => void;
  closeLabel: string;
  /** Set while a sub-view is shown: adds a back button, and Escape goes back first. */
  onBack?: () => void;
  backLabel?: string;
  children: JSX.Element;
}

function Sheet({ id, title, open, onClose, closeLabel, onBack, backLabel, children }: SheetProps) {
  const dialogRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onEscapeRef = useRef(onClose);
  const inSubView = Boolean(onBack);

  // Layout effect: Escape right after a view change must already see the new view.
  useLayoutEffect(() => {
    onEscapeRef.current = onBack || onClose;
  }, [onBack, onClose]);

  useEffect(() => {
    if (!open) {
      return;
    }

    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    // Focus the dialog itself: screen readers announce its title, and no control
    // lights up (or opens the time picker) before the user asked for it.
    dialog.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onEscapeRef.current();
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const currentIndex = active ? focusables.indexOf(active) : -1;

      if (event.shiftKey) {
        event.preventDefault();
        const previousIndex = currentIndex <= 0 ? focusables.length - 1 : currentIndex - 1;
        focusables[previousIndex]?.focus();
        return;
      }

      event.preventDefault();
      const nextIndex = currentIndex === -1 || currentIndex >= focusables.length - 1 ? 0 : currentIndex + 1;
      focusables[nextIndex]?.focus();
    };

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const opener = openerRef.current;
      if (opener && document.contains(opener)) {
        opener.focus();
      }
    };
  }, [open]);

  // The control that switched the view is gone, so keep focus inside the dialog.
  // Runs after the effect above, which has to remember the opener first.
  useEffect(() => {
    if (open && dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      dialogRef.current.focus();
    }
  }, [open, inSubView]);

  if (!open) {
    return null;
  }

  return (
    <div class="sheet-backdrop" onClick={onClose}>
      <section
        id={id}
        ref={dialogRef}
        class="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header class="sheet-header">
          {onBack ? (
            <button type="button" class="icon-button" aria-label={backLabel} onClick={onBack}>
              {icon("back")}
            </button>
          ) : null}
          <h2 id={`${id}-title`}>{title}</h2>
          <button type="button" class="icon-button" aria-label={closeLabel} onClick={onClose}>
            {icon("close")}
          </button>
        </header>
        <div class="sheet-body" key={inSubView ? "sub" : "main"}>{children}</div>
      </section>
    </div>
  );
}

interface ToggleFieldProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

function ToggleField({ label, description, checked, onChange }: ToggleFieldProps) {
  return (
    <label class="toggle-field">
      <span class="toggle-copy">
        <span class="toggle-title">{label}</span>
        {description ? <span class="toggle-description">{description}</span> : null}
      </span>
      <span class="toggle-control">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange((event.currentTarget as HTMLInputElement).checked)}
        />
        <span class="toggle-track" aria-hidden="true" />
      </span>
    </label>
  );
}

// Weekday order is 0=Monday … 6=Sunday, matching the backend config schema.
const WEEKDAY_ORDER = [0, 1, 2, 3, 4, 5, 6] as const;
const WEEKDAYS_PRESET_DAILY = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS_PRESET_WORKDAYS = [0, 1, 2, 3, 4];

function weekdayShortLabel(day: number, language: string): string {
  const de = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
  const en = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  return (language === "de" ? de : en)[day] ?? String(day);
}

function sameWeekdaySet(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort((x, y) => x - y);
  const sortedB = [...b].sort((x, y) => x - y);
  return sortedA.every((value, index) => value === sortedB[index]);
}

function formatWeekdaySummary(value: number[], language: string): string {
  if (value.length === 0) {
    return localized(language, "Once", "Einmal");
  }
  if (sameWeekdaySet(value, WEEKDAYS_PRESET_DAILY)) {
    return localized(language, "Daily", "Täglich");
  }
  if (sameWeekdaySet(value, WEEKDAYS_PRESET_WORKDAYS)) {
    return localized(language, "Weekdays", "Werktags");
  }
  const selected = new Set(value);
  return WEEKDAY_ORDER.filter((day) => selected.has(day))
    .map((day) => weekdayShortLabel(day, language))
    .join(", ");
}

interface WeekdayPickerProps {
  value: number[];
  language: string;
  onChange: (weekdays: number[]) => void;
}

function WeekdayPicker({ value, language, onChange }: WeekdayPickerProps) {
  const selected = new Set(value);
  const summary = formatWeekdaySummary(value, language);

  function toggleDay(day: number) {
    const next = selected.has(day)
      ? value.filter((existing) => existing !== day)
      : [...value, day].sort((a, b) => a - b);
    onChange(next);
  }

  return (
    <section class="weekday-picker">
      <h3 class="group-title">
        {localized(language, "Repeat", "Wiederholen")}: <span>{summary}</span>
      </h3>
      <div class="group">
        <div class="weekday-chips" role="group" aria-label={localized(language, "Repeat on weekdays", "An Wochentagen wiederholen")}>
          {WEEKDAY_ORDER.map((day) => {
            const active = selected.has(day);
            return (
              <button
                key={day}
                type="button"
                class={`weekday-chip ${active ? "is-active" : ""}`}
                aria-pressed={active}
                onClick={() => toggleDay(day)}
              >
                {weekdayShortLabel(day, language)}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

interface DevicePickerProps {
  title: string;
  devices: SpotifyDevice[];
  selectedKey: string;
  /** Saved speaker name, shown even while Spotify does not list the speaker. */
  savedName?: string;
  status: string;
  offline: boolean;
  onSelect: (device: SpotifyDevice) => void;
  onRefresh: () => void;
  t: TranslateFn;
  language: string;
}

interface SelectOption {
  value: string;
  label: string;
  meta?: string;
}

interface SelectRowProps {
  label: string;
  value: string;
  valueLabel?: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  id?: string;
  emptyMessage?: string;
  action?: { label: string; onClick: () => void };
}

/**
 * Shared keyboard + dismissal behaviour for the custom listbox dropdowns
 * (SelectRow). The markup already advertised role="listbox"/
 * "option" but implemented none of the listbox keyboard contract, so keyboard /
 * screen-reader users could open the list but not dismiss it (only mousedown-outside
 * closed it). This adds: Escape to close with focus returned to the trigger,
 * ArrowDown on the trigger to open, ArrowUp/Down to move between options, focus moved
 * to the selected option on open, and focusout-based dismissal when focus leaves.
 */
function useListboxDropdown() {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    // pointerdown, not mousedown: iOS Safari only synthesizes mousedown for taps on
    // "clickable" elements, so taps on plain background would never close the list.
    function handleOutside(e: PointerEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", handleOutside);
    return () => document.removeEventListener("pointerdown", handleOutside);
  }, [open]);

  // On open, move focus to the selected option (or the first) so keyboard users
  // land inside the list instead of being stranded on the trigger.
  useEffect(() => {
    if (!open) return;
    const list = containerRef.current?.querySelector('[role="listbox"]');
    if (!list) return;
    const selected = list.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
    const first = list.querySelector<HTMLButtonElement>('[role="option"]');
    (selected ?? first)?.focus();
  }, [open]);

  const close = useCallback((focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) {
      // Defer until after the list is removed from the DOM. Focusing synchronously
      // races the re-render that unmounts the focused option, which can bounce focus
      // to <body> before our focus() lands on some browsers.
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const handleListKeyDown = useCallback((e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      // Close only the dropdown, not the enclosing sheet (whose document-level
      // Escape handler would otherwise also fire). A second Escape closes the sheet.
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const list = containerRef.current?.querySelector('[role="listbox"]');
      if (!list) return;
      const options = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="option"]'));
      if (!options.length) return;
      const current = options.findIndex((option) => option === document.activeElement);
      const next = e.key === "ArrowDown"
        ? (current + 1) % options.length
        : (current <= 0 ? options.length - 1 : current - 1);
      options[next].focus();
    }
  }, [close]);

  const handleTriggerKeyDown = useCallback((e: JSX.TargetedKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" && !open) {
      e.preventDefault();
      setOpen(true);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  }, [open, close]);

  const handleFocusOut = useCallback((e: JSX.TargetedFocusEvent<HTMLDivElement>) => {
    const nextTarget = e.relatedTarget as Node | null;
    // Belt and braces for iOS: a tap that blurs into nothing (no relatedTarget) must
    // not close the list either; outside taps are closed by pointerdown above.
    if (!nextTarget || containerRef.current?.contains(nextTarget)) {
      return;
    }
    setOpen(false);
  }, []);

  // Safari (macOS and iOS) does not focus a clicked/tapped <button>; focus falls
  // back to the nearest focusable ancestor (the sheet), so the focused option fires
  // focusout -> close before the click lands: an option tap is lost, a trigger tap
  // closes and then re-toggles open. Suppressing the mousedown default on the list
  // keeps focus where it is; click (and keyboard) still work.
  const suppressFocusSteal = useCallback((e: JSX.TargetedMouseEvent<HTMLElement>) => {
    e.preventDefault();
  }, []);

  // The trigger still needs focus (its keydown handles Escape before the open effect
  // has moved focus into the list), so focus it explicitly — Safari won't.
  const handleTriggerMouseDown = useCallback((e: JSX.TargetedMouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    triggerRef.current?.focus();
  }, []);

  return {
    open,
    setOpen,
    close,
    containerRef,
    triggerRef,
    handleListKeyDown,
    handleTriggerKeyDown,
    handleFocusOut,
    suppressFocusSteal,
    handleTriggerMouseDown,
  };
}

/** Settings-style row: label left, current value right, options in a popover list. */
function SelectRow({ label, value, valueLabel, options, onChange, id, emptyMessage, action }: SelectRowProps) {
  const {
    open,
    setOpen,
    close,
    containerRef,
    triggerRef,
    handleListKeyDown,
    handleTriggerKeyDown,
    handleFocusOut,
    suppressFocusSteal,
    handleTriggerMouseDown,
  } = useListboxDropdown();

  const selected = options.find((option) => option.value === value);

  return (
    <div class="device-dropdown" ref={containerRef} id={id} onFocusOut={handleFocusOut}>
      <button
        ref={triggerRef}
        type="button"
        class="row device-dropdown-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={handleTriggerKeyDown}
        onMouseDown={handleTriggerMouseDown}
      >
        <span class="row-label">{label}</span>
        <span class="row-value">{valueLabel ?? selected?.label ?? value}</span>
        <span class={`row-chevron ${open ? "is-open" : ""}`}>{icon("chevron")}</span>
      </button>
      {open ? (
        <div class="device-dropdown-list" onKeyDown={handleListKeyDown} onMouseDown={suppressFocusSteal}>
          {options.length > 0 ? (
            <div role="listbox" aria-label={label}>
              {options.map((option) => {
                const isSelected = option.value === value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    class="device-dropdown-option"
                    onClick={() => {
                      onChange(option.value);
                      close(true);
                    }}
                  >
                    <span class="device-dropdown-option-name">{option.label}</span>
                    {option.meta ? <span class="device-dropdown-option-meta">{option.meta}</span> : null}
                    {isSelected ? icon("check") : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <p class="device-dropdown-empty">{emptyMessage}</p>
          )}
          {action ? (
            <button type="button" class="device-dropdown-action" onClick={action.onClick}>
              {action.label}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DevicePicker({
  title,
  devices,
  selectedKey,
  savedName,
  status,
  offline,
  onSelect,
  onRefresh,
  t,
  language
}: DevicePickerProps) {
  const emptyMessage = offline
    ? t("status_offline", localized(language, "Offline mode", "Offline-Modus"))
    : status === "auth_required"
      ? t("status_auth_required", localized(language, "Spotify sign-in required", "Spotify-Anmeldung erforderlich"))
      : status === "pending"
        ? t("loading_devices", localized(language, "Loading speakers...", "Lautsprecher werden geladen..."))
        : status === "error"
          ? t("speaker_error", localized(language, "Error loading speakers", "Fehler beim Laden der Lautsprecher"))
          : t("no_devices_found", localized(language, "No speakers found", "Keine Lautsprecher gefunden"));

  const keyOf = (device: SpotifyDevice) => device.id || device.name;
  const selectedDevice = devices.find((device) => device.id === selectedKey || device.name === selectedKey);

  return (
    <SelectRow
      label={title}
      value={selectedDevice ? keyOf(selectedDevice) : ""}
      valueLabel={selectedDevice?.name || savedName || localized(language, "Choose", "Wählen")}
      options={devices.map((device) => ({
        value: keyOf(device),
        label: device.name,
        meta: device.is_active ? localized(language, "active", "aktiv") : undefined
      }))}
      onChange={(key) => {
        const device = devices.find((candidate) => keyOf(candidate) === key);
        if (device) {
          onSelect(device);
        }
      }}
      emptyMessage={emptyMessage}
      action={{
        label: localized(language, "Search for speakers again", "Lautsprecher neu suchen"),
        onClick: onRefresh
      }}
    />
  );
}

interface LibraryPickerProps {
  enabled: boolean;
  offline: boolean;
  collections: Record<LibrarySection, CollectionState>;
  artistDrilldown: ArtistDrilldown;
  selectedUri: string;
  currentSection: LibrarySection;
  onSectionChange: (section: LibrarySection) => void;
  onEnsureSection: (section: LibrarySection) => void;
  onRetrySection: (section: LibrarySection) => void;
  onSelect: (item: LibraryItem) => void;
  onQuickPlay?: (item: LibraryItem) => void;
  quickPlayBusy?: boolean;
  quickPlayDisabled?: boolean;
  onOpenArtist: (artist: LibraryItem) => void;
  onSearchCatalog: (query: string, force?: boolean) => void;
  onCloseArtist: () => void;
  recents?: RecentEntry[];
  t: TranslateFn;
  language: string;
}

const LIBRARY_PAGE_SIZE = 30;

function LibraryPicker({
  enabled,
  offline,
  collections,
  artistDrilldown,
  selectedUri,
  currentSection,
  onSectionChange,
  onEnsureSection,
  onRetrySection,
  onSelect,
  onQuickPlay,
  quickPlayBusy = false,
  quickPlayDisabled = false,
  onOpenArtist,
  onSearchCatalog,
  onCloseArtist,
  recents = [],
  t,
  language
}: LibraryPickerProps) {
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;
  const [visibleCount, setVisibleCount] = useState(LIBRARY_PAGE_SIZE);
  const searchDebounceRef = useRef<number | null>(null);
  const lastSearchRequestRef = useRef<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const viewKey = `${currentSection}|${artistDrilldown.artist?.uri ?? ""}`;
  const queryViewRef = useRef(viewKey);

  // Clear the query on a view change only, not on mount: that would drop fast typing.
  useEffect(() => {
    if (queryViewRef.current !== viewKey) {
      queryViewRef.current = viewKey;
      setQuery("");
    }
  }, [viewKey]);

  useEffect(() => {
    setVisibleCount(LIBRARY_PAGE_SIZE);
  }, [currentSection, query, artistDrilldown.artist?.uri]);

  useEffect(() => {
    if (lastSearchRequestRef.current === trimmedQuery || (!trimmedQuery && lastSearchRequestRef.current === null)) {
      return;
    }

    searchDebounceRef.current = window.setTimeout(() => {
      lastSearchRequestRef.current = trimmedQuery;
      onSearchCatalog(trimmedQuery);
    }, 300);

    return () => {
      if (searchDebounceRef.current) {
        window.clearTimeout(searchDebounceRef.current);
      }
    };
  }, [onSearchCatalog, trimmedQuery]);

  // Search covers the whole library, not just the tab that happens to be open.
  useEffect(() => {
    if (enabled && isSearching) {
      SEARCHED_SECTIONS.forEach(onEnsureSection);
    }
  }, [enabled, isSearching]);

  if (!enabled) {
    return (
      <div class="state-card state-card-muted">
        <p>
          {localized(
            language,
            "Music browsing is disabled in Settings.",
            "Musik-Browsing ist in den Einstellungen deaktiviert."
          )}
        </p>
      </div>
    );
  }

  const currentCollection =
    currentSection === "artists" && artistDrilldown.artist
      ? {
          status: artistDrilldown.status,
          items: artistDrilldown.items,
          errorMessage: artistDrilldown.errorMessage
        }
      : collections[currentSection];

  const searchPool = new Map<string, LibraryItem>();
  if (isSearching) {
    [currentCollection, ...LIBRARY_SECTIONS.map((section) => collections[section])].forEach((collection) =>
      collection.items.forEach((item) => searchPool.has(item.uri) || searchPool.set(item.uri, item))
    );
  }
  const filteredItems = isSearching
    ? [...searchPool.values()].filter((item) =>
        `${item.name} ${item.artist || ""}`.toLowerCase().includes(trimmedQuery.toLowerCase())
      )
    : currentCollection.items;
  const visibleItems = filteredItems.slice(0, visibleCount);
  const hasMoreItems = visibleCount < filteredItems.length;

  const catalog = collections.search;
  const searchesCatalog = isSearching && trimmedQuery.length >= 3;
  const shownCollection = searchesCatalog ? catalog : currentCollection;
  // Hits of an earlier query must never be tappable under a new one.
  const catalogIsCurrent = catalog.status === "ready" && catalog.query === trimmedQuery;
  const catalogIsStale =
    searchesCatalog && ["idle", "ready", "empty"].includes(catalog.status) && catalog.query !== trimmedQuery;
  const resultRegionId = "library-results";
  const showOfflineState = offline || shownCollection.status === "offline";
  const localUris = new Set(filteredItems.map((item) => item.uri));
  const catalogGroups =
    searchesCatalog && catalogIsCurrent
      ? [
          { type: "track", label: localized(language, "Songs on Spotify", "Songs auf Spotify") },
          { type: "album", label: localized(language, "Albums on Spotify", "Alben auf Spotify") },
          { type: "artist", label: localized(language, "Artists on Spotify", "Künstler auf Spotify") },
          { type: "playlist", label: localized(language, "Playlists on Spotify", "Playlists auf Spotify") }
        ]
          .map((group) => ({
            ...group,
            items: catalog.items.filter((item) => item.type === group.type && !localUris.has(item.uri))
          }))
          .filter((group) => group.items.length > 0)
      : [];
  const showRecents = recents.length > 0 && currentSection === "recent" && !isSearching;

  useEffect(() => {
    if (!hasMoreItems) {
      return;
    }
    const sentinel = sentinelRef.current;
    if (!sentinel) {
      return;
    }

    let scrollableParent: HTMLElement | null = sentinel.parentElement;
    while (scrollableParent && scrollableParent !== document.body) {
      const overflowY = window.getComputedStyle(scrollableParent).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") {
        break;
      }
      scrollableParent = scrollableParent.parentElement;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisibleCount((current) =>
            Math.min(current + LIBRARY_PAGE_SIZE, filteredItems.length)
          );
        }
      },
      {
        root: scrollableParent ?? null,
        rootMargin: "300px"
      }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreItems, filteredItems.length]);

  function activateSection(section: LibrarySection) {
    onSectionChange(section);
    onEnsureSection(section);
  }

  function handleTabKeyNavigation(
    event: JSX.TargetedKeyboardEvent<HTMLButtonElement>,
    index: number
  ) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      return;
    }
    event.preventDefault();

    let nextIndex = index;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % LIBRARY_SECTIONS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + LIBRARY_SECTIONS.length) % LIBRARY_SECTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = LIBRARY_SECTIONS.length - 1;
    }

    const nextSection = LIBRARY_SECTIONS[nextIndex];
    activateSection(nextSection);
    document.getElementById(`library-tab-${nextSection}`)?.focus();
  }

  function renderLibraryRow(item: LibraryItem, keySuffix = "", resolveArtwork = false) {
    const selected = selectedUri === item.uri;
    // Artists from the library open their albums; catalog hits are picked directly.
    const isArtistRoot =
      currentSection === "artists" &&
      !artistDrilldown.artist &&
      !keySuffix &&
      item.uri.startsWith("spotify:artist:");
    const showActionButton = Boolean(onQuickPlay);
    const showInlineArtistArrow = isArtistRoot && !showActionButton;
    const meta = isArtistRoot
      ? localized(language, "Artist", "Künstler")
      : item.artist
      ? item.artist
      : item.track_count
        ? localized(language, `${item.track_count} tracks`, `${item.track_count} Titel`)
        : item.type || "";

    return (
      <div key={`${item.uri}-${item.type || "item"}-${keySuffix}`} class={`row library-row ${selected ? "is-selected" : ""}`}>
        <button
          type="button"
          class="library-row-main"
          aria-pressed={selected}
          onClick={() => (isArtistRoot ? onOpenArtist(item) : onSelect(item))}
        >
          <Artwork
            class="library-artwork"
            src={item.image_url}
            uri={resolveArtwork ? item.uri : undefined}
            fallback={icon("note")}
          />
          <span class="library-row-copy">
            <span class="library-row-title">{item.name}</span>
            <span class="library-row-meta">{meta}</span>
          </span>
          {selected && !isArtistRoot ? icon("check") : null}
          {showInlineArtistArrow ? icon("forward", "icon icon-muted") : null}
        </button>
        {showActionButton ? (
          <button
            type="button"
            class="library-row-action"
            disabled={isArtistRoot ? false : quickPlayDisabled || quickPlayBusy}
            data-testid="library-quick-play"
            aria-label={
              isArtistRoot
                ? localized(language, "Open artist", "Künstler öffnen")
                : localized(language, "Play now", "Jetzt abspielen")
            }
            onClick={() => {
              if (isArtistRoot) {
                onOpenArtist(item);
                return;
              }
              onQuickPlay?.(item);
            }}
          >
            {isArtistRoot ? icon("forward") : icon("play")}
          </button>
        ) : null}
      </div>
    );
  }

  const sectionLabels: Record<LibrarySection, string> = {
    recent: localized(language, "Recent", "Zuletzt"),
    playlists: t("playlists", "Playlists"),
    albums: t("albums", localized(language, "Albums", "Alben")),
    artists: t("artists", localized(language, "Artists", "Künstler")),
    tracks: t("songs", "Songs"),
    top: "Top",
    search: localized(language, "Search", "Suche")
  };
  const isLoading = catalogIsStale || shownCollection.status === "loading" || shownCollection.status === "pending";
  const isSettled = shownCollection.status === "ready" || shownCollection.status === "empty";
  const hasResults = filteredItems.length > 0 || catalogGroups.length > 0;

  return (
    <div class="library-picker" data-testid="library-picker">
      <label class="search-field">
        {icon("search")}
        <input
          type="search"
          aria-label={localized(language, "Search music", "Musik suchen")}
          placeholder={localized(language, "Song, artist or playlist", "Titel, Künstler oder Playlist")}
          value={query}
          onInput={(event) => setQuery((event.currentTarget as HTMLInputElement).value)}
        />
      </label>

      {artistDrilldown.artist && !isSearching ? (
        <button type="button" class="back-row" onClick={onCloseArtist}>
          {icon("back")}
          <span>{artistDrilldown.artist.name}</span>
        </button>
      ) : (
        <div
          class="section-tabs"
          role="tablist"
          aria-label={localized(language, "Music sections", "Musikbereiche")}
          hidden={isSearching}
        >
          {LIBRARY_SECTIONS.map((section, index) => {
            const active = section === currentSection;
            return (
              <button
                key={section}
                id={`library-tab-${section}`}
                type="button"
                role="tab"
                class={`section-tab ${active ? "is-active" : ""}`}
                aria-selected={active}
                aria-controls={resultRegionId}
                tabIndex={active ? 0 : -1}
                onClick={() => activateSection(section)}
                onKeyDown={(event) => handleTabKeyNavigation(event, index)}
              >
                {sectionLabels[section]}
              </button>
            );
          })}
        </div>
      )}

      <div
        id={resultRegionId}
        class="library-results"
        role={isSearching ? "region" : "tabpanel"}
        aria-label={isSearching ? localized(language, "Search results", "Suchergebnisse") : sectionLabels[currentSection]}
      >
        {showRecents ? (
          <section data-testid="library-recents">
            <h3 class="group-title">{localized(language, "Recently picked", "Zuletzt gewählt")}</h3>
            <div class="group">
              {recents.map((entry) =>
                renderLibraryRow(
                  {
                    uri: entry.uri,
                    name: entry.name,
                    image_url: entry.image_url,
                    type: entry.type,
                    artist: entry.meta
                  },
                  "recent",
                  true
                )
              )}
            </div>
          </section>
        ) : null}

        {filteredItems.length > 0 && (isSearching || !showOfflineState) ? (
          <section>
            {isSearching ? (
              <h3 class="group-title">{localized(language, "In your library", "In deiner Bibliothek")}</h3>
            ) : currentSection === "recent" ? (
              <h3 class="group-title">{localized(language, "Recently played", "Zuletzt gehört")}</h3>
            ) : null}
            <div class="group">{visibleItems.map((item) => renderLibraryRow(item))}</div>
            {hasMoreItems ? <div ref={sentinelRef} class="library-list-sentinel" aria-hidden="true" /> : null}
          </section>
        ) : null}

        {catalogGroups.map((group) => (
          <section key={group.type}>
            <h3 class="group-title">{group.label}</h3>
            <div class="group">{group.items.map((item) => renderLibraryRow(item, group.type))}</div>
          </section>
        ))}

        {showOfflineState ? (
          <div class="state-card">
            <p>{localized(language, "Offline mode. Music list is unavailable.", "Offline-Modus. Musikliste ist nicht verfügbar.")}</p>
            <button
              type="button"
              class="secondary-button"
              onClick={() => {
                if (isSearching) {
                  onSearchCatalog(trimmedQuery, true);
                  return;
                }
                onRetrySection(currentSection);
              }}
            >
              {localized(language, "Retry", "Erneut versuchen")}
            </button>
          </div>
        ) : isLoading ? (
          <div class="state-card">
            <p>{t("loading_music", localized(language, "Loading music...", "Musik wird geladen..."))}</p>
          </div>
        ) : shownCollection.status === "auth_required" ? (
          <div class="state-card state-card-danger">
            <p>{t("status_auth_required", localized(language, "Spotify sign-in required", "Spotify-Anmeldung erforderlich"))}</p>
          </div>
        ) : shownCollection.status === "error" ? (
          <div class="state-card state-card-danger">
            <p>{shownCollection.errorMessage || t("spotify_unavailable", localized(language, "Spotify unavailable", "Spotify nicht verfügbar"))}</p>
          </div>
        ) : isSettled && !hasResults && !showRecents ? (
          <div class="state-card">
            <p>
              {isSearching && trimmedQuery.length < 3
                ? localized(
                    language,
                    "Type at least 3 characters to search Spotify.",
                    "Ab 3 Zeichen wird auch auf Spotify gesucht."
                  )
                : t("playlist_no_results", localized(language, "No music found", "Keine Musik gefunden"))}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}


export function App({ bootstrap }: { bootstrap: AppBootstrap }) {
  const t = useMemo(
    () => createTranslator(bootstrap.language, bootstrap.translations),
    [bootstrap.language, bootstrap.translations]
  );
  const [settings, setSettings] = useState<SettingsData>(bootstrap.settings);
  const [surface, setSurface] = useState<SurfaceName>(
    bootstrap.app.initial_surface === "settings" ? "settings" : "none"
  );
  const [clock, setClock] = useState<Date>(() => new Date(bootstrap.app.now_iso));
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [musicOpen, setMusicOpen] = useState(false);
  const [credentialsOpen, setCredentialsOpen] = useState<boolean | null>(null);
  const [alarmForm, setAlarmForm] = useState<AlarmFormState>(
    createAlarmFormModel(bootstrap.dashboard, bootstrap.settings)
  );
  const [sleepForm, setSleepForm] = useState<SleepFormState>(
    createSleepFormModel(bootstrap.dashboard, bootstrap.sleep_defaults)
  );
  const [playForm, setPlayForm] = useState<PlayFormState>(() => createPlayFormModel(bootstrap.dashboard));
  const [account, setAccount] = useState<AccountLoadState>({ status: "idle" });
  const [spotifySettings, setSpotifySettings] = useState<SpotifySettingsPayload | null>(null);
  const [spotifyForm, setSpotifyForm] = useState<SpotifyCredentialFormState>(createEmptySpotifyCredentialForm);
  const [spotifyTouched, setSpotifyTouched] = useState<SpotifyCredentialTouchedState>(createEmptySpotifyCredentialTouched);
  const [showClientId, setShowClientId] = useState<boolean>(false);
  const [showClientSecret, setShowClientSecret] = useState<boolean>(false);
  const [showRefreshToken, setShowRefreshToken] = useState<boolean>(false);
  const [playbackQueue, setPlaybackQueue] = useState<LibraryItem[]>([]);
  const [queueStatus, setQueueStatus] = useState<AsyncStatus>("idle");
  const { toasts, pushToast, dismissToast } = useToasts({
    initialNotifications: bootstrap.notifications
  });
  const { networkStatus, setNetworkStatus } = useNetworkStatus("online");
  const { dashboard, setDashboard, refreshDashboard } = useDashboardPolling({
    initialDashboard: bootstrap.dashboard,
    lowPower: bootstrap.low_power,
    language: bootstrap.language,
    t,
    setNetworkStatus,
    pushToast
  });
  const {
    librarySection,
    setLibrarySection,
    collections,
    artistDrilldown,
    ensureLibrarySection,
    openArtistAlbums,
    searchCatalog,
    resetArtistDrilldown
  } = useLibraryData({
    enabled: settings.feature_flags.music_library,
    surface,
    language: bootstrap.language,
    t
  });
  const handleOpenArtist = useCallback((artist: LibraryItem) => {
    void openArtistAlbums(artist);
  }, [openArtistAlbums]);
  const handleCatalogSearch = useCallback((query: string, force = false) => {
    void searchCatalog(query, force);
  }, [searchCatalog]);
  const { oledTheme, setOledTheme } = useTheme();
  const alarmRecents = useLibraryRecents("alarm");
  const sleepRecents = useLibraryRecents("sleep");
  const playRecents = useLibraryRecents("play");
  const pendingRecentRef = useRef<{ alarm: LibraryItem | null; sleep: LibraryItem | null; play: LibraryItem | null }>({
    alarm: null,
    sleep: null,
    play: null
  });
  const {
    playerVolume,
    isPlayerReady: playerReady,
    handleVolumeInput,
    handlePlaybackCommand
  } = usePlaybackActions({
    dashboard,
    settings,
    networkStatus,
    language: bootstrap.language,
    t,
    setBusyAction,
    pushToast,
    refreshDashboard,
    setDashboard
  });
  const { updateSetting, handleClearCache } = useSettingsMutations({
    language: bootstrap.language,
    t,
    setSettings,
    setBusyAction,
    pushToast,
    refreshDashboard
  });

  const loadSpotifySettings = useCallback(async (notifyOnError = false) => {
    setAccount({ status: "loading" });

    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 5000);

      try {
        const result = await getJson<SpotifySettingsPayload>("/api/settings/spotify", {
          signal: controller.signal
        });
        window.clearTimeout(timeoutId);

        if (!result.body?.success || !result.body.data) {
          const message =
            result.body?.message ||
            localized(bootstrap.language, "Unable to load Spotify settings", "Spotify-Einstellungen konnten nicht geladen werden");
          throw new Error(message);
        }

        const payload = result.body.data;
        setSpotifySettings(payload);
        setSpotifyForm({
          clientId: "",
          clientSecret: "",
          refreshToken: "",
          username: payload.credentials.username.value || ""
        });
        setSpotifyTouched(createEmptySpotifyCredentialTouched());
        setShowClientId(false);
        setShowClientSecret(false);
        setShowRefreshToken(false);
        setAccount(toAccountLoadState(payload, bootstrap.language));
        return;
      } catch (error) {
        window.clearTimeout(timeoutId);

        if (attempt < maxAttempts) {
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, 350);
          });
          continue;
        }

        const fallback = localized(
          bootstrap.language,
          "Unable to load Spotify settings",
          "Spotify-Einstellungen konnten nicht geladen werden"
        );
        const message = error instanceof Error ? error.message : fallback;
        const lowerMessage = message.toLowerCase();
        const isOffline = lowerMessage.includes("network") || lowerMessage.includes("abort");

        setAccount({
          status: isOffline ? "offline" : "error",
          errorMessage: message || fallback
        });
        if (notifyOnError) {
          pushToast("error", message || fallback);
        }
      }
    }
  }, [bootstrap.language, pushToast]);

  // The clock only renders HH:MM (plus a date), so tick once per minute aligned to
  // the next minute boundary instead of re-rendering the entire app every second.
  // On a Pi Zero W browser / low-end phone this drops ~59 wasted full reconciliations
  // per minute. Self-correcting: each tick reschedules off the real clock.
  useEffect(() => {
    let timeoutId = 0;
    const tick = () => {
      const now = new Date();
      setClock(now);
      const msUntilNextMinute = 60000 - (now.getSeconds() * 1000 + now.getMilliseconds());
      timeoutId = window.setTimeout(tick, msUntilNextMinute);
    };
    tick();
    return () => window.clearTimeout(timeoutId);
  }, []);

  useEffect(() => {
    if (surface !== "settings") {
      return;
    }
    void loadSpotifySettings(false);
  }, [surface, loadSpotifySettings]);

  useEffect(() => {
    if (surface === "none") {
      return;
    }

    const { body, documentElement } = document;
    const previousBodyOverflow = body.style.overflow;
    const previousBodyPaddingRight = body.style.paddingRight;
    const previousHtmlOverflow = documentElement.style.overflow;
    const scrollbarWidth = window.innerWidth - documentElement.clientWidth;

    body.style.overflow = "hidden";
    documentElement.style.overflow = "hidden";
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }

    return () => {
      body.style.overflow = previousBodyOverflow;
      body.style.paddingRight = previousBodyPaddingRight;
      documentElement.style.overflow = previousHtmlOverflow;
    };
  }, [surface]);

  useEffect(() => {
    if (surface === "sleep" && !settings.feature_flags.sleep_timer && !dashboard.sleep.active) {
      setSurface("none");
    }
  }, [dashboard.sleep.active, settings.feature_flags.sleep_timer, surface]);

  useEffect(() => {
    if (dashboard.devices.length === 0) {
      return;
    }

    const deviceStillAvailable = playForm.deviceId
      ? dashboard.devices.some((device) => device.id === playForm.deviceId)
      : false;
    if (deviceStillAvailable) {
      return;
    }

    const rememberedDeviceId = readLastDeviceId();
    const rememberedDevice = rememberedDeviceId
      ? dashboard.devices.find((device) => device.id === rememberedDeviceId)
      : undefined;
    const preferredDevice = rememberedDevice || getPreferredDevice(dashboard.devices);

    if (preferredDevice?.id) {
      setPlayForm((current) => ({
        ...current,
        deviceId: preferredDevice.id || "",
        deviceName: preferredDevice.name || ""
      }));
    }
  }, [dashboard.devices, playForm.deviceId]);

  useEffect(() => {
    let cancelled = false;
    let intervalId = 0;

    async function loadQueue() {
      // Don't proxy to Spotify while the tab/PWA is backgrounded — mirrors the
      // visibility-aware behaviour of useDashboardPolling so a hidden app stops
      // hitting the Pi every 15s (saves CPU/network on the Pi and mobile battery).
      if (typeof document !== "undefined" && document.hidden) {
        return;
      }
      if (networkStatus === "offline") {
        setQueueStatus("offline");
        setPlaybackQueue([]);
        return;
      }
      if (dashboard.playback_status === "auth_required") {
        setQueueStatus("auth_required");
        setPlaybackQueue([]);
        return;
      }

      setQueueStatus((current) => (current === "ready" ? current : "loading"));
      try {
        const result = await getJson<PlaybackQueuePayload>("/api/playback/queue");
        if (cancelled) {
          return;
        }
        if (result.status === 401 || result.body?.error_code === "auth_required") {
          setQueueStatus("auth_required");
          setPlaybackQueue([]);
          return;
        }
        if (result.body?.error_code === "insufficient_scope") {
          setQueueStatus("error");
          setPlaybackQueue([]);
          return;
        }
        if (result.body?.success && result.body.data) {
          const queueItems = (result.body.data.queue || []).slice(0, 5);
          setPlaybackQueue(queueItems);
          setQueueStatus(queueItems.length ? "ready" : "empty");
          return;
        }
        setQueueStatus("error");
        setPlaybackQueue([]);
      } catch {
        if (!cancelled) {
          setQueueStatus("offline");
          setPlaybackQueue([]);
        }
      }
    }

    function handleVisibility() {
      // Refresh immediately when the app is brought back to the foreground.
      if (!document.hidden) {
        void loadQueue();
      }
    }

    void loadQueue();
    intervalId = window.setInterval(() => {
      void loadQueue();
    }, 15000);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [dashboard.playback.current_track?.name, dashboard.playback_status, networkStatus]);

  function openSurface(nextSurface: SurfaceName) {
    if (nextSurface === "sleep" && !settings.feature_flags.sleep_timer && !dashboard.sleep.active) {
      return;
    }
    if (nextSurface === "play" && !settings.feature_flags.music_library) {
      return;
    }

    setMusicOpen(false);
    setCredentialsOpen(null);
    resetArtistDrilldown();
    const recentsBySurface = { alarm: alarmRecents, sleep: sleepRecents, play: playRecents };
    if (nextSurface === "alarm" || nextSurface === "sleep" || nextSurface === "play") {
      setLibrarySection(recentsBySurface[nextSurface].recents.length > 0 ? "recent" : "playlists");
    }

    if (nextSurface === "alarm") {
      setAlarmForm(createAlarmFormModel(dashboard, settings));
    } else if (nextSurface === "sleep") {
      setSleepForm(createSleepFormModel(dashboard, bootstrap.sleep_defaults));
    } else if (nextSurface === "play") {
      setPlayForm((current) => ({
        ...createPlayFormModel(dashboard),
        contextUri: current.contextUri
      }));
    }

    setSurface(nextSurface);
  }

  function closeSurface() {
    setSurface("none");
  }

  function handleQuickPlay(item: LibraryItem) {
    pendingRecentRef.current.play = item;
    void handlePlayNow(item.uri);
  }

  function handleLibrarySelect(item: LibraryItem) {
    setMusicOpen(false);
    if (surface === "alarm") {
      pendingRecentRef.current.alarm = item;
      setAlarmForm((current) => {
        const next = { ...current, playlistUri: item.uri, playlistName: item.name || "" };
        void handleAlarmSave(next);
        return next;
      });
    } else if (surface === "sleep") {
      pendingRecentRef.current.sleep = item;
      setSleepForm((current) => ({ ...current, playlistUri: item.uri }));
    }
  }

  function handleSpotifyFieldChange(field: keyof SpotifyCredentialFormState, value: string) {
    setSpotifyForm((current) => ({
      ...current,
      [field]: value
    }));
    setSpotifyTouched((current) => ({
      ...current,
      [field]: true
    }));
  }

  async function handleSpotifySettingsSave() {
    const payload: Record<string, string> = {};
    if (spotifyTouched.clientId) {
      payload.client_id = spotifyForm.clientId.trim();
    }
    if (spotifyTouched.clientSecret) {
      payload.client_secret = spotifyForm.clientSecret.trim();
    }
    if (spotifyTouched.refreshToken) {
      payload.refresh_token = spotifyForm.refreshToken.trim();
    }
    if (spotifyTouched.username) {
      payload.username = spotifyForm.username.trim();
    }

    if (Object.keys(payload).length === 0) {
      pushToast(
        "info",
        localized(
          bootstrap.language,
          "No Spotify credential changes to save.",
          "Keine Spotify-Zugangsdaten geändert."
        )
      );
      return;
    }

    setBusyAction("spotify-save");
    try {
      const result = await patchJson<{ spotify?: SpotifySettingsPayload; updated?: string[] }>(
        "/api/settings/spotify",
        { credentials: payload }
      );

      if (!result.body?.success) {
        pushToast(
          "error",
          result.body?.message ||
            localized(
              bootstrap.language,
              "Spotify settings could not be saved.",
              "Spotify-Einstellungen konnten nicht gespeichert werden."
            )
        );
        return;
      }

      if (result.body.data?.spotify) {
        const nextSpotifySettings = result.body.data.spotify;
        setSpotifySettings(nextSpotifySettings);
        setSpotifyForm({
          clientId: "",
          clientSecret: "",
          refreshToken: "",
          username: nextSpotifySettings.credentials.username.value || ""
        });
        setSpotifyTouched(createEmptySpotifyCredentialTouched());
        setShowClientId(false);
        setShowClientSecret(false);
        setShowRefreshToken(false);
        setAccount(toAccountLoadState(nextSpotifySettings, bootstrap.language));
      } else {
        await loadSpotifySettings(false);
      }
    } catch (error) {
      pushToast(
        "error",
        error instanceof Error
          ? error.message
          : localized(
              bootstrap.language,
              "Spotify settings could not be saved.",
              "Spotify-Einstellungen konnten nicht gespeichert werden."
            )
      );
    } finally {
      setBusyAction(null);
    }
  }

  function handleSpotifyConnect() {
    if (spotifyTouched.clientId || spotifyTouched.clientSecret) {
      pushToast(
        "info",
        localized(
          bootstrap.language,
          "Save Client ID and Client Secret before starting OAuth.",
          "Bitte zuerst Client ID und Client Secret speichern."
        )
      );
      return;
    }

    const startUrl = spotifySettings?.oauth.start_url || "/api/settings/spotify/oauth/start";
    window.location.assign(startUrl);
  }

  async function handleSpotifyDisconnect() {
    setBusyAction("spotify-disconnect");
    try {
      const result = await postForm<{ spotify?: SpotifySettingsPayload }>(
        "/api/settings/spotify/disconnect",
        new URLSearchParams()
      );
      if (!result.body?.success) {
        pushToast(
          "error",
          result.body?.message ||
            localized(bootstrap.language, "Spotify disconnect failed.", "Spotify-Trennung fehlgeschlagen.")
        );
        return;
      }

      if (result.body.data?.spotify) {
        const nextSpotifySettings = result.body.data.spotify;
        setSpotifySettings(nextSpotifySettings);
        setSpotifyForm({
          clientId: "",
          clientSecret: "",
          refreshToken: "",
          username: nextSpotifySettings.credentials.username.value || ""
        });
        setSpotifyTouched(createEmptySpotifyCredentialTouched());
        setShowClientId(false);
        setShowClientSecret(false);
        setShowRefreshToken(false);
        setAccount(toAccountLoadState(nextSpotifySettings, bootstrap.language));
      } else {
        await loadSpotifySettings(false);
      }
    } catch (error) {
      pushToast(
        "error",
        error instanceof Error
          ? error.message
          : localized(bootstrap.language, "Spotify disconnect failed.", "Spotify-Trennung fehlgeschlagen.")
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSpotifyReload() {
    setBusyAction("spotify-reload");
    try {
      await loadSpotifySettings(true);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAlarmSave(form?: AlarmFormState, intent?: "activate") {
    const data = form ?? alarmForm;
    const isActivating = intent === "activate";

    if (networkStatus === "offline") {
      if (isActivating) {
        pushToast(
          "error",
          localized(
            bootstrap.language,
            "You are offline. Reconnect before saving the alarm.",
            "Du bist offline. Bitte vor dem Speichern des Weckers wieder verbinden."
          )
        );
      }
      return;
    }

    if (!isValidTimeInput(data.time)) {
      if (isActivating) {
        pushToast(
          "error",
          localized(
            bootstrap.language,
            "Enter a valid alarm time (HH:MM).",
            "Bitte eine gültige Weckzeit eingeben (HH:MM)."
          )
        );
      }
      return;
    }

    if (!data.deviceName.trim()) {
      if (isActivating) {
        pushToast(
          "error",
          localized(
            bootstrap.language,
            "Choose a speaker for the alarm.",
            "Bitte einen Lautsprecher für den Wecker auswählen."
          )
        );
      }
      return;
    }

    if (isActivating && data.enabled && data.weekdays.length === 0 && hasPassedToday(data.time)) {
      pushToast(
        "info",
        localized(
          bootstrap.language,
          "That time has already passed today. The alarm will ring tomorrow.",
          "Diese Uhrzeit ist heute bereits vorbei. Der Wecker klingelt morgen."
        )
      );
    }

    setBusyAction("alarm");

    const payload = new URLSearchParams();
    payload.set("enabled", data.enabled ? "on" : "off");
    payload.set("time", data.time);
    payload.set("device_name", data.deviceName);
    payload.set("playlist_uri", data.playlistUri);
    payload.set("playlist_name", data.playlistName);
    payload.set("alarm_volume", String(data.alarmVolume));
    payload.set("volume", String(playerVolume));
    payload.set("fade_in", data.fadeIn ? "on" : "off");
    payload.set("shuffle", data.shuffle ? "on" : "off");
    payload.set("snooze_enabled", data.snoozeEnabled ? "on" : "off");
    payload.set("weekdays", JSON.stringify(data.weekdays));

    try {
      const result = await postForm<AlarmSummary>("/save_alarm", payload);
      if (result.body?.success && result.body.data) {
        setDashboard((current) => ({
          ...current,
          alarm: { ...current.alarm, ...result.body!.data! }
        }));
        const pendingItem = pendingRecentRef.current.alarm;
        if (pendingItem && pendingItem.uri === data.playlistUri) {
          alarmRecents.recordRecent(pendingItem, buildRecentMeta(pendingItem, bootstrap.language));
        }
        return;
      }

      pushToast(
        "error",
        result.body?.message ||
          t("save_failed", localized(bootstrap.language, "Save failed", "Speichern fehlgeschlagen"))
      );
    } catch (error) {
      pushToast(
        "error",
        error instanceof Error ? error.message : localized(bootstrap.language, "Save failed", "Speichern fehlgeschlagen")
      );
    } finally {
      setBusyAction(null);
    }
  }

  // Inline dashboard toggle: build a fresh form from the latest dashboard state so we
  // never persist a stale alarmForm, then reuse the same save path as the alarm sheet.
  function handleAlarmEnabledToggle(enabled: boolean) {
    const next = { ...createAlarmFormModel(dashboard, settings), enabled };
    setAlarmForm(next);
    void handleAlarmSave(next, enabled ? "activate" : undefined);
  }

  async function handleSleepStart() {
    if (networkStatus === "offline") {
      pushToast(
        "error",
        localized(
          bootstrap.language,
          "You are offline. Reconnect before starting sleep timer.",
          "Du bist offline. Bitte vor dem Start des Sleep-Timers wieder verbinden."
        )
      );
      return;
    }

    if (!sleepForm.deviceName.trim()) {
      pushToast(
        "error",
        localized(
          bootstrap.language,
          "Choose a speaker before starting the timer.",
          "Bitte zuerst einen Lautsprecher auswählen."
        )
      );
      return;
    }

    if (sleepForm.duration === "custom") {
      const customDuration = Number(sleepForm.customDuration);
      if (!Number.isFinite(customDuration) || customDuration < 1 || customDuration > 480) {
        pushToast(
          "error",
          localized(
            bootstrap.language,
            "Custom duration must be between 1 and 480 minutes.",
            "Die benutzerdefinierte Dauer muss zwischen 1 und 480 Minuten liegen."
          )
        );
        return;
      }
    }

    setBusyAction("sleep");

    const payload = new URLSearchParams();
    payload.set("duration", sleepForm.duration);
    if (sleepForm.duration === "custom") {
      payload.set("custom_duration", sleepForm.customDuration);
    }
    payload.set("device_name", sleepForm.deviceName);
    payload.set("playlist_uri", sleepForm.playlistUri);
    payload.set("sleep_volume", String(sleepForm.volume));
    payload.set("shuffle", sleepForm.shuffle ? "on" : "off");

    try {
      const result = await postForm<Record<string, unknown>>("/sleep", payload);
      if (result.body?.success) {
        const pendingItem = pendingRecentRef.current.sleep;
        if (pendingItem && pendingItem.uri === sleepForm.playlistUri) {
          sleepRecents.recordRecent(pendingItem, buildRecentMeta(pendingItem, bootstrap.language));
        }
        await refreshDashboard(true);
        closeSurface();
        return;
      }

      pushToast(
        "error",
        result.body?.message ||
          t("failed_start_sleep", localized(bootstrap.language, "Failed to start sleep", "Sleep konnte nicht gestartet werden"))
      );
    } catch (error) {
      pushToast(
        "error",
        error instanceof Error ? error.message : localized(bootstrap.language, "Sleep failed", "Sleep fehlgeschlagen")
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSleepStop() {
    setBusyAction("sleep-stop");
    try {
      const result = await postForm<Record<string, unknown>>("/stop_sleep", new URLSearchParams());
      if (result.body?.success) {
        await refreshDashboard(true);
        closeSurface();
        return;
      }
      pushToast(
        "error",
        result.body?.message ||
          t("failed_stop_sleep", localized(bootstrap.language, "Failed to stop sleep", "Sleep-Timer konnte nicht gestoppt werden"))
      );
    } catch (error) {
      pushToast(
        "error",
        error instanceof Error ? error.message : localized(bootstrap.language, "Sleep failed", "Sleep fehlgeschlagen")
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSnoozeStop() {
    setBusyAction("snooze-stop");
    try {
      const result = await postForm<Record<string, unknown>>("/api/snooze/stop", new URLSearchParams());
      if (result.body?.success) {
        await refreshDashboard(true);
        return;
      }
      pushToast(
        "error",
        result.body?.message ||
          localized(bootstrap.language, "Failed to stop snooze", "Snooze konnte nicht gestoppt werden")
      );
    } catch (error) {
      pushToast(
        "error",
        error instanceof Error ? error.message : localized(bootstrap.language, "Snooze failed", "Snooze fehlgeschlagen")
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePlayNow(contextUriOverride?: string) {
    if (busyAction === "play") {
      return;
    }
    const contextUri = contextUriOverride || playForm.contextUri;
    const deviceId = playForm.deviceId;

    if (networkStatus === "offline") {
      pushToast(
        "error",
        localized(
          bootstrap.language,
          "You are offline. Reconnect before starting playback.",
          "Du bist offline. Bitte vor dem Start der Wiedergabe wieder verbinden."
        )
      );
      return;
    }

    if (!contextUri || !deviceId) {
      pushToast(
        "error",
        localized(
          bootstrap.language,
          "Choose both a speaker and music first.",
          "Bitte zuerst Lautsprecher und Musik auswählen."
        )
      );
      return;
    }

    if (contextUriOverride && contextUriOverride !== playForm.contextUri) {
      setPlayForm((current) => ({ ...current, contextUri: contextUriOverride }));
    }

    setBusyAction("play");
    try {
      const result = await postJson<Record<string, unknown>>("/play", {
        context_uri: contextUri,
        device_id: deviceId
      });
      if (result.body?.success) {
        writeLastDeviceId(deviceId);
        const pendingItem = pendingRecentRef.current.play;
        if (pendingItem && pendingItem.uri === contextUri) {
          playRecents.recordRecent(pendingItem, buildRecentMeta(pendingItem, bootstrap.language));
        }
        await refreshDashboard(true);
        closeSurface();
        return;
      }

      pushToast(
        "error",
        result.body?.message ||
          t("failed_start_playback", localized(bootstrap.language, "Failed to start playback", "Wiedergabe konnte nicht gestartet werden"))
      );
    } catch (error) {
      pushToast(
        "error",
        error instanceof Error ? error.message : localized(bootstrap.language, "Playback failed", "Wiedergabe fehlgeschlagen")
      );
    } finally {
      setBusyAction(null);
    }
  }

  const isPlaybackInitialHydration =
    dashboard.playback_status === "pending" ||
    (dashboard.hydration.playback.pending && !dashboard.hydration.playback.has_data);

  // Announced to screen readers; sighted users see the same state in the player.
  const statusLabel =
    networkStatus === "offline"
      ? localized(bootstrap.language, "Offline", "Offline")
      : dashboard.playback.current_track
        ? dashboard.playback.is_playing
          ? t("currently_playing", localized(bootstrap.language, "Currently playing", "Aktuell läuft"))
          : t("paused", localized(bootstrap.language, "Paused", "Pausiert"))
        : "";

  const clockLabel = formatDateTime(clock, bootstrap.language);
  const currentTrack = dashboard.playback.current_track;
  const storedClientId = spotifySettings?.credentials.client_id.value || "";
  const maskedClientId = spotifySettings?.credentials.client_id.masked || "";
  const maskedClientSecret = spotifySettings?.credentials.client_secret.masked || "";
  const maskedRefreshToken = spotifySettings?.credentials.refresh_token.masked || "";
  const hasSpotifyClientId = Boolean(spotifySettings?.credentials.client_id.set);
  const hasSpotifyClientSecret = Boolean(spotifySettings?.credentials.client_secret.set);
  const hasSpotifyRefreshToken = Boolean(spotifySettings?.credentials.refresh_token.set);
  const spotifySaveDisabled = busyAction === "spotify-save";
  const spotifyReloadDisabled = busyAction === "spotify-reload";
  const spotifyDisconnectDisabled = busyAction === "spotify-disconnect";
  const sleepSurfaceVisible = settings.feature_flags.sleep_timer;
  const hiddenCredentialPreview = "************";
  const clientIdStoredPreview = showClientId ? storedClientId || maskedClientId : hiddenCredentialPreview;
  const clientSecretStoredPreview = showClientSecret ? maskedClientSecret : hiddenCredentialPreview;
  const refreshTokenStoredPreview = showRefreshToken ? maskedRefreshToken : hiddenCredentialPreview;
  const canToggleClientIdVisibility = hasSpotifyClientId || Boolean(spotifyForm.clientId);
  const canToggleClientSecretVisibility = hasSpotifyClientSecret || Boolean(spotifyForm.clientSecret);
  const canToggleRefreshTokenVisibility = hasSpotifyRefreshToken || Boolean(spotifyForm.refreshToken);
  const dismissToastLabel = localized(bootstrap.language, "Dismiss notification", "Hinweis schließen");
  const closeSheetLabel = localized(bootstrap.language, "Close panel", "Panel schließen");
  const playerTitle = currentTrack?.name
    ? currentTrack.name
    : networkStatus === "offline"
      ? localized(bootstrap.language, "No connection", "Keine Verbindung")
      : dashboard.playback_status === "auth_required"
        ? localized(bootstrap.language, "Spotify sign-in needed", "Spotify-Anmeldung nötig")
        : dashboard.playback_status === "error"
          ? localized(bootstrap.language, "Spotify is unavailable", "Spotify ist gerade nicht erreichbar")
          : isPlaybackInitialHydration
            ? localized(bootstrap.language, "Spotify is waking up", "Spotify wacht auf")
            : dashboard.playback.is_playing
              ? localized(bootstrap.language, "Playing", "Wiedergabe läuft")
              : localized(bootstrap.language, "Nothing playing", "Gerade läuft nichts");
  const primaryFlows: PrimaryFlowSnapshot = toPrimaryFlowSnapshot(dashboard);
  const devicesStatus = dashboard.devices_meta.status || "pending";
  // Older configs only stored the playlist URI; fall back to the recents cache for name + cover.
  const alarmRecentEntry = primaryFlows.alarmPlaylistUri
    ? alarmRecents.recents.find((entry) => entry.uri === primaryFlows.alarmPlaylistUri)
    : undefined;
  const alarmMusicName = primaryFlows.alarmPlaylistName || alarmRecentEntry?.name || "";
  const alarmTimeLabel = formatTimeLabel(primaryFlows.alarmTime, bootstrap.language);
  const alarmDeviceLabel =
    primaryFlows.alarmDeviceName || localized(bootstrap.language, "No speaker", "Kein Lautsprecher");
  const alarmMusicLabel = alarmMusicName || localized(bootstrap.language, "No music", "Keine Musik");
  const alarmTarget = primaryFlows.alarmEnabled
    ? nextAlarmDate(primaryFlows.alarmTime, primaryFlows.alarmWeekdays, clock)
    : null;
  const alarmMinutes = alarmTarget ? minutesUntil(alarmTarget, clock) : 0;
  const alarmCountdownLabel = !alarmTarget
    ? localized(bootstrap.language, "Off", "Ausgeschaltet")
    : alarmMinutes < 24 * 60
      ? localized(
          bootstrap.language,
          `Rings in ${formatAlarmCountdown(alarmMinutes, "en")}`,
          `Klingelt in ${formatAlarmCountdown(alarmMinutes, "de")}`
        )
      : localized(
          bootstrap.language,
          `Rings ${describeAlarmDay(alarmTarget, clock, "en")}`,
          `Klingelt ${describeAlarmDay(alarmTarget, clock, "de")}`
        );
  const alarmWeekdayLabel = formatWeekdaySummary(primaryFlows.alarmWeekdays, bootstrap.language);
  const alarmCardAriaLabel = primaryFlows.alarmEnabled
    ? localized(
        bootstrap.language,
        `Alarm at ${alarmTimeLabel}, ${alarmCountdownLabel}, ${alarmWeekdayLabel}, ${alarmDeviceLabel}, ${primaryFlows.alarmVolume} %, ${alarmMusicLabel}. Open alarm settings.`,
        `Wecker um ${alarmTimeLabel}, ${alarmCountdownLabel}, ${alarmWeekdayLabel}, ${alarmDeviceLabel}, ${primaryFlows.alarmVolume} %, ${alarmMusicLabel}. Wecker-Einstellungen öffnen.`
      )
    : localized(bootstrap.language, "No alarm scheduled. Open alarm settings.", "Kein Wecker geplant. Wecker-Einstellungen öffnen.");
  const needsSpotifySignIn = dashboard.playback_status === "auth_required";
  // Podcasts and ads come without a track but still need pause and volume.
  const hasPlayer = Boolean(currentTrack || dashboard.playback.is_playing || dashboard.playback.device);
  const isIdle =
    !hasPlayer &&
    !needsSpotifySignIn &&
    !isPlaybackInitialHydration &&
    dashboard.playback_status !== "error" &&
    networkStatus !== "offline";
  // With nothing playing, choosing music is the one thing to do; otherwise it is a quiet row.
  const playIsMainAction = isIdle && settings.feature_flags.music_library;
  const playerSubtitle = hasPlayer
    ? [currentTrack?.artist, dashboard.playback.device?.name].filter(Boolean).join(" · ")
    : isIdle && primaryFlows.availableDevices
      ? localized(
          bootstrap.language,
          `${primaryFlows.availableDevices} speaker${primaryFlows.availableDevices === 1 ? "" : "s"} ready`,
          `${primaryFlows.availableDevices} Lautsprecher bereit`
        )
      : "";

  const alarmFormTarget = alarmForm.enabled ? nextAlarmDate(alarmForm.time, alarmForm.weekdays, clock) : null;
  const alarmFormSummary = alarmFormTarget
    ? localized(
        bootstrap.language,
        `Rings ${describeAlarmDay(alarmFormTarget, clock, "en")} at ${alarmForm.time}`,
        `Klingelt ${describeAlarmDay(alarmFormTarget, clock, "de")} um ${alarmForm.time}`
      )
    : localized(bootstrap.language, "Off", "Ausgeschaltet");

  const accountHasProblem = !["idle", "loading", "connected"].includes(account.status);
  const accountMessage =
    account.status === "idle" || account.status === "loading"
      ? t("loading_account", localized(bootstrap.language, "Loading account...", "Lade Konto-Informationen..."))
      : account.status === "connected"
        ? localized(bootstrap.language, "Connected", "Verbunden")
        : account.status === "missing_credentials"
          ? localized(bootstrap.language, "Client ID and Client Secret are missing.", "Client ID und Client Secret fehlen.")
          : account.status === "auth_required"
            ? t("status_auth_required", localized(bootstrap.language, "Spotify sign-in required", "Spotify-Anmeldung erforderlich"))
            : account.errorMessage || t("account_error", localized(bootstrap.language, "Error loading account", "Fehler beim Laden des Kontos"));
  // Opens by itself while credentials or the sign-in are missing, until the user decides.
  const credentialsMissing = account.status === "missing_credentials" || account.status === "auth_required";
  const credentialsVisible = credentialsOpen ?? credentialsMissing;
  // Remember it, otherwise the form would vanish while the status reloads.
  useEffect(() => {
    if (surface === "settings" && credentialsOpen === null && credentialsMissing) {
      setCredentialsOpen(true);
    }
  }, [surface, credentialsOpen, credentialsMissing]);
  const backLabel = localized(bootstrap.language, "Back", "Zurück");

  function renderLibraryPicker(selectedUri: string, recents: RecentEntry[], onQuickPlay?: (item: LibraryItem) => void) {
    return (
      <LibraryPicker
        enabled={settings.feature_flags.music_library}
        offline={networkStatus === "offline"}
        collections={collections}
        artistDrilldown={artistDrilldown}
        selectedUri={selectedUri}
        currentSection={librarySection}
        onSectionChange={(section) => {
          setLibrarySection(section);
          resetArtistDrilldown();
        }}
        onEnsureSection={(section) => void ensureLibrarySection(section)}
        onRetrySection={(section) => void ensureLibrarySection(section)}
        onSelect={onQuickPlay || handleLibrarySelect}
        onQuickPlay={onQuickPlay}
        quickPlayBusy={busyAction === "play"}
        quickPlayDisabled={networkStatus === "offline" || !playForm.deviceId}
        onOpenArtist={handleOpenArtist}
        onSearchCatalog={handleCatalogSearch}
        onCloseArtist={resetArtistDrilldown}
        recents={recents}
        t={t}
        language={bootstrap.language}
      />
    );
  }

  function renderMusicRow(uri: string, savedName: string, recents: RecentEntry[]) {
    const known =
      recents.find((entry) => entry.uri === uri) ||
      LIBRARY_SECTIONS.flatMap((section) => collections[section].items).find((item) => item.uri === uri);
    const name =
      (uri && (savedName || known?.name || localized(bootstrap.language, "Selected", "Ausgewählt"))) ||
      localized(bootstrap.language, "Choose", "Wählen");
    return (
      <button
        type="button"
        class="row row-action"
        disabled={!settings.feature_flags.music_library}
        onClick={() => setMusicOpen(true)}
        data-testid="music-row"
      >
        <span class="row-label">{localized(bootstrap.language, "Music", "Musik")}</span>
        <span class="row-value">{name}</span>
        {uri ? <Artwork class="row-cover" src={known?.image_url} uri={uri} fallback={icon("note")} /> : null}
        {icon("forward", "icon icon-muted")}
      </button>
    );
  }

  return (
    <Fragment>
      <div class="app-shell">
        <ToastStack
          items={toasts}
          dismissLabel={dismissToastLabel}
          onDismiss={dismissToast}
        />

        <header class="app-header">
          <h1 class="visually-hidden">SpotiPi</h1>
          <p class="clock-panel">
            {clockLabel.date}
            <span class="clock-time"> · {clockLabel.time}</span>
          </p>
          <button
            type="button"
            class="icon-button"
            aria-label={localized(bootstrap.language, "Open settings", "Einstellungen öffnen")}
            onClick={() => openSurface("settings")}
            data-testid="settings-trigger"
          >
            {icon("settings")}
          </button>
        </header>
        <p class="visually-hidden" role="status">{statusLabel}</p>

        {networkStatus === "offline" ? (
          <section class="banner banner-warning">
            <strong>{localized(bootstrap.language, "Offline", "Offline")}</strong>
            <span>{localized(bootstrap.language, "SpotiPi is not reachable right now.", "SpotiPi ist gerade nicht erreichbar.")}</span>
          </section>
        ) : null}

        {dashboard.sleep.active ? (
          <section class="banner" data-testid="sleep-active-banner">
            <strong>{localized(bootstrap.language, "Sleep timer running", "Sleep-Timer läuft")}</strong>
            <span>{formatCountdown(dashboard.sleep.remaining_seconds, bootstrap.language)}</span>
            <div class="banner-actions">
              <button type="button" class="secondary-button" onClick={() => openSurface("sleep")}>
                {localized(bootstrap.language, "Manage", "Verwalten")}
              </button>
              <button
                type="button"
                class="secondary-button"
                disabled={busyAction === "sleep-stop"}
                onClick={() => void handleSleepStop()}
              >
                {busyAction === "sleep-stop"
                  ? localized(bootstrap.language, "Stopping...", "Stoppt...")
                  : localized(bootstrap.language, "Stop", "Stoppen")}
              </button>
            </div>
          </section>
        ) : null}

        {dashboard.snooze?.active ? (
          <section class="banner" data-testid="snooze-active-banner">
            <strong>
              {dashboard.snooze.state === "snoozing"
                ? localized(bootstrap.language, "Snoozing", "Schlummern läuft")
                : localized(bootstrap.language, "Snooze available", "Schlummern möglich")}
            </strong>
            <span>
              {dashboard.snooze.state === "snoozing"
                ? localized(
                    bootstrap.language,
                    `Alarm resumes in ${formatCountdown(dashboard.snooze.resume_in_seconds, bootstrap.language)}`,
                    `Wecker startet in ${formatCountdown(dashboard.snooze.resume_in_seconds, bootstrap.language)}`
                  )
                : localized(bootstrap.language, "Pause or mute to snooze", "Pause oder stumm schalten")}
            </span>
            <div class="banner-actions">
              <button
                type="button"
                class="secondary-button"
                disabled={busyAction === "snooze-stop"}
                onClick={() => void handleSnoozeStop()}
              >
                {busyAction === "snooze-stop"
                  ? localized(bootstrap.language, "Stopping...", "Stoppt...")
                  : localized(bootstrap.language, "Dismiss", "Beenden")}
              </button>
            </div>
          </section>
        ) : null}

        <main class="dashboard-grid">
          <section class={`alarm-hero ${primaryFlows.alarmEnabled ? "" : "is-off"}`} data-testid="alarm-card">
            <button
              type="button"
              class="alarm-hero-open"
              onClick={() => openSurface("alarm")}
              aria-label={alarmCardAriaLabel}
            >
              <span class="alarm-hero-label">{localized(bootstrap.language, "Alarm", "Wecker")}</span>
              <span class="alarm-hero-time">{alarmTimeLabel}</span>
              <span class="alarm-hero-countdown">{alarmCountdownLabel}</span>
              {alarmTarget ? <NightLine target={alarmTarget} now={clock} /> : null}
              <span class="alarm-hero-details">
                <Artwork
                  class="alarm-hero-cover"
                  src={alarmRecentEntry?.image_url}
                  uri={primaryFlows.alarmPlaylistUri}
                  fallback={icon("note")}
                />
                <span class="row-copy">
                  <span class="row-title">{alarmMusicLabel}</span>
                  <span class="row-meta">
                    {alarmWeekdayLabel} · {alarmDeviceLabel} · {primaryFlows.alarmVolume} %
                  </span>
                </span>
                {icon("forward", "icon icon-muted")}
              </span>
            </button>
            <label class="toggle-control alarm-hero-toggle" data-testid="alarm-enable-toggle">
              <input
                type="checkbox"
                checked={primaryFlows.alarmEnabled}
                disabled={busyAction === "alarm" || networkStatus === "offline"}
                aria-label={localized(bootstrap.language, "Enable alarm", "Wecker aktivieren")}
                onChange={(event) =>
                  handleAlarmEnabledToggle((event.currentTarget as HTMLInputElement).checked)
                }
              />
              <span class="toggle-track" aria-hidden="true" />
            </label>
          </section>

          <div class="player-column">
            <section class="player-card" data-testid="player-card">
              <div class="player-now">
                {currentTrack ? (
                  <div class="player-artwork">
                    <Artwork class="player-cover" src={currentTrack.album_image} eager fallback={icon("note")} />
                  </div>
                ) : (
                  <div
                    class="player-artwork player-cover artwork-fallback"
                    aria-hidden="true"
                    data-testid="player-fallback-artwork"
                  >
                    {icon("note")}
                  </div>
                )}
                <div class="player-copy">
                  <h2>{playerTitle}</h2>
                  {playerSubtitle ? <p>{playerSubtitle}</p> : null}
                </div>
              </div>

              {hasPlayer ? (
                <Fragment>
                  <div class="player-controls" role="group" aria-label={t("playback_controls", localized(bootstrap.language, "Playback controls", "Wiedergabe-Steuerung"))}>
                    <button
                      type="button"
                      class="control-button"
                      disabled={!playerReady || busyAction === "previous"}
                      onClick={() => void handlePlaybackCommand("/api/playback/previous", "previous")}
                      aria-label={t("previous_track", localized(bootstrap.language, "Previous track", "Vorheriger Titel"))}
                    >
                      {icon("previous")}
                    </button>
                    <button
                      type="button"
                      class="control-button control-button-primary"
                      disabled={!playerReady || busyAction === "toggle"}
                      onClick={() => void handlePlaybackCommand("/toggle_play_pause", "toggle")}
                      aria-label={
                        dashboard.playback.is_playing
                          ? localized(bootstrap.language, "Pause", "Pause")
                          : localized(bootstrap.language, "Play", "Abspielen")
                      }
                    >
                      {icon(dashboard.playback.is_playing ? "pause" : "play")}
                    </button>
                    <button
                      type="button"
                      class="control-button"
                      disabled={!playerReady || busyAction === "next"}
                      onClick={() => void handlePlaybackCommand("/api/playback/next", "next")}
                      aria-label={t("next_track", localized(bootstrap.language, "Next track", "Nächster Titel"))}
                    >
                      {icon("next")}
                    </button>
                  </div>
                  <VolumeSlider
                    label={t("volume_label", localized(bootstrap.language, "Volume", "Lautstärke"))}
                    value={playerVolume}
                    onInput={handleVolumeInput}
                  />
                  {queueStatus === "ready" && playbackQueue[0] ? (
                    <p class="player-queue" data-testid="player-queue">
                      {localized(bootstrap.language, "Next: ", "Danach: ")}
                      {[playbackQueue[0].name, playbackQueue[0].artist].filter(Boolean).join(", ")}
                    </p>
                  ) : null}
                </Fragment>
              ) : null}

              {needsSpotifySignIn ? (
                <button type="button" class="primary-button" onClick={() => openSurface("settings")}>
                  {localized(bootstrap.language, "Connect Spotify", "Mit Spotify verbinden")}
                </button>
              ) : null}
              {playIsMainAction ? (
                <button type="button" class="primary-button" onClick={() => openSurface("play")} data-testid="play-card">
                  {icon("play")}
                  {localized(bootstrap.language, "Choose music", "Musik auswählen")}
                </button>
              ) : null}
            </section>

            {sleepSurfaceVisible || (settings.feature_flags.music_library && !playIsMainAction) ? (
              <div class="group">
                {sleepSurfaceVisible ? (
                  <button type="button" class="row row-action" onClick={() => openSurface("sleep")} data-testid="sleep-card">
                    <span class="row-icon">{icon("sleep")}</span>
                    <span class="row-copy">
                      <span class="row-title">{localized(bootstrap.language, "Sleep timer", "Sleep-Timer")}</span>
                      {primaryFlows.sleepActive ? (
                        <span class="row-meta">{formatCountdown(primaryFlows.sleepRemainingSeconds, bootstrap.language)}</span>
                      ) : null}
                    </span>
                    {icon("forward", "icon icon-muted")}
                  </button>
                ) : null}
                {settings.feature_flags.music_library && !playIsMainAction ? (
                  <button type="button" class="row row-action" onClick={() => openSurface("play")} data-testid="play-card">
                    <span class="row-icon">{icon("note")}</span>
                    <span class="row-copy">
                      <span class="row-title">
                        {currentTrack || dashboard.playback.is_playing
                          ? localized(bootstrap.language, "Play something else", "Andere Musik abspielen")
                          : localized(bootstrap.language, "Choose music", "Musik auswählen")}
                      </span>
                    </span>
                    {icon("forward", "icon icon-muted")}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </main>
      </div>

      <Sheet
        id="alarm-sheet"
        open={surface === "alarm"}
        onClose={closeSurface}
        closeLabel={closeSheetLabel}
        onBack={musicOpen ? () => setMusicOpen(false) : undefined}
        backLabel={backLabel}
        title={
          musicOpen
            ? localized(bootstrap.language, "Alarm music", "Musik zum Aufwachen")
            : localized(bootstrap.language, "Alarm", "Wecker")
        }
      >
        {musicOpen ? (
          renderLibraryPicker(alarmForm.playlistUri, alarmRecents.recents)
        ) : (
          <div class="sheet-stack" data-testid="alarm-sheet">
            <label class="alarm-time-field">
              <input
                id="alarm-time-input"
                type="time"
                aria-label={t("alarm_time_label", localized(bootstrap.language, "Alarm time", "Weckzeit"))}
                value={alarmForm.time}
                onInput={(event) =>
                  setAlarmForm((current) => ({
                    ...current,
                    time: (event.currentTarget as HTMLInputElement).value
                  }))
                }
                onBlur={() => void handleAlarmSave()}
              />
              <span>{localized(bootstrap.language, "Tap to change", "Antippen zum Ändern")}</span>
            </label>

            <div class="group">
              <ToggleField
                label={localized(bootstrap.language, "Alarm", "Wecker")}
                description={alarmFormSummary}
                checked={alarmForm.enabled}
                onChange={(checked) => {
                  const next = { ...alarmForm, enabled: checked };
                  setAlarmForm(next);
                  void handleAlarmSave(next, checked ? "activate" : undefined);
                }}
              />
            </div>

            <WeekdayPicker
              value={alarmForm.weekdays}
              language={bootstrap.language}
              onChange={(weekdays) => {
                const next = { ...alarmForm, weekdays };
                setAlarmForm(next);
                void handleAlarmSave(next);
              }}
            />

            <section>
              <h3 class="group-title">{localized(bootstrap.language, "Wake up to", "Aufwachen mit")}</h3>
              <div class="group">
                {renderMusicRow(alarmForm.playlistUri, alarmForm.playlistName, alarmRecents.recents)}
                <DevicePicker
                  title={t("device_label", localized(bootstrap.language, "Speaker", "Lautsprecher"))}
                  devices={dashboard.devices}
                  selectedKey={alarmForm.deviceName}
                  savedName={alarmForm.deviceName}
                  status={devicesStatus}
                  offline={networkStatus === "offline"}
                  onSelect={(device) => {
                    const next = { ...alarmForm, deviceName: device.name };
                    setAlarmForm(next);
                    void handleAlarmSave(next);
                  }}
                  onRefresh={() => void refreshDashboard(true)}
                  t={t}
                  language={bootstrap.language}
                />
                <VolumeSlider
                  label={t("alarm_volume", localized(bootstrap.language, "Alarm volume", "Wecker-Lautstärke"))}
                  value={alarmForm.alarmVolume}
                  onInput={(alarmVolume) => setAlarmForm((current) => ({ ...current, alarmVolume }))}
                  onCommit={(alarmVolume) => {
                    const next = { ...alarmForm, alarmVolume };
                    setAlarmForm(next);
                    void handleAlarmSave(next);
                  }}
                />
              </div>
            </section>

            <section>
              <h3 class="group-title">{localized(bootstrap.language, "Behavior", "Verhalten")}</h3>
              <div class="group">
                <ToggleField
                  label={localized(bootstrap.language, "Get louder gently", "Sanft lauter werden")}
                  checked={alarmForm.fadeIn}
                  onChange={(checked) => {
                    const next = { ...alarmForm, fadeIn: checked };
                    setAlarmForm(next);
                    void handleAlarmSave(next);
                  }}
                />
                <ToggleField
                  label={localized(bootstrap.language, "Shuffle", "Zufällige Reihenfolge")}
                  checked={alarmForm.shuffle}
                  onChange={(checked) => {
                    const next = { ...alarmForm, shuffle: checked };
                    setAlarmForm(next);
                    void handleAlarmSave(next);
                  }}
                />
                <ToggleField
                  label={localized(bootstrap.language, "Snooze", "Schlummern")}
                  description={localized(
                    bootstrap.language,
                    "Pause or mute for 9 minutes of quiet",
                    "Pause oder stumm: 9 Minuten Ruhe"
                  )}
                  checked={alarmForm.snoozeEnabled}
                  onChange={(checked) => {
                    const next = { ...alarmForm, snoozeEnabled: checked };
                    setAlarmForm(next);
                    void handleAlarmSave(next);
                  }}
                />
              </div>
            </section>
            <p class="sheet-note">
              {alarmForm.deviceName
                ? localized(bootstrap.language, "Changes are saved right away", "Änderungen werden sofort gespeichert")
                : localized(bootstrap.language, "Choose a speaker so the alarm can be saved", "Wähle einen Lautsprecher, damit der Wecker gespeichert wird")}
            </p>
          </div>
        )}
      </Sheet>

      <Sheet
        id="sleep-sheet"
        open={surface === "sleep"}
        onClose={closeSurface}
        closeLabel={closeSheetLabel}
        onBack={musicOpen ? () => setMusicOpen(false) : undefined}
        backLabel={backLabel}
        title={
          musicOpen
            ? localized(bootstrap.language, "Music to fall asleep to", "Musik zum Einschlafen")
            : localized(bootstrap.language, "Sleep timer", "Sleep-Timer")
        }
      >
        {musicOpen ? (
          renderLibraryPicker(sleepForm.playlistUri, sleepRecents.recents)
        ) : dashboard.sleep.active ? (
          <div class="sheet-stack">
            <div class="state-card">
              <h3>{formatCountdown(dashboard.sleep.remaining_seconds, bootstrap.language)}</h3>
              <div class="progress-bar" aria-hidden="true">
                <span style={`width:${clamp(Number(dashboard.sleep.progress_percent || 0), 0, 100)}%`} />
              </div>
              <button
                type="button"
                class="secondary-button"
                disabled={busyAction === "sleep-stop"}
                onClick={() => void handleSleepStop()}
              >
                {busyAction === "sleep-stop"
                  ? localized(bootstrap.language, "Stopping...", "Stoppt...")
                  : localized(bootstrap.language, "Stop sleep timer", "Sleep-Timer stoppen")}
              </button>
            </div>
          </div>
        ) : (
          <div class="sheet-stack">
            <section>
              <h3 class="group-title">{localized(bootstrap.language, "Duration in minutes", "Dauer in Minuten")}</h3>
              <div class="chip-row">
                {DURATION_OPTIONS.map((option) => {
                  const active = sleepForm.duration === String(option);
                  return (
                    <button
                      key={option}
                      type="button"
                      class={`choice-chip ${active ? "is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() =>
                        setSleepForm((current) => ({
                          ...current,
                          duration: String(option),
                          customDuration: String(option)
                        }))
                      }
                    >
                      {option}
                    </button>
                  );
                })}
                <button
                  type="button"
                  class={`choice-chip ${sleepForm.duration === "custom" ? "is-active" : ""}`}
                  aria-pressed={sleepForm.duration === "custom"}
                  onClick={() => setSleepForm((current) => ({ ...current, duration: "custom" }))}
                >
                  {localized(bootstrap.language, "Other", "Andere")}
                </button>
              </div>
              {sleepForm.duration === "custom" ? (
                <input
                  class="field-input"
                  type="number"
                  min="1"
                  max="480"
                  aria-label={localized(bootstrap.language, "Custom duration in minutes", "Benutzerdefinierte Dauer in Minuten")}
                  value={sleepForm.customDuration}
                  onInput={(event) =>
                    setSleepForm((current) => ({
                      ...current,
                      customDuration: (event.currentTarget as HTMLInputElement).value
                    }))
                  }
                />
              ) : null}
            </section>

            <section>
              <h3 class="group-title">{localized(bootstrap.language, "Fall asleep to", "Einschlafen mit")}</h3>
              <div class="group">
                {renderMusicRow(sleepForm.playlistUri, "", sleepRecents.recents)}
                <DevicePicker
                  title={t("device_label", localized(bootstrap.language, "Speaker", "Lautsprecher"))}
                  devices={dashboard.devices}
                  selectedKey={sleepForm.deviceName}
                  savedName={sleepForm.deviceName}
                  status={devicesStatus}
                  offline={networkStatus === "offline"}
                  onSelect={(device) => setSleepForm((current) => ({ ...current, deviceName: device.name }))}
                  onRefresh={() => void refreshDashboard(true)}
                  t={t}
                  language={bootstrap.language}
                />
                <VolumeSlider
                  label={localized(bootstrap.language, "Sleep volume", "Sleep-Lautstärke")}
                  value={sleepForm.volume}
                  onInput={(volume) => setSleepForm((current) => ({ ...current, volume }))}
                />
                <ToggleField
                  label={localized(bootstrap.language, "Shuffle", "Zufällige Reihenfolge")}
                  checked={sleepForm.shuffle}
                  onChange={(checked) => setSleepForm((current) => ({ ...current, shuffle: checked }))}
                />
              </div>
            </section>

            <button
              type="button"
              class="primary-button"
              disabled={busyAction === "sleep"}
              onClick={() => void handleSleepStart()}
            >
              {busyAction === "sleep"
                ? localized(bootstrap.language, "Starting...", "Startet...")
                : localized(bootstrap.language, "Start sleep timer", "Sleep-Timer starten")}
            </button>
          </div>
        )}
      </Sheet>

      <Sheet
        id="play-sheet"
        open={surface === "play"}
        onClose={closeSurface}
        closeLabel={closeSheetLabel}
        title={localized(bootstrap.language, "Play music", "Musik abspielen")}
      >
        <div class="sheet-stack">
          <div class="group">
            <DevicePicker
              title={localized(bootstrap.language, "Play on", "Abspielen auf")}
              devices={dashboard.devices}
              selectedKey={playForm.deviceId}
              status={devicesStatus}
              offline={networkStatus === "offline"}
              onSelect={(device) => {
                const deviceId = device.id || "";
                writeLastDeviceId(deviceId);
                setPlayForm((current) => ({ ...current, deviceId, deviceName: device.name }));
              }}
              onRefresh={() => void refreshDashboard(true)}
              t={t}
              language={bootstrap.language}
            />
          </div>
          {renderLibraryPicker(playForm.contextUri, playRecents.recents, handleQuickPlay)}
        </div>
      </Sheet>

      <Sheet
        id="settings-sheet"
        open={surface === "settings"}
        onClose={closeSurface}
        closeLabel={closeSheetLabel}
        title={localized(bootstrap.language, "Settings", "Einstellungen")}
      >
        <div class="sheet-stack" data-testid="settings-sheet">
          <section>
            <h3 class="group-title">Spotify</h3>
            <div class="group settings-group">
              {account.status === "connected" && account.profile ? (
                <div class="row account-card">
                  <Artwork class="account-avatar" src={account.profile.avatar_url} fallback={icon("spotify")} />
                  <span class="row-copy">
                    <span class="row-title">{account.profile.display_name || "Spotify"}</span>
                    <span class="row-meta">{account.profile.email || localized(bootstrap.language, "Connected", "Verbunden")}</span>
                  </span>
                  {account.profile.product === "premium" ? <span class="row-value">Premium</span> : null}
                </div>
              ) : (
                <div class="row">
                  <span class="row-copy">
                    <span class="row-title">{localized(bootstrap.language, "Account", "Konto")}</span>
                    <span class={`row-meta ${accountHasProblem ? "is-danger" : ""}`}>{accountMessage}</span>
                  </span>
                </div>
              )}
              <button
                type="button"
                class="row row-action"
                aria-expanded={credentialsVisible}
                aria-controls="spotify-credentials"
                data-testid="credentials-toggle"
                onClick={() => setCredentialsOpen(!credentialsVisible)}
              >
                <span class="row-copy">
                  <span class="row-title">{localized(bootstrap.language, "Credentials", "Zugangsdaten")}</span>
                  <span class="row-meta">
                    {localized(bootstrap.language, "Client ID, secret, token, username", "Client ID, Secret, Token, Benutzername")}
                  </span>
                </span>
                <span class={`row-chevron ${credentialsVisible ? "is-open" : ""}`}>{icon("chevron")}</span>
              </button>
              {credentialsVisible ? (
                <div id="spotify-credentials" class="credentials">
                  <div class="field-group">
                    <label class="field-label" for="spotify-client-id">
                      Client ID
                    </label>
                    <div class="credential-input-shell">
                      {!spotifyForm.clientId && hasSpotifyClientId ? (
                        <span
                          id="spotify-client-id-display"
                          class={`credential-display ${showClientId ? "is-revealed" : "is-masked"}`}
                          aria-live="polite"
                        >
                          {clientIdStoredPreview}
                        </span>
                      ) : null}
                      <input
                        id="spotify-client-id"
                        class="field-input credential-input"
                        type={showClientId ? "text" : "password"}
                        autoComplete="off"
                        placeholder={!hasSpotifyClientId ? localized(bootstrap.language, "Not set", "Nicht gesetzt") : ""}
                        value={spotifyForm.clientId}
                        onInput={(event) =>
                          handleSpotifyFieldChange("clientId", (event.currentTarget as HTMLInputElement).value)
                        }
                      />
                      {canToggleClientIdVisibility ? (
                        <button
                          type="button"
                          class="icon-button credential-visibility-toggle"
                          aria-label={
                            showClientId
                              ? localized(bootstrap.language, "Hide Spotify Client ID", "Spotify Client ID ausblenden")
                              : localized(bootstrap.language, "Show Spotify Client ID", "Spotify Client ID anzeigen")
                          }
                          aria-pressed={showClientId}
                          aria-controls="spotify-client-id spotify-client-id-display"
                          onClick={() => setShowClientId((current) => !current)}
                        >
                          {icon(showClientId ? "eye-off" : "eye")}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div class="field-group">
                    <label class="field-label" for="spotify-client-secret">
                      Client Secret
                    </label>
                    <div class="credential-input-shell">
                      {!spotifyForm.clientSecret && hasSpotifyClientSecret ? (
                        <span
                          id="spotify-client-secret-display"
                          class={`credential-display ${showClientSecret ? "is-revealed" : "is-masked"}`}
                          aria-live="polite"
                        >
                          {clientSecretStoredPreview}
                        </span>
                      ) : null}
                      <input
                        id="spotify-client-secret"
                        class="field-input credential-input"
                        type={showClientSecret ? "text" : "password"}
                        autoComplete="off"
                        placeholder={!hasSpotifyClientSecret ? localized(bootstrap.language, "Not set", "Nicht gesetzt") : ""}
                        value={spotifyForm.clientSecret}
                        onInput={(event) =>
                          handleSpotifyFieldChange("clientSecret", (event.currentTarget as HTMLInputElement).value)
                        }
                      />
                      {canToggleClientSecretVisibility ? (
                        <button
                          type="button"
                          class="icon-button credential-visibility-toggle"
                          aria-label={
                            showClientSecret
                              ? localized(bootstrap.language, "Hide Spotify Client Secret", "Spotify Client Secret ausblenden")
                              : localized(bootstrap.language, "Show Spotify Client Secret", "Spotify Client Secret anzeigen")
                          }
                          aria-pressed={showClientSecret}
                          aria-controls="spotify-client-secret spotify-client-secret-display"
                          onClick={() => setShowClientSecret((current) => !current)}
                        >
                          {icon(showClientSecret ? "eye-off" : "eye")}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div class="field-group">
                    <label class="field-label" for="spotify-refresh-token">
                      Refresh Token
                    </label>
                    <div class="credential-input-shell">
                      {!spotifyForm.refreshToken && hasSpotifyRefreshToken ? (
                        <span
                          id="spotify-refresh-token-display"
                          class={`credential-display ${showRefreshToken ? "is-revealed" : "is-masked"}`}
                          aria-live="polite"
                        >
                          {refreshTokenStoredPreview}
                        </span>
                      ) : null}
                      <input
                        id="spotify-refresh-token"
                        class="field-input credential-input"
                        type={showRefreshToken ? "text" : "password"}
                        autoComplete="off"
                        placeholder={!hasSpotifyRefreshToken ? localized(bootstrap.language, "Optional fallback: paste token manually", "Optional: Token manuell einfügen") : ""}
                        value={spotifyForm.refreshToken}
                        onInput={(event) =>
                          handleSpotifyFieldChange("refreshToken", (event.currentTarget as HTMLInputElement).value)
                        }
                      />
                      {canToggleRefreshTokenVisibility ? (
                        <button
                          type="button"
                          class="icon-button credential-visibility-toggle"
                          aria-label={
                            showRefreshToken
                              ? localized(bootstrap.language, "Hide Spotify Refresh Token", "Spotify Refresh Token ausblenden")
                              : localized(bootstrap.language, "Show Spotify Refresh Token", "Spotify Refresh Token anzeigen")
                          }
                          aria-pressed={showRefreshToken}
                          aria-controls="spotify-refresh-token spotify-refresh-token-display"
                          onClick={() => setShowRefreshToken((current) => !current)}
                        >
                          {icon(showRefreshToken ? "eye-off" : "eye")}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div class="field-group">
                    <label class="field-label" for="spotify-username">
                      {localized(bootstrap.language, "Username", "Benutzername")}
                    </label>
                    <input
                      id="spotify-username"
                      class="field-input"
                      type="text"
                      autoComplete="off"
                      placeholder={localized(bootstrap.language, "Spotify username", "Spotify Benutzername")}
                      value={spotifyForm.username}
                      onInput={(event) =>
                        handleSpotifyFieldChange("username", (event.currentTarget as HTMLInputElement).value)
                      }
                    />
                  </div>

                  <div class="sheet-actions">
                    <button
                      type="button"
                      class="secondary-button"
                      disabled={spotifyReloadDisabled}
                      onClick={() => void handleSpotifyReload()}
                    >
                      {spotifyReloadDisabled
                        ? localized(bootstrap.language, "Reloading...", "Lädt neu...")
                        : localized(bootstrap.language, "Reload status", "Status neu laden")}
                    </button>
                    <button
                      type="button"
                      class="secondary-button"
                      onClick={handleSpotifyConnect}
                    >
                      {localized(bootstrap.language, "Connect Spotify", "Mit Spotify verbinden")}
                    </button>
                    <button
                      type="button"
                      class="secondary-button"
                      disabled={spotifyDisconnectDisabled || !hasSpotifyRefreshToken}
                      onClick={() => void handleSpotifyDisconnect()}
                    >
                      {spotifyDisconnectDisabled
                        ? localized(bootstrap.language, "Disconnecting...", "Trennt...")
                        : localized(bootstrap.language, "Disconnect", "Trennen")}
                    </button>
                    <button
                      type="button"
                      class="primary-button"
                      disabled={spotifySaveDisabled}
                      onClick={() => void handleSpotifySettingsSave()}
                    >
                      {spotifySaveDisabled
                        ? localized(bootstrap.language, "Saving...", "Speichert...")
                        : localized(bootstrap.language, "Save credentials", "Zugangsdaten speichern")}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </section>

          <section>
            <h3 class="group-title">{localized(bootstrap.language, "Home screen", "Startseite")}</h3>
            <div class="group settings-group">
              <ToggleField
                label={localized(bootstrap.language, "Show sleep timer", "Sleep-Timer anzeigen")}
                checked={settings.feature_flags.sleep_timer}
                onChange={(checked) => void updateSetting("feature_flags.sleep_timer", checked)}
              />
              <ToggleField
                label={localized(bootstrap.language, "Show music selection", "Musikauswahl anzeigen")}
                description={localized(
                  bootstrap.language,
                  "Also applies to the alarm and sleep timer",
                  "Gilt auch für Wecker und Sleep-Timer"
                )}
                checked={settings.feature_flags.music_library}
                onChange={(checked) => void updateSetting("feature_flags.music_library", checked)}
              />
            </div>
          </section>

          <section>
            <h3 class="group-title">{localized(bootstrap.language, "Appearance", "Darstellung")}</h3>
            <div class="group settings-group">
              <SelectRow
                id="settings-language"
                label={t("language_label", localized(bootstrap.language, "Language", "Sprache"))}
                value={settings.app.language}
                options={[
                  { value: "de", label: "Deutsch" },
                  { value: "en", label: "English" }
                ]}
                onChange={(value) => void updateSetting("app.language", value)}
              />
              <ToggleField
                label={localized(bootstrap.language, "Pure black", "Tiefschwarz")}
                description={localized(bootstrap.language, "For OLED displays", "Für OLED-Displays")}
                checked={oledTheme}
                onChange={setOledTheme}
              />
            </div>
          </section>

          <section>
            <h3 class="group-title">
              {t("default_volume_label", localized(bootstrap.language, "Default volume", "Standard-Lautstärke"))}
            </h3>
            <div class="group settings-group">
              <VolumeSlider
                label={t("default_volume_label", localized(bootstrap.language, "Default volume", "Standard-Lautstärke"))}
                value={settings.app.default_volume}
                onInput={(value) =>
                  setSettings((current) => ({ ...current, app: { ...current.app, default_volume: value } }))
                }
                onCommit={(value) => void updateSetting("app.default_volume", value)}
              />
            </div>
          </section>

          <section>
            <h3 class="group-title">{localized(bootstrap.language, "Maintenance", "Wartung")}</h3>
            <div class="group settings-group">
              <button
                type="button"
                class="row row-action"
                disabled={busyAction === "clear-cache"}
                onClick={() => void handleClearCache()}
              >
                <span class="row-title">
                  {busyAction === "clear-cache"
                    ? localized(bootstrap.language, "Clearing cache...", "Zwischenspeicher wird geleert...")
                    : localized(bootstrap.language, "Clear cache", "Zwischenspeicher leeren")}
                </span>
              </button>
            </div>
          </section>
          <p class="sheet-note">
            SpotiPi {bootstrap.app.version}
            {settings.environment === "production" ? "" : ` · ${settings.environment}`}
          </p>
        </div>
      </Sheet>
    </Fragment>
  );
}
