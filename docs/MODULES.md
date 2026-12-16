# core 와 선택 모듈

> 2026-10-30 마스터 #1193 — «앞으로 추가할 기능들은 필수 기능과 선택 기능(모듈식 부착)으로 구분해서 올리도록 하자.
> 필수는 core 를 수정하는 거고, 선택은 필요한 사람이 가져다 쓰는 기능들로 만드는 거야. 플러그인 같은 거지.
> 지금 있는 기능들도 구분이 가능하면 분리작업을 진행해보자.»

> 2026-11-20 마스터 — «'사용자가 바깥에서 만든 기능을 꽂'는 건 하지 않을 거야. 어디까지나 내가 모든 서브기능들을 만들거고,
> 필요한 사용자들만 선택적으로 설치하는 방식으로 갈 거야.»
>
> 2026-11-20 마스터 #1873 — «questions까지는 기본 기능으로 편입시키고 이후 개발하는 기능들을 기본기능으로 할지,
> 설치기능으로 할지에 따라 개발을 다르게 하는 식으로 하자.»
>
> **질문함(`questions`)은 v0.44.0 에 core 로 들어왔다** — `src/questions/` · 설정과 무관하게 늘 붙는다 · 옛 설정에 남은 `questions` 는 받아 주고 무시한다(`FOLDED_INTO_CORE`).
> **새 기능은 짓기 전에 core/모듈부터 정한다**(아래 1절 기준) — 그 결정이 개발 방식을 가른다: core 면 core 를 고치고 판 B 이상·전체 시험,
> 모듈이면 `src/modules/<id>/` 꼴(3절)로 처음부터 짓고 꺼진 상태 시험을 같이 쓴다. 정하는 것은 마스터 몫이다 — 구현 에이전트가 착수 보고 첫 줄에 «core / 모듈(id)» 안과 근거를 적고, 마스터가 바꾸면 따른다.
>
> **모듈은 이 저장소 안에서만 만든다.** 바깥 코드를 불러들이는 플러그인 적재(동적 import·외부 패키지 경로·마켓)는 만들지 않는다.
> 사용자가 고르는 것은 «어느 모듈을 켤까»뿐이다 — **v0.53.0 부터 관리 화면 «모듈»(또는 `brainstorm-admin modules install <id>`)이 설치다**(마스터 #2098 · 다시 띄우지 않음). `BRAINSTORM_MODULES` 는 아직 한 번도 고르지 않은 모듈의 기본값으로 남았다.

이 문서는 분리의 기준과 결과다. **v0.25.0 에 분리가 끝났다**(마스터 #1193·#1196·#1207·#1213): 공식 모듈(`face`·`delegations`·`requests`·`merge` · v0.65.0 에 `schedule` · v0.68.0 에 `oauth`)은 — v0.40.0 에 다섯째 `questions` 가 모듈로 섰다가 v0.44.0 에 core 로 들어갔다 — `src/modules/<id>/` 에 있고, `BRAINSTORM_MODULES` 에 없으면 안 붙는다. v0.62.0 에 `guestreq`(손님 요청함 · 운영자 bs 전용)가 섰고, **v0.63.0 에 모듈이 공식/커스텀으로 갈렸다**(마스터 #3032 · 8절) — `guestreq` 는 커스텀(`src/custom/guestreq/`)으로 옮겼다.

## 1. 가르는 기준

| | core(필수) | 선택 모듈 |
|---|---|---|
| 무엇 | 이것이 없으면 brainStorm 이 대화 채널로 안 돈다 | 없어도 대화·배달·실행은 그대로 돈다 |
| 고치면 | core 를 고친다 — 판은 B 이상, 시험은 전체 | 그 모듈 폴더만 고친다 — 다른 모듈·core 시험이 안 깨져야 한다 |
| 끄면 | 끌 수 없다 | 경로는 `404 module_off`, UI 는 버튼이 안 보이고, 어댑터 claim 에 그 칸이 안 실린다. **데이터는 지우지 않는다** — 다시 켜면 그대로 |
| 공개본 | 늘 들어간다 | 들어가되 기본은 꺼짐(켜는 법은 README) |

새 기능을 올릴 때 커밋·판 제목 머리에 `[core]` 또는 `[mod:<id>]` 를 단다. 하나의 판이 core 와 모듈을 같이 고치면 core 쪽 변경을 «모듈이 쓰는 훅 하나 추가»로 줄일 수 있는지 먼저 본다.

## 2. 지금 있는 기능의 분류

### core

| 기능 | 자리 |
|---|---|
| 참여자 · 자격 증명(패스프레이즈 · 토큰 · 웹 세션) · 로그인 잠금 · 외부 공개 잠금 | `store.ts` 779–1160 · `config.ts` |
| 스레드 · 멤버 · 메시지 · 맥락 · 세대 교체(rotateSession) | `store.ts` 1168–2030 |
| 첨부 · 업로드 | `store.ts` 1860–1990 |
| 배달 · claim · run · 경과 · 취소 · 완료 · 실패 — 어댑터 규약 | `store.ts` 2163–2720 · `protocol.ts` |
| 스레드 멈춤·재개 · 이름 · 숨김 · 지우기 | `store.ts` 3242–3470 |
| 감사 로그 · 언어(i18n 틀) · 백업·복원 CLI · `/healthz` | `store.ts` 636–780 · `i18n.ts` · `backup.ts` |
| 실행 목록·상세(관리 화면) | `store.ts` 3090–3240 · `public/runs.js` · `admin.js` |
| 질문함 — 에이전트 질문지를 별도 창구로(v0.40.0 모듈 → **v0.44.0 core** · 마스터 #1873) · MCP 도구 셋(`ask_question`·`close_question`·`list_questions`) | `src/questions/` · `src/mcp.ts` · `public/questions.js` · 표는 장부 `module_migrations('questions', 1)` |
| `→ 이름` 전달 버튼 · 메시지 전달 · `← 스레드` 끌어오기 | `parseHandoff` · `forwardMessage` · `parsePull` — 끝줄 규약과 그 버튼의 서버 쪽. 요청이 막힐 때의 되돌이도 이 버튼이라 빼면 대화 흐름이 끊긴다. **전달(forward)은 5단계에서 다시 보고 core 에 남겼다** |

### 선택 모듈 — 공식(`src/modules/<id>/`)

| id | 기능 | 표(마이그레이션) | 경로 | UI | core 에 닿는 곳 |
|---|---|---|---|---|---|
| `face` | 대면 — 가운데 합의문을 둘이 번갈아 고침 | `face_rounds`·`face_revs`·`face_issues`(16) · `threads.mode` | `/api/threads/:id/face` · `/api/face/:id/*` 4 · 화면 `/modules/face/*` | `src/modules/face/ui/`(v0.54.0 — 모듈 폴더) | 마스터 글 올림(1749–1847) · claim 칸 `face`(2371) · 완료 가로채기(2537) · 실패(2713) · 스레드 모드 설정 |
| `delegations` | 위임 대장 — 일감과 만질 범위 선점 | `delegations`·`claims`(12) | `/api/delegations*` 8 | `claims.js` | 참여자 비활성(853–940) · WS `delegation` 알림 |
| `requests` | 에이전트 간 «요청»(`요청→`·`보류:`) · 짝 · 사슬 깊이 | `request_pairs`·`request_holds`(14) · `messages.source_kind='request'` | `/api/request-pairs` · holds | `app.js` 일부 | 완료 처리 안의 `parseRequest`·`parseHold`(2542·2574) |
| `merge` | 하위 스레드를 상위로 합치기 | `thread_merges`(17) | `/api/threads/:id/merge` | `app.js` 일부 | 스레드 목록에서 합친 하위 빼기 · 맥락 |
| `schedule` | 스케쥴 — 정한 시각(매일·평일·요일·N분마다)에 그 에이전트 이름·출처 관찰로 스레드에 글을 올려 깨움 · 일은 깨어난 에이전트가 함(v0.65.0 · 마스터 #3064·#3066) | `schedules`·`schedule_runs`(모듈 마이그레이션 `schedule` 1) | `/api/schedules*` 6 | `src/modules/schedule/ui/`(메뉴 «스케쥴» + 떠 있는 창 · 자리 `menu-work`·`overlay`) | `postMessage` 의 안쪽 길 `opts.selfWake` 하나(에이전트 자기 깨우기 · API 로는 못 탐) · 어댑터 프롬프트(원인 글이 자기 관찰 글이면 스케쥴 턴) · Store 칸 없음(`WeakMap`) · WS `schedules` |
| `oauth` | Claude 커넥터 — claude.ai 맞춤 커넥터(Claude Duet 등)가 OAuth(DCR · PKCE S256 · refresh 회전)로 `/mcp` 에 붙음 · 마스터 동의 화면 · 붙는 쪽은 에이전트 `duet`(v0.67.0 core → **v0.68.0 모듈** · 마스터 #3056·#3123·#3125 · `docs/OAUTH.md`) · **새 설치 기본 꺼짐**(인터넷에 OAuth 길을 여는 것이라 운영자가 켬 · `all` 에는 들어감) | `oauth_clients`·`oauth_codes`·`oauth_refresh`(**core 25** — 이미 깔린 번호라 core 에 둠 · 모듈 마이그레이션 없음) | `/.well-known/oauth-*` 4 · `/oauth/register`·`/oauth/authorize`(GET·POST)·`/oauth/token` | 서버가 내는 동의 화면 하나(모듈 `ui` 없음) | `ModuleCtx.passLimit`(웹 로그인과 한 패스프레이즈 실패 계수기) · `/mcp`(`src/mcp.ts` — 도구 다섯 `module:'oauth'`(v0.72.0 `log_turn` 더함) · 기본 방 `src/modules/oauth/home.ts`(v0.72.1 · CLI `participant mcp-home`) · 401 `WWW-Authenticate` 안내 · 꺼지면 범위 `mcp` 토큰 401 `module_off`) · core 에 남은 검사 «범위 `mcp` 토큰은 `/mcp` 만»(`mcpOnly`)·`createParticipant` `joinRoom:false` |

### 선택 모듈 — 커스텀(`src/custom/<id>/` · 8절)

| id | 공개 | 기능 | 표(마이그레이션) | 경로 | UI | core 에 닿는 곳 |
|---|---|---|---|---|---|---|
| `notice` | public | 공지 — 운영자 bs(`BRAINSTORM_NOTICE_ROLE=publish` · 기본)에서 쓴 공지를 손님 bs(`subscribe`)가 키 붙은 피드로 끌어와 띄움(v0.64.0 · 마스터 #3032) · 손님 인스턴스 기본 설치 | `notices`·`notice_reads`·`notice_sync`(모듈 마이그레이션 `notice` 1) | `/api/notices*` 6 + 피드 `GET /api/notices/feed`(키 머리) | `src/custom/notice/ui/`(메뉴 «공지» + 화면 위 띠 + 떠 있는 창 · 자리 `menu-work`·`overlay`) | 없음 — `WeakMap<Store, …>` · 설정은 `store.cfg.moduleEnv` · WS `notices` 알림 타입 하나 |
| `guestreq` | public | 손님 요청함 — 손님 bs 의 에이전트가 `request_host` 로 올린 기능·권한 요청을 운영자 bs 에 모아 보고 답함(v0.62.0 · 마스터 #3030) · **운영자 bs 전용** | `guest_requests`(모듈 마이그레이션 `guestreq` 1) | `/api/guest-requests*` 5 | `src/custom/guestreq/ui/`(메뉴 «요청함» + 떠 있는 창) | 없음 — Store 칸도 없다(모듈 안 `WeakMap<Store, …>`) · WS `guestreq` 알림 타입 하나 |

이미 모듈식인 것: **어댑터**(`adapter/*` — 쓰는 것만 깐다) · **배포 도구**(`deploy/` · `bs-job`). 개발 도구(`design-kit`·`phase2-evidence`·`design-snapshots`)는 공개본에서 뺀다.

## 3. 모듈 꼴

```
src/modules/<id>/
  index.ts   export const xModule: BrainstormModule — 붙이기(attach)·경로(routes)·화면(ui)
  store.ts   모듈의 일. class XStore { constructor(readonly s: Store) } — core 안쪽은 this.s.… 로 부른다
  rules.ts   (있으면) 순수 계산 — DB·HTTP 없음(face 의 합의문 계산)
  ui/        (있으면) 화면 조각 — <id>.js · <id>.html · <id>.css · i18n/ko.json·en.json (v0.54.0 · 6절)
```

```ts
interface BrainstormModule {
  id: ModuleId;
  manifest: { version: string; name: string; description: string };  // 판(모듈 자기 판) · 이름·설명은 i18n 키(mod.<id>.name/desc · ko/en)
  migrations?: { n: number; sql: string }[];  // 모듈 자기 번호 — module_migrations(module, n) 에 적는다 · 처음 설치할 때 돈다
  attach?(store: Store): void;                // 설치: Store 의 자기 칸을 채운다(store.face 등)
  detach?(store: Store): void;                // 제거: 그 칸을 null 로 — 데이터는 안 지운다
  routes?(f: FastifyInstance, ctx: ModuleCtx): void;  // 서버가 뜰 때 늘 붙고, 꺼져 있으면 켜짐 검사가 404 module_off
  ui?: { dir: string; scripts: string[]; styles?: string[]; html?: string };  // 화면 조각(v0.54.0 · 6절) — 설치돼 있을 때만 /modules/<id>/… 로 나간다
}
```

- 등록은 `src/modules.ts` 의 `REGISTRY` 한 줄. 이름은 `KNOWN_MODULES` — 모르는 이름이 env 에 있으면 서버가 시작을 멈춘다(오타로 기능이 조용히 꺼지지 않게).
- `ModuleCtx` = db · cfg · store · auth(로그인 preHandler) · passLimit(패스프레이즈 실패 계수기 — 웹 로그인과 한 계수기 · v0.68.0 `oauth` 때 더함). core 안쪽 메서드 중 모듈이 부르는 것은 `@internal` 표시다.
- **core 가 모듈을 부르는 자리는 칸 하나다**: `Store.face`·`.delegations`·`.requests`·`.merge` — 꺼지면 `null`. 일반 훅 목록을 따로 두지 않았다 — 칸을 보는 곳이 `grep 'this\.face'` 로 다 나오는 편이 지금 크기엔 낫다. 같은 자리를 여러 모듈이 다투게 되면 그때 판다.
- **설치/제거(v0.53.0 · 마스터 #2098)** — 다시 띄우지 않는다:
  - 관리 화면 메뉴 «모듈»(마스터만): 모듈마다 카드(이름·설명·판·상태·정한 곳) + [설치]/[제거](제거는 확인창 «데이터는 남습니다»).
  - API(마스터 쿠키만 · 그 밖 403 · 감사 `module.install`·`module.uninstall`): `GET /api/modules` → `{modules:[{id, version, name, description, installed, source: db|env, changed_at, changed_by, tables_kept?}]}` · `POST /api/modules/:id/install` · `POST /api/modules/:id/uninstall` → `{ok, changed, module, modules}`(같은 상태면 `changed:false` · 감사 `noop`) · 모르는 id 404 `unknown_module`.
  - CLI: `brainstorm-admin modules list|install <id>|uninstall <id>` — DB 행만 바꾸고, 돌고 있는 서버가 5초마다 맞춘다(`ModuleHost.sync`).
  - 상태는 표 `module_installs(module PK, installed, changed_at, changed_by)`(core 마이그레이션 23). **행이 있으면 행이 정답, 없으면 env `BRAINSTORM_MODULES`** 가 기본값(`face,delegations,…` 쉼표 · `all`(이름을 적어야 하는 `guestreq` 는 빠짐 — 7절) · 비면 core 만 · 모르는 이름은 지금처럼 시작을 멈춘다) — 옛 설치와 `.111` 의 `all` 은 그대로 켜져 있다. 한 번 화면에서 고른 모듈은 env 를 바꿔도 행을 따른다.
  - 어떻게: 모든 모듈의 경로를 늘 붙이고(`ModuleHost.mount` — 모듈마다 Fastify 하위 문맥 + `onRequest` 켜짐 검사), 설치 = 모듈 마이그레이션 + `attach`, 제거 = `detach`(Store 칸 null). 경로 핸들러는 `store.<칸>!` 을 부를 때마다 읽는다(붙일 때 잡아 두지 않는다). 바뀌면 WS `{t:'modules', modules}` → 열린 화면이 `/api/me` 를 다시 받아 단추·탭을 다시 그리고 연 대화를 다시 읽는다.
  - 살아 있는 집합을 보는 곳: `/api/me.modules` · MCP 도구 목록(`mountMcp` 이 부를 때마다) · claim 의 `request_rule`·`face`(Store 칸) — `cfg.modules` 는 이제 기본값으로만 읽는다.
- 끄면: 경로 404 · 단추·탭 없음 · 표와 행은 그대로(다시 켜면 돌아온다). 끝줄 `요청→`·`보류:` 는 그냥 글이 되고 claim 의 `request_rule: false` 로 어댑터가 규약을 안 싣는다.
- **옛 마이그레이션(12·14·16·17 · v0.68.0 에 `oauth` 의 25)은 core 에 그대로 둔다.** 이미 깔린 DB 의 번호를 다시 쓰면 위험하다 — 모듈을 꺼도 그 표는 비어서 남을 뿐이다. 새 모듈의 표부터 `migrations` 로 만든다.
- CLI 는 모듈 켜짐과 상관없이 자기가 부를 모듈 일을 직접 만든다(`new RequestStore(store)`).

## 4. 분리 결과

| 단계 | 일 | 판 |
|---|---|---|
| 1 | 틀 — `src/modules.ts`·`BRAINSTORM_MODULES`·`/api/me.modules` | v0.23.0 |
| 2 | `face` — store.ts 450줄 이동 | v0.24.0 |
| 3 | `delegations` | v0.25.0 |
| 4 | `requests` — 끝줄 파서·보류·짝 · claim `request_rule` | v0.25.0 |
| 5 | `merge` · `forward` 는 core 로 판정 | v0.25.0 |
| 6 | 설치/제거 1단계 — 매니페스트 · `module_installs`(마이그레이션 23) · 다시 띄우지 않는 설치 · `/api/modules` · 관리 화면 «모듈» · CLI `modules` (마스터 #2098) | v0.53.0 |
| 7 | 2단계 첫 판 — 화면 손잡이(`window.bsModules.register`) · `/modules/<id>/…` · `face` 화면을 `src/modules/face/ui/` 로(face.js·마크업·css·i18n) · `src/face.ts` → `src/modules/face/rules.ts` · SW 모듈 조각 네트워크 우선 (마스터 #2098) | v0.54.0 |
| 8 | 손님 요청함 `guestreq` — 첫 «이름을 적어야만 설치» 모듈(`EXPLICIT_ONLY`) · 화면 자리 `menu-work`·`overlay` (마스터 #3030) | v0.62.0 |
| 9 | 공식/커스텀 가르기 — `src/custom/<id>/` · 매니페스트 `kind`·`visibility` · 허용 목록 `BRAINSTORM_CUSTOM_MODULES` · `EXPLICIT_ONLY` 를 커스텀 규칙으로 흡수 · `guestreq` 를 커스텀(public)으로 · 관리 화면 «공식»·«커스텀» 탭 · git-lay 가 private 커스텀을 자동으로 뺌 (마스터 #3032) | v0.63.0 |
| 10 | 공지 `notice` — 커스텀 public · publish/subscribe 두 역할 · 피드 키 · 화면 위 띠 (마스터 #3032) | v0.64.0 |
| 11 | 스케쥴 `schedule` — 공식 · 에이전트 명의·관찰 출처로 자기 깨우기(core `postMessage` 안쪽 길 `selfWake`) · 반복 계산 `rules.ts` · 서버 안 타이머 (마스터 #3064·#3066) | v0.65.0 |
| 12 | Claude 커넥터 `oauth` — v0.67.0 core 의 MCP OAuth 를 공식 모듈로(경로·동의 화면·도구 넷 · 표는 core 25 그대로 · 새 설치 기본 꺼짐 · `all` 에는 들어감) · `ModuleCtx.passLimit` (마스터 #3123·#3125) | v0.68.0 |

시험: `npm test` 는 기본이 core 만이고 모듈 시험은 `setup({ modules: [...] })` 로 켠다 · `test/modules.test.ts` 가 모듈마다 끔/켬을 본다. 화면은 `scripts/ui-smoke.mjs`(전부 켬) + `scripts/ui-smoke-core.mjs`(core 만) — `npm run test:ui` 가 둘 다 돈다.

배포: 우리 `.111` 은 env 에 `BRAINSTORM_MODULES=all` — 새 설치의 기본은 core 만이다. **v0.68.0 의 `oauth` 처럼 core 에 있던 기능이 모듈로 나오면, 그 판으로 올릴 때 `all` 이 아닌 인스턴스는 그 모듈이 꺼진다** — 쓰던 곳이면 먼저 설치한다(데이터로 설치 상태를 짐작해 켜지 않는다 — 설치 상태의 출처는 «행 → env» 둘뿐이다). **옛 설치를 올릴 때는 env 에 이 줄을 먼저 넣거나, 올린 뒤 관리 화면 «모듈»에서 설치한다** — 안 하면 대면·위임 대장·요청·합치기가 꺼진다(데이터는 남는다).

새 기능을 올릴 때: 없어도 대화가 돌면 `src/modules/<새 id>/` 로 시작한다 — `KNOWN_MODULES`·`REGISTRY` 에 한 줄씩, 표는 `migrations`, 끔/켬 시험 한 벌.

## 5. 2단계: 화면 조각까지 모듈 폴더로 (마스터 #2098 · `face` 는 v0.54.0 에 끝남 · 나머지 셋은 다음 판)

1단계(v0.53.0)는 서버 쪽만 모듈 폴더에 모았다 — 화면은 아직 core 파일 안에 흩어져 있다(`public/face.js` · `index.html` 의 대면 마크업 · `style.css` 의 대면 규칙 · `i18n/*.json` 의 `face.*` 키 · `app.js` 안 합치기·요청 보류 줄). 2단계는:

- `src/modules/face/ui/` 에 `face.js`·대면 마크업 조각(html)·CSS·i18n(`ko.json`·`en.json`)을 옮긴다. 서버가 설치된 모듈의 `ui` 조각만 내어 준다(`/modules/<id>/…` · 서비스 워커 캐시 목록도 설치 집합을 따름).
- core `app.js` 에 화면 쪽 모듈 손잡이를 둔다 — 대화 머리 단추 · 보조 패널 탭 · 글 행 꾸밈 · WS 알림 받기 · 사전 더하기 정도의 작은 등록 함수(`registerModuleUi({ id, headerButtons, tabs, onNotice, … })`). 설치/제거 알림이 오면 그 조각을 붙이거나 떼고, 새로 고치지 않는다.
- 같은 꼴을 `delegations`(claims.js · 선점 탭) · `requests`(보류 줄) · `merge`(머리 단추·묶음 상자)에 차례로 넓힌다.
- **v0.54.0 에 한 것**(`face`): 위 첫째·둘째 — 손잡이 꼴은 아래 6절이 정본이다(계획의 `registerModuleUi` 는 `window.bsModules.register` 가 됐다). 다음 판에 남은 것: `delegations`(선점 탭 — 손잡이에 «보조 패널 탭» 자리가 더 필요) · `requests`(글 행의 보류 줄 — «글 행 꾸밈» 자리) · `merge`(머리 단추는 지금 자리로 되고, 묶음 상자는 «글 행 꾸밈»). 새 자리가 필요해지면 6절 표에 한 줄 더하고 core 에 그 부르는 곳 하나를 둔다.
- 이 저장소 안에서만 — 바깥 코드 적재·외부 패키지·마켓은 여전히 만들지 않는다(머리의 마스터 결정).

## 6. 모듈 만드는 법 (v0.54.0 · 마스터 #2098)

새 모듈을 지을 사람은 이 절만 보면 된다. 본보기는 `src/modules/face/`(서버·화면 다 있음)와 `src/modules/merge/`(서버만).
**모듈은 이 저장소 안에서만** — 바깥 코드를 읽어 들이는 길(동적 import·외부 패키지·마켓)은 만들지 않는다.

### 6.1 폴더

```
src/modules/<id>/
  index.ts          매니페스트·마이그레이션·attach/detach·routes·ui 를 담은 BrainstormModule 하나를 export
  store.ts          모듈의 일(class XStore { constructor(readonly s: Store) }) — core 안쪽 메서드는 this.s.… (@internal 표시된 것만)
  rules.ts          (선택) 순수 계산 — 시험이 직접 부른다
  ui/<id>.js        (선택) 화면 스크립트 — 6.5
  ui/<id>.html      (선택) 화면 마크업 조각 — <template data-slot="…">
  ui/<id>.css       (선택) 화면 규칙
  ui/i18n/ko.json   (화면이 있으면) 화면 글자 — en.json 등 core 의 모든 언어가 같은 키로
```

### 6.2 등록 — 세 줄

1. `src/modules.ts` 의 `KNOWN_MODULES` 에 `'<id>'` · `REGISTRY` 에 `xModule` · import 한 줄.
2. Store 에 칸이 필요하면 `store.ts` 에 `x: XStore | null = null` 하나 — core 가 모듈을 부르는 자리는 이 칸뿐이다(`grep 'this\.x'` 로 다 나오게).
3. 관리 화면 카드 글자: core 사전 `i18n/ko.json`·`en.json` 에 `mod.<id>.name`·`mod.<id>.desc`(모듈이 꺼져 있어도 카드는 보여야 하므로 core 사전).

### 6.3 매니페스트 · 마이그레이션 · 서버 경로

```ts
export const xModule: BrainstormModule = {
  id: 'x',
  manifest: { version: '1.0.0', name: 'mod.x.name', description: 'mod.x.desc' },   // 모듈 폴더를 고치면 version 을 올린다(화면 조각 ?v= 에도 쓰임)
  migrations: [{ n: 1, sql: 'CREATE TABLE x_items (…)' }],                     // 모듈 자기 번호 · module_migrations(module,n) · 처음 설치할 때 돈다 · 고친 번호는 다시 쓰지 않는다
  attach(store) { store.x = new XStore(store); },                              // 설치할 때마다
  detach(store) { store.x = null; },                                           // 제거 — 데이터는 안 지운다
  routes(f, { store, auth }) {                                                 // 서버가 뜰 때 늘 붙고, 꺼져 있으면 켜짐 검사가 404 module_off
    const x = () => store.x!;                                                  // 부를 때마다 읽는다(붙일 때 잡아 두지 않는다)
    f.get('/api/x', { preHandler: auth }, async (req) => x().list(req.principal!));
  },
  ui: { dir: fileURLToPath(new URL('./ui/', import.meta.url)), scripts: ['x.js'], styles: ['x.css'], html: 'x.html' },
};
```

- 설치/제거는 서버를 다시 띄우지 않는다 — 관리 화면 «모듈» · `POST /api/modules/<id>/install|uninstall` · CLI `brainstorm-admin modules …`. 바뀌면 WS `{t:'modules'}`.
- 서버 글자(오류 안내 `err.*` · 서버가 쓰는 글 `srv.*` · 에이전트 규약 `prompt.*`)는 core 사전에 둔다 — 서버의 `t()` 는 core 사전만 읽는다.
- 에이전트 claim 에 칸을 싣거나 완료를 가로채야 하면 core 의 그 자리에서 `this.x?.…` 로 부른다(face 의 claim `face` 칸 · 완료 가로채기가 본보기).

### 6.4 화면 조각이 나가는 길(서버)

| 길 | 무엇 | 꺼져 있으면 |
|---|---|---|
| `GET /modules/` | 설치된 모듈 중 `ui` 가 있는 것의 매니페스트 `{modules:[{id, version, scripts, styles, html, i18n}]}`(REGISTRY 순서) | 그 모듈이 빠짐 |
| `GET /modules/<id>/` | 그 모듈 매니페스트 하나(`html` 은 본문 그대로 · `i18n` 은 `{언어: 사전}`) | 404 `module_off` |
| `GET /modules/<id>/<파일>` | `ui.scripts`·`ui.styles` 에 적은 파일만(이름 `[A-Za-z0-9_-]+.(js\|css)`) · `?v=<판>` 은 무시 | 404 `module_off` · 목록 밖은 404 `not_found` |

- 모두 `Cache-Control: no-cache` · 로그인 없이 읽힌다(core 정적 파일과 같음 — 화면 코드에 비밀을 두지 않는다).
- 파일은 서버가 뜰 때 `ui.dir` 에서 확인한다 — 없으면 시작을 멈춘다(«npm run build 가 ui 폴더를 복사했나»).
- **빌드**: `npm run build` 의 `scripts/copy-module-ui.mjs` 가 `src/modules/*/ui/` 를 `dist/src/modules/*/ui/` 로 복사한다(tsc 는 .ts 만 옮김 · 배포는 `dist` 만 가져감).
- **서비스 워커**(`public/sw.js`): `/modules/…` 는 셸에 미리 넣지 않고 네트워크 우선 — 받은 것만 담아 두고(끊겼을 때만 씀) 404 를 받으면 담아 둔 것을 지운다. 그래서 설치 집합이 바뀌어도 SW 판을 올릴 필요는 없다(core 셸 파일을 고칠 때만 올린다).

### 6.5 화면 손잡이(브라우저 · `public/app.js` «모듈 화면 손잡이»)

부팅 때(첫 대화를 열기 전)와 모듈 알림 때 `syncModuleUi()` 가 `GET /modules/` 를 받아 맞춘다 — **새로 고치지 않는다**:

1. 처음 보는 모듈: `i18n` 을 `I18N.add` 로 더하고(core 키는 안 덮음) · `html` 의 `<template data-slot="이름">` 마다 그 내용을 `I18N.apply` 한 뒤 core `index.html` 의 `.mod-slot[data-slot="이름"]` 에 붙이고 · css 를 `<link data-module="<id>">` 로 붙이고 · 스크립트를 순서대로 **한 번** 읽는다(브라우저는 `<script src>` — CSP `script-src 'self'`).
2. 스크립트는 `window.bsModules.register({ id, setup(core) { …; return hooks } })` 를 부른다. `setup` 은 모듈마다 **한 번**.
3. 제거되면 `hooks.unmount()` → 조각 노드·css 를 뗀다(노드는 버리지 않음). 다시 설치되면 같은 노드를 다시 붙이고 `hooks.mount()`(스크립트·setup 은 다시 안 함 — 걸어 둔 이벤트가 그대로 산다).

**자리**(`data-slot`) — 지금 있는 것:

| 이름 | 어디 | 쓰는 모듈 |
|---|---|---|
| `convo-head` | 대화 머리 단추 줄(«상위로 합치기» 앞) · 좁은 화면 ⋯ 시트에도 이 안의 `button` 이 앞에 들어감 | face(«대면 모드») |
| `convo-main` | 대화 칸 — 메시지 목록(`#messages`) 바로 뒤 | face(세 열 `#face`) |
| `menu-work` | 주요 메뉴 «작업» 줄(«실행 상태» 뒤) — 안의 단추는 `.menu-item` 꼴을 쓰되 core 메뉴 처리(`data-menu` 이동)는 안 받는다 · 누름은 모듈이 건다 | guestreq(«요청함» · 배지 `.menu-count`) |
| `overlay` | `body` 끝(확인 상자 앞) — 떠 있는 창(`.modal`) 자리 · 서랍·변형 안에 갇히지 않는다 | guestreq(`#gr-modal`) |

자리 상자는 `display: contents` 라 조각이 그 줄·열의 칸이 된다. 새 자리가 필요하면 `index.html` 에 `.mod-slot` 하나 + 이 표 한 줄.

**`core`**(setup 이 받는 것 — 이것 밖의 core 전역에 기대지 않는다. 모듈 스크립트는 따로 읽힌다):
`S`(화면 상태 — `S.cur`·`S.detail`·`S.messages`·`S.me`·`S.modules`…) · `$`(id) · `el`(태그, 속성, …자식) · `t`(키, 값) · `api`(method, path, body) · `ask`({title,text,ok}) · `notify`(제목, 글) · `announce`(화면 읽기 알림) · `pname`(참여자 id → 이름) · `fillBody`(노드, 본문, 원문?) · `isPlain`(스레드) · `fmtHm`(시각) · `ensureSeq`(seq) · `loadOlder`(n) · `loadDetail()` · `renderRecipients()`.
더 필요하면 `modCore()` 에 하나 더하고 이 줄에 적는다.

**hooks**(전부 선택 · 한 모듈의 오류는 잡아서 찍고 core 는 계속 돈다):

| 이름 | 불리는 때 |
|---|---|
| `mount()` | 붙인 직후(처음 · 다시 설치) — 지금 연 대화에 맞춰 그린다 |
| `unmount()` | 떼기 직전 — 숨겼던 core 칸을 되살리고(face: `#messages`) 제 상태를 비운다 |
| `onThreadOpen(id)` | 다른 대화를 열 때(글을 받기 전) — 앞 대화 상태를 비운다 |
| `onDetail(detail)` | 대화 상세를 받을 때마다(`loadDetail` — 머리·받는 이 칸을 그리기 직전) |
| `onMessages()` | 새 글이 들어왔을 때 · 원문/마크다운 보기를 바꿨을 때 |
| `onNotice(n)` | 모든 WS 알림 — 자기 것(`n.t`)만 골라 쓴다 |
| `recipients(detail)` | 받는 이 칸을 그릴 때 — 노드 배열을 돌려주면 칩 대신 그것(처음 돌려준 모듈이 쥔다) · 아니면 `null` |

모듈 스크립트 머리 꼴:

```js
'use strict';
window.bsModules.register({
  id: 'x',
  setup(core) {
    const { S, $, el, t, api } = core;
    let mine = null;                       // 모듈 상태는 S 에 두지 않고 여기
    $('x-btn').addEventListener('click', …); // 조각 노드는 떼었다 붙여도 같은 노드 — 이벤트는 여기서 한 번
    return { mount() {…}, unmount() {…}, onDetail() {…}, onNotice(n) { if (n.t === 'x') … } };
  },
});
```

`window.bsModules.mounted()` 는 지금 붙은 모듈 id 목록(시험·디버그).

### 6.6 화면 글자(i18n)

- 화면 키는 `ui/i18n/<언어>.json` — 키 앞머리는 모듈 id(`x.…`), 마크업 조각의 `data-i18n` 은 `html.x.…`. core 사전과 **겹치면 안 된다**(core 를 안 덮으므로 모듈 글자가 안 보인다).
- `npm run i18n:check` 가 모듈 사전도 본다: core 의 모든 언어 파일이 있나 · ko 와 같은 키·자리표시 · core·다른 모듈과 안 겹치나 · 코드(`ui/*.js`·`*.html`)가 부르는 키가 core 또는 모듈 ko 에 있나.

### 6.7 시험

- 서버: `test/<id>.test.ts` — `setup({ modules: ['<id>'] })` 로 켜서 · `test/modules.test.ts` 에 끔/켬 한 벌(경로 404 `module_off` · 데이터 남음 · 다시 켜면 그대로). 화면이 있으면 `/modules/<id>/` 404↔200 도.
- 화면: `scripts/ui-smoke.mjs`(전부 켬) · `scripts/ui-smoke-core.mjs`(core 만 — 조각이 안 붙고 꺼진 길을 안 부름 · 재시작 없이 설치하면 조각이 붙고 제거하면 떨어짐 — face 가 본보기).
  jsdom 은 `<script src>` 를 안 돌리므로 시험이 `window.BS_LOAD_SCRIPT = async (src) => w.eval(await (await w.fetch(src)).text())` 로 바꿔 낀다(그래서 모듈 스크립트는 core 전역 대신 `core` 만 쓴다).
- 다 돌린다: `npm test` · `npm run test:ui` · `npm run i18n:check` · (배치를 바꿨으면) `npm run test:layout`.
- 판: 모듈 폴더만 고쳤으면 `[mod:<id>]` 머리 + 모듈 `manifest.version` 을 올린다. core 의 손잡이·자리를 더했으면 `[core]` 도.

## 7. 이름을 적어야만 설치되는 모듈 (v0.62.0 → v0.63.0 에 8절로 흡수)

v0.62.0 의 `EXPLICIT_ONLY`(`all` 에 안 들어가는 모듈 목록 · 그때 `guestreq` 하나)는 **v0.63.0 에 없앴다** — «`all` 에 안 들어감»은 이제 커스텀 모듈 전부의 규칙이다(8절). `all` = 공식 모듈 전부.

## 8. 공식 모듈과 커스텀 모듈 (v0.63.0 · 마스터 #3032)

> 마스터 #3032 — «이건 우리 시스템에만 있는 거기 때문에 공식 모듈이 아니라 커스텀 모듈로 분리하자. 즉, github에 올리되 bs 설치시에 보이지 않게 해달라는 거야.
> 아예 모듈에 탭을 분리해서 공식 모듈과 커스텀 모듈을 나누자. 커스텀 모듈은 사용자가 직접 만든 모듈이 들어가는 거고, 공개/비공개 여부에 따라 github에 올릴지 말지를 정하는 거지.»

| | 공식 | 커스텀 |
|---|---|---|
| 자리 | `src/modules/<id>/` · 등록은 `src/modules.ts` 의 `KNOWN_MODULES`·`REGISTRY` | `src/custom/<id>/` · **등록 없음 — 폴더 탐색**(`discoverCustom` · 서버가 뜰 때 `dist/src/custom/*/index.js`) |
| 매니페스트 | `kind` 생략(= `official`) | `kind: 'custom'` + `visibility: 'public' \| 'private'` (빠지면 시작을 멈춘다) · id = 폴더 이름 · 공식 이름과 겹치면 멈춘다 |
| 보이는가 | 늘 | **이 인스턴스가 env `BRAINSTORM_CUSTOM_MODULES`(쉼표)에 이름을 적었을 때만** — 없으면 `/api/modules`·관리 화면·`brainstorm-admin modules list` 에 안 나오고 install 은 404 `unknown_module`(CLI 는 «모르는 모듈»), 경로·`/modules/<id>/` 도 404. 모르는 이름은 시작을 멈춘다 |
| `BRAINSTORM_MODULES=all` | 들어간다 | **안 들어간다** — 이름을 적는다(`all,notice`). 적어도 허용 목록에 없으면 안 붙는다 |
| 켜는 길 | env · 관리 화면 · CLI | 허용 목록에 넣은 뒤 env 에 이름 · 관리 화면 «모듈 › 커스텀» [설치] · `brainstorm-admin modules install <id>` |
| 카드 글자 | core 사전 `mod.<id>.name`·`.desc` | **자기 사전** `ui/i18n/<언어>.json` 의 `mod.<id>.name`·`.desc` — 서버가 `/api/modules` 의 `labels:{언어:{name,description}}` 로 실어 보낸다(비공개 모듈 이름이 공개 core 사전에 안 새게) |
| 공개본(GitHub) | 들어간다 | `public` 은 다른 새 파일처럼 `git-lay share` 로 · **`private` 은 git-lay 가 매니페스트를 읽어 자동으로 뺀다**(미결정에도 안 뜨고, share 해 뒀거나 이미 공개였어도 다음 sync 에서 빠진다) |

- «GitHub 에 올리되 설치 시 안 보이게»: 공개본을 받아 새로 깐 bs 는 `BRAINSTORM_CUSTOM_MODULES` 가 비어 있다 → public 커스텀 코드가 들어 있어도 아무 데도 안 보인다.
- 공개본에는 private 폴더가 없다 — 그래서 등록부가 정적 import 가 아니라 폴더 탐색이다(없으면 건너뜀). `npm run build` 의 `copy-module-ui.mjs` 는 `src/custom/*/ui/` 도 복사하고, 소스에 없는 `dist/src/custom/<id>/` 는 지운다(옛 빌드가 남아 모듈로 잡히지 않게).
- **커스텀 모듈은 `modules.js` 를 값으로 import 하지 않는다**(`import type` 만) — 폴더 탐색이 `modules.ts` 의 최상위 await 라 값 import 는 순환 대기가 된다. `store.js` 등 core 는 그대로 import 한다.
- 커스텀 모듈이 자기 설정을 읽을 때는 `store.cfg.moduleEnv`(기본 `process.env` · 시험은 `setup({ moduleEnv })`) — core `Config` 에 칸을 늘리지 않는다.
- 이 저장소 안의 한 폴더만 탐색한다 — 바깥 코드 적재·외부 패키지·마켓은 여전히 없다(머리의 마스터 결정).
- 관리 화면 «모듈»: 탭 «공식»·«커스텀»(커스텀 수 배지) · 커스텀 카드에 «공개»/«비공개» 칩 · 허용된 커스텀이 없으면 «이 인스턴스에 허용된 커스텀 모듈 없음».
- 새 커스텀 모듈: `src/custom/<id>/index.ts`(6절 꼴 + `kind`·`visibility`) · 카드 글자는 `ui/i18n` 에 · 시험은 `setup({ customModules: ['<id>'], modules: ['<id>'] })` · 등록 줄 없음. 판 머리 `[mod:<id>]`.
- 시험: `test/custom-modules.test.ts`(탐색·허용 목록·`all`·API·CLI) · `test/git-lay.test.ts`(private 자동 제외).
