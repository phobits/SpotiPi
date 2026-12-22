// Weekdays follow the backend schema: 0=Monday … 6=Sunday. An empty list means "once".

const MINUTE_MS = 60_000;
const NIGHT_MINUTES = 12 * 60;

export function nextAlarmDate(time: string, weekdays: number[], now: Date): Date | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) {
    return null;
  }
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(now);
    candidate.setDate(candidate.getDate() + offset);
    candidate.setHours(Number(match[1]), Number(match[2]), 0, 0);
    const weekday = (candidate.getDay() + 6) % 7;
    if (candidate.getTime() > now.getTime() && (weekdays.length === 0 || weekdays.includes(weekday))) {
      return candidate;
    }
  }
  return null;
}

export function minutesUntil(target: Date, now: Date): number {
  return Math.max(0, Math.ceil((target.getTime() - now.getTime()) / MINUTE_MS));
}

/** Position within the last twelve hours before the alarm (0…1), or null outside of them. */
export function nightProgress(target: Date, now: Date): number | null {
  const remaining = minutesUntil(target, now);
  return remaining <= NIGHT_MINUTES ? 1 - remaining / NIGHT_MINUTES : null;
}

export function nightStart(target: Date): Date {
  return new Date(target.getTime() - NIGHT_MINUTES * MINUTE_MS);
}

/** "heute" / "morgen" / "am Montag" */
export function describeAlarmDay(target: Date, now: Date, language: string): string {
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOfDay(target) - startOfDay(now)) / (24 * 60 * MINUTE_MS));
  if (days === 0) {
    return language === "de" ? "heute" : "today";
  }
  if (days === 1) {
    return language === "de" ? "morgen" : "tomorrow";
  }
  const weekday = new Intl.DateTimeFormat(language, { weekday: "long" }).format(target);
  return language === "de" ? `am ${weekday}` : `on ${weekday}`;
}
