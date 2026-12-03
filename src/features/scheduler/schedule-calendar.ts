import type { SchedulePattern, ScheduleDefinition, SchedulePreview } from "../../core/scheduler-contracts";

export function nextOccurrence(pattern: SchedulePattern, from: number, definition?: ScheduleDefinition): number | undefined {
  if (pattern.kind === "cron") return nextCron(pattern.expression, pattern.timeZone, from);
  if (pattern.kind === "once") return definition?.lastRunAt !== undefined ? undefined : pattern.runAt;
  if (pattern.kind === "interval") return from + pattern.everyMs;
  if (pattern.timeZone) return nextZonedOccurrence(pattern, from);
  const date = new Date(from);
  const candidate = new Date(date);
  candidate.setHours(pattern.hour, pattern.minute, 0, 0);
  if (pattern.kind === "daily") {
    if (candidate.getTime() <= from) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  const days = (pattern.weekday - candidate.getDay() + 7) % 7;
  candidate.setDate(candidate.getDate() + days);
  if (candidate.getTime() <= from) candidate.setDate(candidate.getDate() + 7);
  return candidate.getTime();
}

export function previewScheduleOccurrences(
  definition: Pick<ScheduleDefinition, "schedule" | "enabled" | "nextRunAt" | "overlapPending">,
  count: number,
): SchedulePreview[] {
  const upcoming: SchedulePreview[] = [];
  let at = definition.enabled ? definition.nextRunAt : undefined;
  while (at !== undefined && upcoming.length < count) {
    const catchUp = upcoming.length === 0 && definition.overlapPending;
    upcoming.push({ at, source: catchUp ? "catch-up" : "normal" });
    if (definition.schedule.kind === "once" || upcoming.length >= count) break;
    at = nextOccurrence(definition.schedule, at);
  }
  return upcoming;
}

export function validatePattern(pattern: SchedulePattern): void {
  if (pattern.kind === "cron") { parseCron(pattern.expression); assertTimeZone(pattern.timeZone); }
  if (pattern.kind === "once" && !Number.isFinite(pattern.runAt)) throw new Error("单次执行时间无效。 ");
  if (pattern.kind === "interval" && pattern.everyMs < 1_000) throw new Error("间隔至少为 1 秒。 ");
  if ((pattern.kind === "daily" || pattern.kind === "weekly")
    && (pattern.hour < 0 || pattern.hour > 23 || pattern.minute < 0 || pattern.minute > 59)) {
    throw new Error("每日或每周时间无效。 ");
  }
  if (pattern.kind === "weekly" && (pattern.weekday < 0 || pattern.weekday > 6)) {
    throw new Error("每周日期无效。 ");
  }
  if ((pattern.kind === "daily" || pattern.kind === "weekly") && pattern.timeZone) assertTimeZone(pattern.timeZone);
}

function nextZonedOccurrence(pattern: Extract<SchedulePattern, { kind: "daily" | "weekly" }>, from: number): number | undefined {
  const zone = pattern.timeZone!;
  const current = localParts(from, zone);
  const candidate = { year: current.year, month: current.month, day: current.day, hour: pattern.hour, minute: pattern.minute };
  if (pattern.kind === "daily") {
    let at = resolveLocal(candidate, zone);
    if (at <= from) {
      const tomorrow = addDays(candidate, 1);
      at = resolveLocal(tomorrow, zone);
    }
    return at;
  }
  const weekday = weekdayFor(candidate);
  let days = (pattern.weekday - weekday + 7) % 7;
  let at = resolveLocal(addDays(candidate, days), zone);
  if (at <= from) at = resolveLocal(addDays(candidate, days + 7), zone);
  return at;
}

type LocalDateTime = { year: number; month: number; day: number; hour: number; minute: number };

function localParts(timestamp: number, timeZone: string): LocalDateTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(timestamp);
  const value = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
  return { year: value.year, month: value.month, day: value.day, hour: value.hour, minute: value.minute };
}

