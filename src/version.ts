// 서버 판(마스터 #2269 «화면에 판 표시가 없어 실제 쓰는 쪽에 적용됐는지 모르겠다»). 시작할 때 한 번 읽는다.
// version = package.json 의 version · commit = 빌드 때 scripts/build-info.mjs 가 dist/build-info.json 에 적은 git 짧은 해시(없으면 null).
// 배포 사본(/opt/brainstorm)에는 .git 이 없다 — 그래서 실행 중에 git 을 부르지 않고 빌드 때 적어 둔 것만 읽는다.
import fs from 'node:fs';

function readJson(rel: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
  } catch {
    return null;
  }
}

const pkg = readJson('../../package.json');
const info = readJson('../build-info.json');

export const SERVER_VERSION: string = typeof pkg?.version === 'string' ? pkg.version : '0';
export const SERVER_COMMIT: string | null = typeof info?.commit === 'string' && /^[0-9a-f]{4,40}$/.test(info.commit) ? info.commit : null;
