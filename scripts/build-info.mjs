// 빌드 뒤 dist/build-info.json 에 git 짧은 해시를 적는다(마스터 #2269) — src/version.ts 가 읽어 /healthz·/api/me 에 싣는다.
// git 이 없거나 저장소가 아니면 commit 은 null(판만 보인다). 배포 사본엔 .git 이 없으니 실행 중이 아니라 빌드 때 적는다.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

let commit = null;
try {
  commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
} catch {
  commit = null;
}
fs.mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../dist/build-info.json', import.meta.url), JSON.stringify({ commit, built_at: new Date().toISOString() }) + '\n');
