// 패스프레이즈 실패 잠금(마스터 #3111) — 웹 로그인(/api/auth/login)과 OAuth 동의 화면(/oauth/authorize 의 패스프레이즈)이 같은 계수기를 쓴다.
//   IP 당 10분 창에 실패 10번이면 그 창이 끝날 때까지 두 길 모두 잠긴다. 성공하면 그 IP 계수를 지운다. 메모리에만 둔다(다시 띄우면 비워진다).
export const PASS_FAIL_MAX = 10;
export const PASS_FAIL_WINDOW_MS = 10 * 60_000;

export class PassLimiter {
  private readonly fails = new Map<string, { n: number; until: number }>();

  /** 지금 잠겨 있나 */
  locked(ip: string, t = Date.now()): boolean {
    const f = this.fails.get(ip);
    return !!f && f.n >= PASS_FAIL_MAX && f.until > t;
  }

  /** 실패 하나 — 창이 지났으면 새 창 */
  fail(ip: string, t = Date.now()): void {
    const f = this.fails.get(ip);
    const cur = f && f.until > t ? f : { n: 0, until: t + PASS_FAIL_WINDOW_MS };
    cur.n++;
    this.fails.set(ip, cur);
  }

  /** 성공 — 그 IP 계수를 지운다 */
  reset(ip: string): void {
    this.fails.delete(ip);
  }
}
