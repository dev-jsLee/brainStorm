// 스케쥴 모듈(schedule · 마스터 #3064) — 반복 규칙과 다음 시각 계산. 순수 계산(DB·HTTP 없음) · 시험이 직접 부른다.
// 외부 cron 패키지를 쓰지 않는다 — 지원하는 꼴은 넷뿐이다:
//   daily    매일 HH:MM
//   weekdays 평일(월~금) HH:MM
//   weekly   고른 요일(0=일 … 6=토) HH:MM
//   interval N분마다(15분 이상 · 7일 이하) — 기준은 직전 회차(처음은 만들거나 켠 때)
// 시간대는 IANA 이름(기본 Asia/Seoul) — 벽시계 → 실제 시각은 Intl 로 그 시간대의 오프셋을 재서 구한다(DST 가 있는 곳도 맞춘다:
// 없는 시각(봄 건너뜀)은 오프셋 차만큼 뒤로 밀리고, 두 번 있는 시각(가을)은 앞의 것).

export const INTERVAL_MIN = 15;
export const INTERVAL_MAX = 7 * 24 * 60;
export const DEFAULT_TZ = 'Asia/Seoul';

export type Repeat =
  | { kind: 'daily'; time: string }
  | { kind: 'weekdays'; time: string }
  | { kind: 'weekly'; days: number[]; time: string }
  | { kind: 'interval'; minutes: number };

/** 검사 실패 — 모듈 store 가 400 으로 바꾼다 */
export class RepeatError extends Error {}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 시간대 이름이 맞나(Intl 이 아는가) */
export function validTz(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 받은 값(JSON)을 규칙으로 — 틀리면 RepeatError */
export function parseRepeat(v: unknown): Repeat {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RepeatError('repeat must be an object');
  const r = v as Record<string, unknown>;
  const time = () => {
    if (typeof r.time !== 'string' || !TIME_RE.test(r.time)) throw new RepeatError('repeat.time must be HH:MM (00:00–23:59)');
    return r.time;
  };
  switch (r.kind) {
    case 'daily':
      return { kind: 'daily', time: time() };
    case 'weekdays':
      return { kind: 'weekdays', time: time() };
    case 'weekly': {
      if (!Array.isArray(r.days) || !r.days.length || r.days.some((d) => !Number.isInteger(d) || (d as number) < 0 || (d as number) > 6))
        throw new RepeatError('repeat.days must be a non-empty list of 0(Sun)…6(Sat)');
      return { kind: 'weekly', days: [...new Set(r.days as number[])].sort((a, b) => a - b), time: time() };
    }
    case 'interval': {
      if (!Number.isInteger(r.minutes) || (r.minutes as number) < INTERVAL_MIN || (r.minutes as number) > INTERVAL_MAX)
        throw new RepeatError(`repeat.minutes must be an integer ${INTERVAL_MIN}…${INTERVAL_MAX}`);
      return { kind: 'interval', minutes: r.minutes as number };
    }
    default:
      throw new RepeatError('repeat.kind: daily | weekdays | weekly | interval');
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    fmtCache.set(tz, f);
  }
  return f;
}

/** 그 순간의 그 시간대 벽시계 */
export function wall(t: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number; wd: number } {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(new Date(t))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  const wd = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second, wd };
}

/** 그 순간의 오프셋(ms · 벽시계 − UTC) */
function offset(t: number, tz: string): number {
  const w = wall(t, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000;
}

/**
 * 그 시간대의 벽시계(y-mo-d h:mi) → 실제 시각(ms). 하루 앞뒤 오프셋 둘로 후보를 만들어 맞는 것을 고른다:
 * 둘 다 맞으면(가을 — 두 번 있는 시각) 앞의 것 · 하나면 그것 · 둘 다 아니면(봄 — 없는 시각) 전환 전 오프셋으로(벽시계가 뒤로 밀림)
 */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, 0);
  const before = offset(asUtc - 86_400_000, tz);
  const after = offset(asUtc + 86_400_000, tz);
  const ok = [asUtc - before, asUtc - after].filter((t, i) => offset(t, tz) === (i === 0 ? before : after));
  return ok.length ? Math.min(...ok) : asUtc - before;
}

/** after 보다 엄밀히 뒤인 다음 회차(ms) */
export function nextAfter(rule: Repeat, tz: string, after: number): number {
  if (rule.kind === 'interval') return after + rule.minutes * 60_000;
  const [h, mi] = rule.time.split(':').map(Number);
  const ok = (wd: number) => (rule.kind === 'daily' ? true : rule.kind === 'weekdays' ? wd >= 1 && wd <= 5 : rule.days.includes(wd));
  const w = wall(after, tz);
  for (let k = 0; k <= 8; k++) {
    const day = new Date(Date.UTC(w.y, w.mo - 1, w.d + k));
    if (!ok(day.getUTCDay())) continue;
    const t = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, mi, tz);
    if (t > after) return t;
  }
  throw new Error('nextAfter: no occurrence within 8 days'); // 규칙 검사를 지난 값이면 닿지 않는다
}

/**
 * 밀린 회차 정리 — 예정 시각 due(<= now)부터 now 까지 회차를 센다. 쏘는 것은 마지막 하나(at)뿐이고
 * 앞의 것은 놓친 것(missed)으로 센다(몰아 쏘지 않음 · 마스터 #3064). next = at 다음 회차(> now).
 * 아주 오래 꺼져 있었으면(상한을 넘으면) 세기를 멈추고 now 기준으로 다시 잡는다.
 */
export function catchUp(rule: Repeat, tz: string, due: number, now: number, cap = 100_000): { at: number; missed: number; next: number } {
  let at = due;
  let missed = 0;
  for (;;) {
    const n = nextAfter(rule, tz, at);
    if (n > now) return { at, missed, next: n };
    at = n;
    missed++;
    if (missed >= cap) {
      const next = nextAfter(rule, tz, now);
      return { at, missed, next };
    }
  }
}

/** 사람이 읽는 규칙(관리 화면은 자기 사전으로 그리므로 이것은 감사·로그용) */
export function describeRepeat(r: Repeat): string {
  if (r.kind === 'interval') return `every ${r.minutes}m`;
  if (r.kind === 'weekly') return `weekly ${r.days.join(',')} ${r.time}`;
  return `${r.kind} ${r.time}`;
}
