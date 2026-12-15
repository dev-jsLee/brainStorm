// 빌드 때 화면용 외부 라이브러리를 public/vendor/ 로 복사한다(v0.60.0 · 마스터 #2924 다이어그램).
//   mermaid 는 devDependency(화면에서만 쓴다) — 배포는 public/ 을 통째로 가져가므로 여기서 복사해 두면 서버가 /vendor/… 로 낸다.
//   public/vendor/ 는 git 에 안 넣는다(.gitignore). 없으면 경고만 — 다이어그램은 코드 블록으로 남는다
import fs from 'node:fs';

const files = [['../node_modules/mermaid/dist/mermaid.min.js', '../public/vendor/mermaid.min.js']];
fs.mkdirSync(new URL('../public/vendor/', import.meta.url), { recursive: true });
for (const [from, to] of files) {
  const f = new URL(from, import.meta.url);
  if (!fs.existsSync(f)) {
    console.warn(`vendor 없음: ${from} — npm ci 를 먼저`);
    continue;
  }
  fs.copyFileSync(f, new URL(to, import.meta.url));
  console.log(`vendor 복사: ${to.split('/').pop()}`);
}