function resolveLocal(value: LocalDateTime, timeZone: string): number {
  const wall = Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute, 0, 0);
  const offsets = new Set<number>();
  for (const delta of [0, -60, 60, -360, 360, -1440, 1440]) offsets.add(timeZoneOffset(wall + delta * 60_000, timeZone));
  const candidates = [...offsets]
    .map((offset) => wall - offset)
    .filter((candidate) => sameLocal(candidate, value, timeZone))
    .sort((left, right) => left - right);
  if (candidates.length > 0) return candidates[0];
  const before = timeZoneOffset(wall - 6 * 60 * 60_000, timeZone);
  const after = timeZoneOffset(wall + 6 * 60 * 60_000, timeZone);
  const shifted = wall + Math.max(0, after - before);
  const shiftedCandidates = [...offsets]
    .map((offset) => shifted - offset)
    .filter((candidate) => sameLocal(candidate, addMinutes(value, Math.max(0, after - before) / 60_000), timeZone))
    .sort((left, right) => left - right);
  if (shiftedCandidates.length > 0) return shiftedCandidates[0];
  for (let minute = 1; minute <= 180; minute += 1) {
    const probe = addMinutes(value, minute);
    const probeWall = Date.UTC(probe.year, probe.month - 1, probe.day, probe.hour, probe.minute);
    for (const offset of offsets) {
      const candidate = probeWall - offset;
      if (sameLocal(candidate, probe, timeZone)) return candidate;
    }
  }
  throw new Error(`无法解析时区 ${timeZone} 中的本地时间。`);
}

function timeZoneOffset(timestamp: number, timeZone: string): number {
  const value = localParts(timestamp, timeZone);
  const wall = Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute);
  return wall - timestamp;
}

function sameLocal(timestamp: number, value: LocalDateTime, timeZone: string): boolean {
  const actual = localParts(timestamp, timeZone);
  return actual.year === value.year && actual.month === value.month && actual.day === value.day
    && actual.hour === value.hour && actual.minute === value.minute;
}

function addDays(value: LocalDateTime, days: number): LocalDateTime {
  const date = new Date(Date.UTC(value.year, value.month - 1, value.day + days, value.hour, value.minute));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: date.getUTCHours(), minute: date.getUTCMinutes() };
}

function addMinutes(value: LocalDateTime, minutes: number): LocalDateTime {
  const date = new Date(Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute + minutes));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: date.getUTCHours(), minute: date.getUTCMinutes() };
}

function weekdayFor(value: LocalDateTime): number {
  return new Date(Date.UTC(value.year, value.month - 1, value.day)).getUTCDay();
}

function assertTimeZone(timeZone: string): void {
  try { new Intl.DateTimeFormat("en-US", { timeZone }).format(); }
  catch { throw new Error(`IANA 时区无效：${timeZone}`); }
}

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function missedOccurrences(pattern: SchedulePattern, next: number, now: number): number {
  if (pattern.kind === "interval") return Math.max(1, Math.floor((now - next) / pattern.everyMs) + 1);
  return 1;
}

function parseCron(expression: string): number[][] {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Cron 需要 5 个字段：分 时 日 月 星期。");
  return fields.map((field, index) => {
    const [min, max] = [[0,59],[0,23],[1,31],[1,12],[0,7]][index];
    const values = new Set<number>();
    for (const part of field.split(',')) {
      const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
      if (!match) throw new Error("Cron 字段无效。");
      const step = Number(match[2] || 1);
      const range = match[1] === '*' ? [min,max] : match[1].split('-').map(Number);
      const start = range[0], end = range[1] ?? (match[2] ? max : start);
      if (step < 1 || start < min || end > max || start > end) throw new Error("Cron 数值超出范围。");
      for (let n = start; n <= end; n += step) values.add(index === 4 && n === 7 ? 0 : n);
    }
    return [...values].sort((a,b)=>a-b);
  });
}

function nextCron(expression: string, zone: string, from: number): number | undefined {
  const [minutes,hours,days,months,weekdays] = parseCron(expression);
  const raw = expression.trim().split(/\s+/);
  const today = localParts(from, zone);
  for (let offset=0; offset<366*5; offset++) {
    const date = addDays({...today,hour:0,minute:0}, offset);
    if (!months.includes(date.month)) continue;
    const day = days.includes(date.day), week = weekdays.includes(weekdayFor(date));
    if (!(raw[2] === '*' ? week : raw[4] === '*' ? day : day || week)) continue;
    for (const hour of hours) for (const minute of minutes) {
      if (!offset && (hour < today.hour || hour === today.hour && minute <= today.minute)) continue;
      const local = {...date,hour,minute};
      const at = resolveLocal(local, zone);
      if (at > from && sameLocal(at, local, zone)) return at;
    }
  }
  throw new Error("未来五年内没有符合该 Cron 的执行时间。");
}
