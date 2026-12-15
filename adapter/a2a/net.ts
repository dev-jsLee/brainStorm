// 바깥 주소 막기(SSRF) + 상대별 연결 풀 — A2A 어댑터가 상대에게 거는 HTTP(카드 · 접속 자리 · 파일 Part url)는 모두 여기를 지난다(v0.57.0 · 비전 #2492).
//
//   · 출처: 카드 출처(origin)와 다른 주소는 A2A_ALLOW_HOSTS(host · host:port)에 있어야만 쓴다.
//   · 주소 풀이: 이름을 DNS 로 푼 결과(모든 주소)를 본다 — 루프백 · 링크로컬(169.254/16 · fe80::/10) · 클라우드 메타데이터 · 0.0.0.0 · 멀티캐스트 ·
//     예약 대역은 언제나 막는다(허용 목록에 있어도). 사설 대역(10/8 · 172.16/12 · 192.168/16 · 100.64/10 · fc00::/7)은 카드 주소 자체가 사설일 때(홈랩)만.
//     연결 때 쓰는 lookup 에서 검사하므로 «검사한 주소 ≠ 붙는 주소»(DNS rebinding)가 안 생긴다. IP 를 그대로 쓴 주소는 연결 전에 검사한다.
//   · http(평문)는 사설 대역에서만 — 공인 주소로 가는 http 는 경고 없이 거절한다.
//   · 리다이렉트(3xx)는 따라가지 않고 오류로 끝낸다(redirect: 'manual' 과 같은 뜻).
//   · 크기: 본문은 상한까지만 읽는다(readCapped) — 넘으면 끊고 오류.
//   · 연결 풀: 상대(카드 주소) 하나에 keep-alive Agent 하나 — 같은 상대를 여러 참여자·여러 스레드가 써도 소켓을 나눠 쓴다.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import { A2AError } from './protocol.js';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type AddrClass = 'loopback' | 'linklocal' | 'metadata' | 'unspecified' | 'multicast' | 'reserved' | 'private' | 'public';

/** 언제나 막는 부류 */
export const ALWAYS_BLOCKED: ReadonlySet<AddrClass> = new Set(['loopback', 'linklocal', 'metadata', 'unspecified', 'multicast', 'reserved']);

function v4(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}

/** IPv6 → 8 개 16비트 칸(못 읽으면 null). 끝이 IPv4 꼴(::ffff:1.2.3.4)이면 두 칸으로 */
function v6(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (tail) {
    const o = v4(tail[1]);
    if (!o) return null;
    s = s.slice(0, -tail[1].length) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(':') : []);
  const head = part(halves[0]);
  const back = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - back.length;
  if ((halves.length === 1 && fill !== 0) || fill < 0) return null;
  const all = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...back];
  if (all.length !== 8 || !all.every((h) => /^[0-9a-f]{1,4}$/.test(h))) return null;
  return all.map((h) => parseInt(h, 16));
}

function classify4(o: number[]): AddrClass {
  const [a, b, c, d] = o;
  if (a === 0) return 'unspecified';
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) return c === 169 && d === 254 ? 'metadata' : 'linklocal';
  if (a === 100 && b === 100 && c === 100 && d === 200) return 'metadata'; // Alibaba
  if (a === 168 && b === 63 && c === 129 && d === 16) return 'metadata'; // Azure wireserver
  if (a === 192 && b === 0 && c === 0) return 'reserved'; // 192.0.0.0/24 (IETF · Oracle 메타데이터 192.0.0.192 포함)
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // CGNAT · 테일넷
  if (a >= 224 && a <= 239) return 'multicast';
  if (a >= 240) return 'reserved';
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return 'reserved'; // 문서용
  if (a === 198 && (b === 18 || b === 19)) return 'reserved'; // 벤치마크
  return 'public';
}

