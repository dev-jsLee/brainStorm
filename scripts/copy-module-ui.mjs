// 빌드 뒤 모듈 화면 조각(src/modules/<id>/ui/)을 dist/src/modules/<id>/ui/ 로 복사한다(v0.54.0 · 마스터 #2098).
//   tsc 는 .ts 만 옮기므로 face.js·face.html·face.css·i18n/*.json 은 여기서 — 서버(dist/src/modules/<id>/index.js)가 옆의 ui/ 를 읽는다.
//   배포(/opt/brainstorm)는 dist 만 가져가므로 이 복사가 없으면 모듈 화면이 시작할 때 «ui 파일 없음»으로 멈춘다.
import fs from 'node:fs';

// 커스텀 모듈(src/custom/<id>/ui/ · 마스터 #3032)도 같은 길 — 폴더가 없으면(공개본에 private 만 있던 경우 등) 건너뛴다.
//   dist/src/custom/ 에서 소스에 없는 모듈 폴더는 지운다 — 옛 빌드의 index.js 가 남으면 서버가 그 모듈을 찾아 버린다.
let n = 0;
for (const kind of ['modules', 'custom']) {
  const src = new URL(`../src/${kind}/`, import.meta.url);
  const out = new URL(`../dist/src/${kind}/`, import.meta.url);
  if (!fs.existsSync(src)) {
    if (kind === 'custom') fs.rmSync(out, { recursive: true, force: true });
    continue;
  }
  if (kind === 'custom' && fs.existsSync(out))
    for (const d of fs.readdirSync(out, { withFileTypes: true }))
      if (d.isDirectory() && !fs.existsSync(new URL(`${d.name}/`, src))) fs.rmSync(new URL(`${d.name}/`, out), { recursive: true, force: true });
  for (const d of fs.readdirSync(src, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const ui = new URL(`${d.name}/ui/`, src);
    if (!fs.existsSync(ui)) continue;
    const to = new URL(`${d.name}/ui/`, out);
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(ui, to, { recursive: true });
    n++;
  }
}
console.log(`모듈 화면 조각 ${n}벌 복사`);
