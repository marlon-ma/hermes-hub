/**
 * Human phrasing for the common five-field cron forms, plus the timezone
 * arithmetic the schedule-verification badge needs.
 *
 * Deliberately tiny: anything this cannot phrase falls back to `null` and the
 * caller renders the raw expression in a <code> span — never a wrong sentence.
 * Client-safe (no server-only imports); edge cases are exercised in
 * `cron-phrase.examples.ts`, which both typechecks with this module and runs
 * standalone under `node --experimental-strip-types`.
 */

export type CronFields = {
  minute: string;
  hour: string;
  dayOfMonth: string;
  month: string;
  dayOfWeek: string;
};

const FIELD = /^[\d*,/-]+$/;

export function parseCron(expression: string): CronFields | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields.some((field) => !FIELD.test(field))) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

const WEEKDAYS: Record<string, string> = {
  "0": "Sunday", "1": "Monday", "2": "Tuesday", "3": "Wednesday",
  "4": "Thursday", "5": "Friday", "6": "Saturday", "7": "Sunday",
};

function plainInt(field: string, max: number): number | null {
  if (!/^\d{1,2}$/.test(field)) return null;
  const value = Number(field);
  return value <= max ? value : null;
}

/** "09:30" from plain-integer minute/hour fields; null for ranges and steps. */
export function clockTime(fields: CronFields): string | null {
  const minute = plainInt(fields.minute, 59);
  const hour = plainInt(fields.hour, 23);
  if (minute === null || hour === null) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * "Every day at 09:00" for the handful of shapes agents actually get scheduled
 * with. Returns null for anything it cannot say truthfully.
 */
export function humanizeCron(expression: string): string | null {
  const fields = parseCron(expression);
  if (!fields) return null;

  // Interval forms first: "*/15 * * * *" → every 15 minutes.
  const everyDay = fields.dayOfMonth === "*" && fields.month === "*" && fields.dayOfWeek === "*";
  const minuteStep = /^\*\/(\d{1,2})$/.exec(fields.minute);
  if (minuteStep && fields.hour === "*" && everyDay) {
    const step = Number(minuteStep[1]);
    return step === 1 ? "Every minute" : `Every ${step} minutes`;
  }
  const hourStep = /^\*\/(\d{1,2})$/.exec(fields.hour);
  if (plainInt(fields.minute, 59) !== null && hourStep && everyDay) {
    const step = Number(hourStep[1]);
    return step === 1 ? "Every hour" : `Every ${step} hours`;
  }
  if (plainInt(fields.minute, 59) !== null && fields.hour === "*" && everyDay) {
    return "Every hour";
  }

  const time = clockTime(fields);
  if (!time) return null;

  if (everyDay) return `Every day at ${time}`;

  if (fields.dayOfMonth === "*" && fields.month === "*") {
    if (fields.dayOfWeek === "1-5") return `Weekdays at ${time}`;
    if (fields.dayOfWeek === "0,6" || fields.dayOfWeek === "6,0") return `Weekends at ${time}`;
    const day = WEEKDAYS[fields.dayOfWeek];
    if (day) return `Every ${day} at ${time}`;
    const days = fields.dayOfWeek.split(",").map((part) => WEEKDAYS[part]);
    if (days.length > 1 && days.every(Boolean)) return `Every ${days.join(", ")} at ${time}`;
    return null;
  }

  if (fields.month === "*" && fields.dayOfWeek === "*") {
    const day = plainInt(fields.dayOfMonth, 31);
    if (day !== null && day >= 1) return `Monthly on day ${day} at ${time}`;
  }
  return null;
}

/** The timezone's UTC offset in minutes at a given instant, via Intl. */
export function timezoneOffsetMinutes(timezone: string, at: Date): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(at);
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? NaN);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
    if (Number.isNaN(asUtc)) return null;
    return Math.round((asUtc - at.getTime()) / 60_000);
  } catch {
    return null; // Unknown IANA name — the manifest recorded something Intl can't resolve.
  }
}

/** True when the zone's January and July offsets differ (it observes DST). */
export function timezoneObservesDst(timezone: string, year = new Date().getUTCFullYear()): boolean {
  const january = timezoneOffsetMinutes(timezone, new Date(Date.UTC(year, 0, 15)));
  const july = timezoneOffsetMinutes(timezone, new Date(Date.UTC(year, 6, 15)));
  return january !== null && july !== null && january !== july;
}

/**
 * The manifest cron (written in the requested timezone) converted to the UTC
 * expression the runtime scheduler should hold *for the current offset*.
 *
 * Only plain-integer minute/hour forms convert — and when the shift crosses
 * midnight while any day field is constrained, the day fields would need to
 * move too, so this returns null rather than fabricate an expression.
 */
export function convertCronToUtc(expression: string, timezone: string, at: Date): string | null {
  const fields = parseCron(expression);
  if (!fields) return null;
  const minute = plainInt(fields.minute, 59);
  const hour = plainInt(fields.hour, 23);
  if (minute === null || hour === null) return null;
  const offset = timezoneOffsetMinutes(timezone, at);
  if (offset === null) return null;

  const localTotal = hour * 60 + minute;
  const utcTotal = localTotal - offset;
  const wrapped = ((utcTotal % 1440) + 1440) % 1440;
  const crossesMidnight = utcTotal < 0 || utcTotal >= 1440;
  const dayConstrained = fields.dayOfMonth !== "*" || fields.dayOfWeek !== "*";
  if (crossesMidnight && dayConstrained) return null;

  const utcHour = Math.floor(wrapped / 60);
  const utcMinute = wrapped % 60;
  return `${utcMinute} ${utcHour} ${fields.dayOfMonth} ${fields.month} ${fields.dayOfWeek}`;
}

/** Field-level equality so "0 9 * * *" and "0  9 * * *" compare equal. */
export function cronEquals(left: string, right: string): boolean {
  const a = parseCron(left);
  const b = parseCron(right);
  if (!a || !b) return left.trim() === right.trim();
  return a.minute === b.minute && a.hour === b.hour && a.dayOfMonth === b.dayOfMonth
    && a.month === b.month && a.dayOfWeek === b.dayOfWeek;
}