/** 주소 한 개의 부류. IP 가 아니면 'reserved'(막음) */
export function classifyIp(ip: string): AddrClass {
  const o = v4(ip);
  if (o) return classify4(o);
  const h = v6(ip);
  if (!h) return 'reserved';
  if (h.every((x) => x === 0)) return 'unspecified';
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return 'loopback';
  // IPv4 대응(::ffff:a.b.c.d) · IPv4 호환(::a.b.c.d) → 안쪽 IPv4 로
  if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0)) return classify4([h[6] >> 8, h[6] & 255, h[7] >> 8, h[7] & 255]);
  if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h.slice(2, 7).every((x) => x === 0) && h[7] === 0x254) return 'metadata'; // AWS IPv6
  if ((h[0] & 0xffc0) === 0xfe80) return 'linklocal';
  if ((h[0] & 0xffc0) === 0xfec0) return 'reserved'; // site-local(폐기)
  if ((h[0] & 0xff00) === 0xff00) return 'multicast';
  if ((h[0] & 0xfe00) === 0xfc00) return 'private';
  if (h[0] === 0x64 && h[1] === 0xff9b) return 'reserved'; // NAT64 — 안쪽 주소를 못 믿는다
  if (h[0] === 0x2001 && h[1] === 0x0db8) return 'reserved'; // 문서용
  if (h[0] === 0x2002) return 'reserved'; // 6to4
  return 'public';
}

export class BlockedError extends A2AError {
  constructor(message: string, readonly why: string) {
    super(message, null, 'BLOCKED', null);
  }
}

type LookupAll = (host: string) => Promise<{ address: string; family: number }[]>;
const sysLookup: LookupAll = (host) =>
  new Promise((res, rej) => dns.lookup(host, { all: true, verbatim: true }, (e, a) => (e ? rej(e) : res(a as { address: string; family: number }[]))));

export interface NetPolicy {
  /** 카드 출처(https://h:p) — 이것과 같은 출처는 허용 목록 없이 쓴다 */
  cardOrigin: string;
  /** 사설 대역을 허용하나(카드 주소가 사설일 때만 true) */
  allowPrivate: boolean;
  /** 카드 출처 밖에서 써도 되는 호스트 — 'host' 또는 'host:port'(소문자 · IPv6 는 [..]) */
  allowHosts: string[];
  /** 시험용 주입 — 이름 → 주소들 */
  lookup?: LookupAll;
}

/** 허용 목록 맞춤 — host 만 적으면 모든 포트, host:port 면 그 포트만 */
export function hostAllowed(u: URL, p: Pick<NetPolicy, 'cardOrigin' | 'allowHosts'>): boolean {
  if (u.origin === p.cardOrigin) return true;
  const host = u.hostname.toLowerCase();
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return p.allowHosts.some((h) => h === host || h === `${host}:${port}`);
}

/** 주소 풀이 전 검사 — 문법 · http(s) · 사용자정보 · 출처/허용 목록. 막히면 BlockedError */
export function checkTarget(raw: string, p: NetPolicy, what: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BlockedError(`${what}: 주소가 아니다`, 'bad_url');
  }
  if (!/^https?:$/.test(u.protocol)) throw new BlockedError(`${what}: http(s) 만 — ${u.protocol}`, 'scheme');
  if (u.username || u.password) throw new BlockedError(`${what}: 주소에 사용자·암호를 넣지 않는다`, 'userinfo');
  if (!hostAllowed(u, p)) throw new BlockedError(`${what}: 카드 출처(${p.cardOrigin}) 밖 호스트 ${u.host} — A2A_ALLOW_HOSTS 에 없다`, 'host_not_allowed');
  return u;
}

/** 풀린 주소 하나를 정책에 대 본다 — 막히면 사유, 괜찮으면 null */
export function vetAddress(ip: string, protocol: string, p: Pick<NetPolicy, 'allowPrivate'>): string | null {
  const c = classifyIp(ip);
  if (ALWAYS_BLOCKED.has(c)) return c;
  if (c === 'private' && !p.allowPrivate) return 'private';
  if (c === 'public' && protocol !== 'https:') return 'plain_http_public';
  return null;
}

/** 카드 주소 → 정책(사설 허용 여부). 카드 주소 자체가 막히는 곳이면 던진다 */
export async function policyForCard(cardUrl: string, allowHosts: string[], lookup?: LookupAll): Promise<NetPolicy> {
  const u = new URL(cardUrl);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs: string[];
  if (net.isIP(host)) addrs = [host];
  else {
    try {
      addrs = (await (lookup ?? sysLookup)(host)).map((a) => a.address);
    } catch (e) {
      throw new BlockedError(`Agent Card 를 못 받았다: 주소 풀이 실패 ${host} (${(e as Error).message})`, 'dns');
    }
  }
  const classes = addrs.map(classifyIp);
  const bad = classes.find((c) => ALWAYS_BLOCKED.has(c));
  if (bad) throw new BlockedError(`Agent Card 를 못 받았다: 막힌 주소(${bad}) — ${u.host}`, bad);
  const allPrivate = classes.length > 0 && classes.every((c) => c === 'private');
  if (!allPrivate && u.protocol !== 'https:') throw new BlockedError(`Agent Card 를 못 받았다: 공인 주소의 카드는 https 만 — ${u.host}`, 'plain_http_public');
  return { cardOrigin: u.origin, allowPrivate: allPrivate, allowHosts: allowHosts.map((h) => h.toLowerCase()), lookup };
}

