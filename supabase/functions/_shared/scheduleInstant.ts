// Explicit offset or Z after a date+time component (avoid matching date hyphens in YYYY-MM-DD).
const EXPLICIT_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/;

const NAIVE_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;

// Exceeds any real DST fall-back shift (30-120 min) so probing back lands on the pre-transition offset.
const REPEATED_TIME_PROBE_MS = 3 * 60 * 60 * 1000;

interface ParsedWallTime {
  wallUtcMs: number;
  ms: number;
}

function createZoneFormatter(zone?: string | null): Intl.DateTimeFormat | null {
  const trimmed = zone?.trim() ?? "";
  if (!trimmed || trimmed.toUpperCase() === "UTC") return null;
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: trimmed,
      calendar: "iso8601",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    // Unknown zone falls back to UTC, matching legacy behaviour.
    return null;
  }
}

function parseNaiveWallTime(raw: string): ParsedWallTime | null {
  const match = NAIVE_DATETIME_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const ms = match[7] ? Number(match[7].slice(0, 3).padEnd(3, "0")) : 0;

  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(wallUtcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return { wallUtcMs, ms };
}

function localWallUtcMs(epochMs: number, formatter: Intl.DateTimeFormat): number {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(epochMs)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function zoneOffsetMs(epochMs: number, formatter: Intl.DateTimeFormat): number {
  return localWallUtcMs(epochMs, formatter) - epochMs;
}

function resolveRepeatedInstant(
  wallUtcMs: number,
  candidateMs: number,
  formatter: Intl.DateTimeFormat,
): number {
  const earlierOffset = zoneOffsetMs(candidateMs - REPEATED_TIME_PROBE_MS, formatter);
  const earlierCandidate = wallUtcMs - earlierOffset;
  if (earlierCandidate < candidateMs && localWallUtcMs(earlierCandidate, formatter) === wallUtcMs) {
    return earlierCandidate;
  }
  return candidateMs;
}

/**
 * Convert a schedule timestamp string into a UTC instant string.
 * Explicit offsets and `Z` are kept unchanged; naive wall-clock timestamps are
 * resolved in the supplied IANA zone (or UTC when omitted/unknown), choosing
 * the earlier instant on repeated times and advancing past spring-forward gaps.
 */
export function toScheduleInstant(value: string, zone?: string | null): string {
  const trimmed = value.trim();
  if (!trimmed || EXPLICIT_OFFSET_RE.test(trimmed)) return value;

  const parsed = parseNaiveWallTime(trimmed);
  if (!parsed) return value;

  const formatter = createZoneFormatter(zone);
  if (!formatter) return new Date(parsed.wallUtcMs + parsed.ms).toISOString();

  const { wallUtcMs, ms } = parsed;
  const candidate1 = wallUtcMs - zoneOffsetMs(wallUtcMs, formatter);
  const candidate2 = wallUtcMs - zoneOffsetMs(candidate1, formatter);

  let resolvedMs: number;
  if (localWallUtcMs(candidate2, formatter) === wallUtcMs) {
    resolvedMs = resolveRepeatedInstant(wallUtcMs, candidate2, formatter);
  } else if (localWallUtcMs(candidate1, formatter) === wallUtcMs) {
    resolvedMs = resolveRepeatedInstant(wallUtcMs, candidate1, formatter);
  } else {
    // Non-existent local time in a spring-forward gap: the larger of the two bracketing
    // candidates is `W - O_before`, which lands `(W - gapStart)` past the transition.
    const candidate3 = wallUtcMs - zoneOffsetMs(candidate2, formatter);
    resolvedMs = Math.max(candidate2, candidate3);
  }

  return new Date(resolvedMs + ms).toISOString();
}
