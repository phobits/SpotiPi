/** @jsxImportSource preact */
import { nightProgress, nightStart } from "../lib/alarm_time";

interface NightLineProps {
  target: Date;
  now: Date;
}

const START_X = 6;
const END_X = 314;
const RIM_Y = 12;
const DIP_Y = 50;

const hhmm = (date: Date) =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

/** The last twelve hours before the alarm; the dot is now. Hidden earlier in the day. */
export function NightLine({ target, now }: NightLineProps) {
  const progress = nightProgress(target, now);
  if (progress === null) {
    return null;
  }

  // Control points sit at thirds, so x is linear in time.
  const third = (END_X - START_X) / 3;
  const x = START_X + (END_X - START_X) * progress;
  const curveY = (t: number) => {
    const inner = 3 * t * (1 - t);
    return RIM_Y * (1 - inner) + DIP_Y * inner;
  };
  // de Casteljau: the elapsed part is the same curve split at `progress`.
  const y1 = RIM_Y + (DIP_Y - RIM_Y) * progress;
  const y2 = y1 + (DIP_Y - y1) * progress;
  const left = `${(x / 320) * 100}%`;

  return (
    <span class="night-line" data-testid="night-line" aria-hidden="true">
      <svg viewBox="0 0 320 46">
        <path
          class="night-line-track"
          d={`M${START_X} ${RIM_Y}C${START_X + third} ${DIP_Y} ${END_X - third} ${DIP_Y} ${END_X} ${RIM_Y}`}
        />
        <path
          class="night-line-elapsed"
          d={`M${START_X} ${RIM_Y}C${START_X + third * progress} ${y1} ${START_X + 2 * third * progress} ${y2} ${x} ${curveY(progress)}`}
        />
        <circle class="night-line-alarm" cx={END_X} cy={RIM_Y} r="4.5" />
        <circle class="night-line-now" cx={x} cy={curveY(progress)} r="6" />
      </svg>
      <span class="night-line-labels">
        <span style={progress < 0.16 ? "visibility:hidden" : undefined}>{hhmm(nightStart(target))}</span>
        <span class="night-line-now-label" style={`left:clamp(18px, ${left}, calc(100% - 18px))`}>
          {hhmm(now)}
        </span>
        <span style={progress > 0.84 ? "visibility:hidden" : undefined}>{hhmm(target)}</span>
      </span>
    </span>
  );
}