/** 본문을 상한까지만 읽는다 — Content-Length 가 넘거나 읽다가 넘으면 끊고 오류 */
export async function readCapped(res: Response, max: number, what: string): Promise<Buffer> {
  const len = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(len) && len > max) {
    await res.body?.cancel().catch(() => {});
    throw new A2AError(`${what}: 너무 크다(${len} B > ${max} B)`, null, 'TOO_LARGE', res.status);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) throw new A2AError(`${what}: 너무 크다(> ${max} B)`, null, 'TOO_LARGE', res.status);
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

export interface PooledFetch {
  fetch: Fetch;
  /** 지금까지 연 TCP·TLS 소켓 수(시험·로그) */
  opened(): number;
  close(): void;
}

/**
 * 정책을 지키는 fetch + keep-alive 풀. node:http 로 직접 보내고(내장 fetch 의 300초 무응답 제한을 피한다 — adapter/openai/http.ts 와 같은 까닭),
 * 연결 때 lookup 이 풀린 주소를 모두 검사한다. 3xx 는 오류. 시간 상한은 부르는 쪽 signal 만 정한다.
 */
export function guardedFetch(p: NetPolicy, opts: { maxSockets?: number } = {}): PooledFetch {
  let opened = 0;
  const agentOpts = { keepAlive: true, maxSockets: opts.maxSockets ?? 16, maxFreeSockets: 4 };
  const httpAgent = new http.Agent(agentOpts);
  const httpsAgent = new https.Agent(agentOpts);
  for (const a of [httpAgent, httpsAgent]) {
    const orig = (a as any).createConnection.bind(a);
    (a as any).createConnection = (...args: unknown[]) => {
      opened++;
      return orig(...args);
    };
  }
  const lookupFor = (protocol: string) =>
    ((hostname: string, options: { all?: boolean }, cb: (...a: any[]) => void) => {
      (p.lookup ?? sysLookup)(hostname).then(
        (addrs) => {
          for (const a of addrs) {
            const why = vetAddress(a.address, protocol, p);
            if (why) return cb(new BlockedError(`막힌 주소(${why}) — ${hostname}`, why));
          }
          if (!addrs.length) return cb(new BlockedError(`주소 없음 — ${hostname}`, 'dns'));
          if (options?.all) cb(null, addrs);
          else cb(null, addrs[0].address, addrs[0].family);
        },
        (e) => cb(e),
      );
    }) as unknown as net.LookupFunction;

  const f: Fetch = (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      let u: URL;
      try {
        u = checkTarget(String(input), p, 'A2A 요청');
        const host = u.hostname.replace(/^\[|\]$/g, '');
        if (net.isIP(host)) {
          const why = vetAddress(host, u.protocol, p);
          if (why) throw new BlockedError(`막힌 주소(${why}) — ${u.host}`, why);
        }
      } catch (e) {
        return reject(e);
      }
      const signal = init.signal ?? undefined;
      const abortError = () => (signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      if (signal?.aborted) return reject(abortError());
      const https_ = u.protocol === 'https:';
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => (headers[k] = v));
      const req = (https_ ? https : http).request(u, { method: init.method ?? 'GET', headers, agent: https_ ? httpsAgent : httpAgent, lookup: lookupFor(u.protocol) }, (res) => {
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.resume();
          return reject(new BlockedError(`리다이렉트를 따라가지 않는다(HTTP ${status}) — ${u.host}`, 'redirect'));
        }
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
        const empty = status === 204 || status === 304 || init.method === 'HEAD';
        if (empty) res.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers: h }));
      });
      req.setTimeout(0);
      const onAbort = () => req.destroy(abortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal?.removeEventListener('abort', onAbort));
      req.on('error', reject);
      const b = init.body;
      if (b == null) req.end();
      else if (typeof b === 'string' || b instanceof Uint8Array) req.end(b);
      else reject(new TypeError('guardedFetch: body 는 문자열이나 바이트만'));
    });
  return {
    fetch: f,
    opened: () => opened,
    close: () => {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}
