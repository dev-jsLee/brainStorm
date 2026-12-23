// 실행기 CLI 의 버전 — claim 에 실어 서버가 그 버전에 맞는 «권장» 모델을 고르게 한다(마스터 #3418 · src/models.ts).
//   어댑터는 그대로 두고 CLI 만 올리는 일이 흔하다 — 그래서 한 번 읽고 마는 대신 ttl 마다 다시 읽는다.
import { execFile } from 'node:child_process';

/** `codex-cli 0.179.0` · `2.1.356 (Claude Code)` → 버전만. 못 알아보면 null */
export function parseCliVersion(out: string): string | null {
  return out.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/)?.[1] ?? null;
}

/** 부를 때마다 지금 버전을 준다(ttl 동안 기억). 못 읽으면 null — claim 은 막지 않고, CLI 를 갈아 끼우는 중일 수 있어 곧(ttl 의 1/10) 다시 읽는다 */
export function cliVersionReader(bin: string, o: { ttlMs?: number; timeoutMs?: number } = {}): () => Promise<string | null> {
  const ttl = o.ttlMs ?? 300_000;
  let at = 0;
  let wait = ttl;
  let cur: Promise<string | null> | null = null;
  return () => {
    if (!cur || Date.now() - at >= wait) {
      at = Date.now();
      wait = ttl;
      cur = new Promise((resolve) => {
        execFile(bin, ['--version'], { timeout: o.timeoutMs ?? 10_000 }, (err, stdout) => {
          const v = err ? null : parseCliVersion(String(stdout));
          if (!v) wait = ttl / 10;
          resolve(v);
        });
      });
    }
    return cur;
  };
}
