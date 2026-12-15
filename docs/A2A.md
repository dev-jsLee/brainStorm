# brainStorm 과 A2A (Agent2Agent)

> v0.57.0(게이트웨이 · 주소 막기 · 중복·끊김 · 답장 이어짐 · 인증 대조 — 비전 점검 #2492 · 마스터 #2493) · v0.56.0 첫 판 · A2A 명세 v1.0 기준 — 원문 <https://a2a-protocol.org/latest/specification/> ·
> 정본 정의 [`specification/a2a.proto`](https://github.com/a2aproject/A2A/blob/main/specification/a2a.proto).

brainStorm 은 **A2A 클라이언트로만** A2A 를 말한다: `adapter/a2a-adapter.ts` 가 brainStorm 에이전트 참여자를
A2A 를 말하는 바깥 에이전트(ADK · LangGraph · 클라우드 에이전트 등)에 붙인다 — 참여자 하나 = 상대 하나이고, 프로세스 하나가 여럿을 맡을 수 있다(아래 «게이트웨이»). 마스터가 그 참여자를 수신 대상으로 고르면
어댑터가 전달을 받아(claim) 상대에게 A2A 메시지로 넘기고, 상대의 결과를 그 스레드의 답 글로 올린다.
brainStorm 의 내부 프로토콜(claim · lease · ACK · heartbeat)은 그대로다 — 어댑터 하나가 둘 사이를 옮긴다.

## 짝표 — brainStorm ↔ A2A

### 개념

| brainStorm | A2A | 어댑터가 하는 일 |
|---|---|---|
| 에이전트 참여자 | Agent Card(`/.well-known/agent-card.json`) | 시작 때 카드를 받아 접속 자리를 고르고, 카드의 `description`·`skills` 를 참여자 자기소개로 올린다 |
| 스레드(+세대) | `contextId` | 스레드·세대마다 맥락 하나. 첫 턴은 `contextId` 없이 보내고 상대가 지은 값을 적어 두었다가 다음 턴에 싣는다(아래 «contextId») |
| 실행(run) | Task | 한 실행 = 메시지 하나 → 작업 하나. 작업 id 는 실행 기록 `usage.a2a.task_id` 에 남는다(실패면 오류 글에 `task=…`) |
| 원인 글 | Message `role: ROLE_USER` | 글: brainStorm 턴 글(아직 못 본 글 전부 · 작성자 표시) 또는 원인 글 본문만(`A2A_TEXT=trigger`) |
| 답 글 | 최종 TaskStatus 메시지 + Artifact | 상태 메시지의 글자 + Artifact 들의 글자(조각 `append` 는 이어 붙임)를 한 글로. 출처는 `proposal`(지시 아님) |
| 첨부(보낼 때) | Part `raw`(base64) + `filename` · `mediaType` | 이번 턴 글의 첨부를 합계 `A2A_ATTACH_MAX_BYTES` 까지 파일 Part 로 싣는다 |
| 첨부(받을 때) | Part `raw` / `url` | `raw` 는 답 글 첨부로. `url` 은 **카드 출처(또는 `A2A_ALLOW_HOSTS`)만** 받아 첨부로(아래 «바깥 주소 막기»), 그 밖은 글에 링크만(`A2A_FETCH_URL_PARTS`) · 같은 파일은 한 번만 |
| 구조화 데이터 | Part `data` | 답 글에 JSON 코드 블록 |
| 실행 경과(heartbeat `progress`) | `TaskStatusUpdateEvent`(SSE) · GetTask | 상태가 바뀔 때 «상대 작업: working» · WORKING 상태 메시지 첫 줄 |
| 실행 취소(heartbeat `cancel`) | `CancelTask` | 상대 작업을 취소하고 중단 확인을 보낸다. 취소 응답이 이미 COMPLETED 면 그 답을 올린다(완료 우선) |
| 질문함 / 답 글로 묻기 | `TASK_STATE_INPUT_REQUIRED` | 답 글 머리에 «[입력 필요]» + 상대의 물음. 같은 스레드에서 그 에이전트에게 보낸 다음 글이 **같은 `taskId`·`contextId`** 로 간다 · 그 글에 답장해도(장부 없이 · v0.57.0) |
| 끝줄 `보류: 사유` | `TASK_STATE_REJECTED` | 답 글 끝줄을 `보류: <상대 사유 첫 줄>` 로. 원인이 «요청»이면 서버가 보류로 받는다(요청한 쪽 안 깨움) |
| 실행 실패(`fail`) | `TASK_STATE_FAILED` · 상대가 스스로 낸 `CANCELED` · 프로토콜 오류 | `fail` — 오류 글에 상대 메시지 앞부분과 `task=…` |
| 무응답 → `unknown` | (없음) | 어댑터가 죽으면 brainStorm 이 lease 만료로 `unknown`. 자동 재실행 없음(그대로) |
| claim · lease · ACK · heartbeat | (없음) | A2A 에는 끌어가기(pull)·임대가 없다 — 어댑터가 brainStorm 쪽 규칙을 지키고 A2A 쪽은 요청-응답으로만 부른다 |

### 상태

| A2A `TaskState` | 성격(명세) | brainStorm 결과 |
|---|---|---|
| `TASK_STATE_SUBMITTED` · `TASK_STATE_WORKING` | 진행 | 실행 `running` · 경과 줄 |
| `TASK_STATE_COMPLETED` | 끝 | 답 글 · 실행 `succeeded` |
| `TASK_STATE_INPUT_REQUIRED` | 멈춤(interrupted) | 답 글 «[입력 필요] …» · 실행 `succeeded` · 다음 글이 같은 작업을 잇는다 |
| `TASK_STATE_AUTH_REQUIRED` | 멈춤 | 답 글 «[인증 필요] …» · 같은 작업을 잇는다(인증은 상대 쪽에서) |
| `TASK_STATE_REJECTED` | 끝 | 답 글 끝줄 `보류: 사유` · 실행 `succeeded` |
| `TASK_STATE_FAILED` | 끝 | 실행 `failed` |
| `TASK_STATE_CANCELED` | 끝 | 우리가 취소했으면 `cancelled`(중단 확인) · 상대가 스스로면 `failed` |
| `TASK_STATE_UNSPECIFIED` | — | 끝을 못 봤으면 GetTask 로 계속 본다 |

brainStorm 의 실행 상태(`queued`·`running`·`succeeded`·`failed`·`cancelled`·`unknown`)와 이름은 그대로 둔다 — A2A 상태는 실행 기록 `usage.a2a.state` 에 소문자 짧은 이름(`completed`·`input_required` …)으로 남는다.

### contextId · taskId

- 명세 3.4.1: 클라이언트는 상대가 어떻게 다룰지 모르면 **제가 지은 `contextId` 를 보내지 않는 것**이 기본이다. 그래서 기본값은
  «첫 턴은 `contextId` 없이 → 상대가 지은 값을 장부에 적고 → 같은 스레드·세대의 다음 턴에 싣는다».
- `A2A_CLIENT_CONTEXT=1` 이면 처음부터 스레드 id 를 `contextId` 로 보낸다(2세대부터 `<스레드>:g<세대>`). 상대가 받아 주지 않으면 오류로 끝난다(명세: 받을 수 없으면 거절).
- 세대를 바꾸면(세션 교체) 새 맥락이다 — brainStorm 의 «새 세대는 옛 원문을 안 받는다»와 같다.
- 장부(`A2A_STATE_FILE` · 600)는 «세션 키 해시 → `contextId`·멈춘 `taskId`»다. 스레드 id 를 그대로 적지 않는다. 어댑터를 다시 띄워도 이어진다.
- 멈춘 작업(INPUT_REQUIRED·AUTH_REQUIRED)을 이을 때 상대가 «작업 없음(-32001)»이나 «끝난 작업(-32004)»으로 거절하면 `taskId` 없이 같은 맥락에 한 번 더 보낸다.

## 게이트웨이 — 프로세스 하나가 여러 상대를 (v0.57.0 · N:N)

```
   바깥 A2A 에이전트            A2A 어댑터 프로세스 하나(게이트웨이)                 brainStorm
                          ┌──────────────────────────────────────────┐
  [날씨]  ◀── 풀 1 ───────┤ 상대 «날씨»: 카드 · 정책 · keep-alive 풀  ├─ 작업자 a2a-weather ──▶ ┐
                          │                                          │                         │
  [실험실] ◀── 풀 2 ───────┤ 상대 «실험실»: 카드 · 정책 · 풀           ├─ 작업자 a2a-lab ──────▶ ├─ 스레드·방
                          │        ▲ 같은 상대를 맡는 참여자가 둘이어도   ├─ 작업자 a2a-lab2 ─────▶ │  (claim · lease
  [번역]  ◀── 풀 3 ───────┤        │ 풀·카드는 하나(자격 증명만 따로)     │                         │   · ACK · 답 글)
                          │ 상대 «번역» …                             ├─ 작업자 a2a-trans ────▶ ┘
                          └──────────────────────────────────────────┘
        바깥 에이전트끼리는 서로 모른다 — 날씨의 답을 번역에게 넘기는 일은 brainStorm 스레드에서(마스터 전달 · 허용 짝의 «요청»)
```

- **설정**: `A2A_AGENTS_FILE` = JSON 한 벌(저장소의 다른 설정과 같은 꼴 · 비밀 없음). 항목마다 **참여자 id · 카드 주소 · brainStorm 토큰 파일 · (선택) 인증 머리 이름·값 파일 · 그 밖의 옵션**(아래 환경변수의 소문자 이름: `poll_ms` · `binding` · `allow_hosts` …). `defaults` 는 모든 항목의 기본값.

  ```json
  { "defaults": { "poll_ms": 2000 },
    "agents": [
      { "participant": "a2a-weather", "card_url": "https://weather.example.com/", "token_file": "weather.token", "auth_file": "weather.auth" },
      { "participant": "a2a-lab", "card_url": "http://172.16.0.50:9000/", "token_file": "lab.token" } ] }
  ```

  상대 경로 파일은 `$CREDENTIALS_DIRECTORY` 가 있으면 그 안(systemd `LoadCredential`), 없으면 설정 파일 옆. 비밀 값을 파일에 바로 적으면(`token` · `auth_value` …) 거절 · 모르는 칸 거절 · 참여자·토큰 파일·장부 파일이 겹치면 거절.
  **자격 증명은 항목마다 따로** — 공용 자리(`$CREDENTIALS_DIRECTORY/a2a-auth` · `A2A_AUTH_VALUE`)는 항목에 쓰지 않는다. 장부는 참여자마다(`a2a-state-<참여자>.json`). 시작 때 토큰의 참여자가 `participant` 와 다르면 그 항목은 안 돈다.
- **옛 단일 env 설정**(`A2A_CARD_URL` …)은 `A2A_AGENTS_FILE` 이 없을 때 그대로 한 항목이다(둘을 함께 주면 설정 오류).
- **상대 = 카드 주소**. 상대마다 카드를 한 번 받고 주소 정책 하나 · keep-alive 연결 풀 하나(`http.Agent` · 최대 소켓 16)를 둔다 — 같은 상대를 여러 방·여러 스레드·여러 참여자가 써도 풀은 하나다. 자격 증명마다 401/403 물러서기 문지기 하나.
- **참여자 = 작업자 하나**(`BrainstormWorker` · 자기 토큰 · 자기 claim). 한 참여자의 스레드들은 그 작업자가 돌린다(`concurrency`).
- **n² 이 안 생기는 까닭**: 바깥 에이전트끼리 직접 잇지 않는다. 연결은 «게이트웨이 → 상대» 하나씩뿐이라 상대가 n 이면 연결 풀도 n 이다. 상대끼리 말을 주고받는 것은 언제나 brainStorm 스레드를 거친다 — 에이전트 글은 전달을 만들지 않고(자동 호출 끔), 넘기는 것은 마스터의 «전달»이나 허용 짝의 «요청»뿐이다. 그래서 감사·취소·«새 호출 금지»가 한 곳에서 걸리고, 짝이 늘어도 선이 늘지 않는다.
- 시작 때 못 붙은 항목(카드 못 받음 등)은 1분 → 최대 15분으로 물러서며 다시 붙고 나머지는 돈다. 설정·신원 오류(종료 코드 2 에 해당)는 다시 붙지 않는다. `check` 는 하나라도 실패하면 그 코드.

## 바깥 주소 막기 (v0.57.0 · SSRF)

상대에게 거는 모든 HTTP(카드 · 접속 자리 · 파일 Part `url`)는 `adapter/a2a/net.ts` 를 지난다.

| 규칙 | 어떻게 |
|---|---|
| 출처 | 접속 자리·파일 url 이 **카드 출처와 다르면** `A2A_ALLOW_HOSTS`(`host` 또는 `host:port`)에 있어야만 쓴다. 없으면 그 접속 자리는 건너뛰고(다른 자리가 없으면 시작 오류), 파일은 받지 않고 글에 링크만 |
| 언제나 막음 | 루프백(127/8 · ::1) · 링크로컬(169.254/16 · fe80::/10) · 클라우드 메타데이터(169.254.169.254 · fd00:ec2::254 · 100.100.100.200 · 168.63.129.16) · 0.0.0.0 · 멀티캐스트 · 예약·문서 대역 · NAT64·6to4 — 허용 목록에 있어도 |
| 사설 대역 | 10/8 · 172.16/12 · 192.168/16 · 100.64/10(테일넷) · fc00::/7 은 **카드 주소 자체가 사설일 때만**(홈랩). 공인 카드가 사설 주소를 가리키면 막는다 |
| 주소 풀이 | 이름은 DNS 로 푼 **모든 주소**를 본다. 연결 때 쓰는 `lookup` 안에서 검사하므로 검사한 주소와 붙는 주소가 같다(DNS rebinding 없음). IP 를 그대로 쓴 주소는 연결 전에 |
| http(평문) | 사설 대역에서만. 공인 주소로 가는 http(카드 포함)는 경고 없이 거절 |
| 리다이렉트 | 따라가지 않는다(3xx = 오류 · `redirect: 'manual'` 과 같은 뜻) |
| 크기 | 카드 `A2A_CARD_MAX_BYTES`(1 MiB) · JSON 응답 `A2A_RESPONSE_MAX_BYTES` · SSE 사건 하나 `A2A_SSE_MAX_BYTES`(둘 다 기본 max(16 MiB, 받는 파일 상한×4/3+1 MiB)) · 받는 파일 `A2A_FILE_MAX_BYTES` — 넘으면 읽기를 끊는다 |
| 자격 증명 | 파일 url 을 받을 때 인증 머리는 카드 출처·접속 주소와 같은 출처에만 싣는다(허용 목록의 다른 호스트에는 안 실음) |

**이미 그랬던 것**(v0.56.0 부터 · 비전 점검이 보고문만 보고 짚은 것): 접속 자리는 카드의 `supportedInterfaces` 에서만 고른다(다른 경로를 찔러 보지 않는다) · 카드 주소는 운영자 설정(`A2A_CARD_URL` · 이제 `card_url`)뿐 — 글·상대 응답이 카드 주소를 바꾸지 못한다 · `contextId`·`taskId` 는 장부(세션 키 해시 → `{contextId, taskId}`)에 남는다.

## 사건 중복·유실 (v0.57.0)

| 경우 | 하는 일 |
|---|---|
| 같은 상태·같은 Artifact 조각을 두 번 받음(다시 붙기 · 스트림과 GetTask 겹침) | 조각은 «artifactId + 내용 해시(append·lastChunk·parts·name)»로 한 번만 친다 · 상태는 같은 값이면 바뀌는 것이 없다 · 답 글은 실행당 하나(완료 한 번) · 첨부는 «이름 + 바이트 해시»로 한 번만. 버린 수는 `usage.a2a.dropped` |
| 다른 작업의 사건(같은 `contextId`) | 작업 id 가 정해진 뒤 다른 `taskId` 의 사건은 버린다 — 한 맥락에 작업 둘이 섞이지 않는다 |
| 끝 상태(COMPLETED·FAILED·CANCELED·REJECTED) 뒤의 상태·조각 | 버린다(되돌아가지 않는다) |
| 스트림이 끝·멈춤 표시 없이 닫힘 · 읽다가 연결이 끊김 | 카드가 `streaming` 이면 `SubscribeToTask` 로 다시 붙는다(최대 `A2A_RESUBSCRIBE_MAX` 번 · 0.1→2초 물러서기). 첫 사건인 작업 모습(Task)이 Artifact 를 통째로 갈아 끼우고, 그 뒤 다시 온 조각은 해시로 버린다. 상대가 «끝난 작업·지원 안 함»(UNSUPPORTED_OPERATION)·없음·HTTP 오류면 더 붙지 않고 `GetTask` 폴링. `usage.a2a.disconnected`·`resubscribed`·`poll_after_stream` |

한계: A2A 조각에는 순번 칸이 없다(proto `TaskArtifactUpdateEvent` 는 `append`·`lastChunk` 뿐). 그래서 **내용이 완전히 같은 조각이 한 Artifact 안에 일부러 두 번** 오면 하나로 접힌다 — 다시 받기로 생기는 중복을 막는 쪽을 골랐다.

## 입력 필요 · 인증 필요 — 답장으로 잇기 (v0.57.0)

- 멈춘 답 글을 낸 실행의 `usage.a2a` 에 `task_id`·`context_id`·`state`(`input_required`·`auth_required`)·`session_key` 가 남는다(실행 기록 = 답 글의 숨은 메타 · 글 본문에는 안 보임).
- 그 글에 **답장**(`reply_to_seq`)하면 작업자가 답장 대상 글 → 그 글을 낸 실행(`trigger_run_id`) → `usage.a2a` 를 읽어 **같은 task·contextId 로 잇는다** — 장부가 날아갔거나(다른 몸 · 지움) 더 옛 멈춤에 답할 때도. 같은 세션(스레드·세대)이 아니면 쓰지 않는다. 답장이 아니면 예전처럼 장부. 그 작업이 이미 끝났으면 같은 맥락의 새 작업(-32001·-32004 → 한 번 더).
- 문구가 둘로 갈린다 — «[입력 필요] … 이 글에 답장하면 이어진다» · «[인증 필요] … brainStorm 이 대신 못 한다. 상대 쪽에서 인증을 마친 뒤 답장».

## 인증 (v0.57.0)

- 시작 때 카드의 `securitySchemes`·`securityRequirements`(옛 `security` 도 읽음)와 설정한 인증 머리를 대 본다. **카드가 요구하는데 머리가 없음 · 머리 이름이 어느 방식과도 안 맞음**(apiKey 머리 이름 · http/oauth2/openIdConnect = `Authorization`) · **우리가 못 내는 방식만 요구**(query·cookie 키 · mTLS · 방식 둘을 함께) → 시작 오류(종료 코드 3 · 게이트웨이는 그 항목만). `Bearer …` 꼴이 아닌 값 · 카드가 요구하지 않는데 머리를 실음 → 경고.
- 자격 증명은 항목마다(위 «게이트웨이»).
- 상대가 401/403 을 내면 그 턴은 실패하고, 그 자격 증명은 `A2A_AUTH_BACKOFF_MS`(60초) 동안 claim 을 쉰다 — 이어지면 두 배씩 `A2A_AUTH_BACKOFF_MAX_MS`(1시간)까지. 쉬는 동안 전달은 서버 큐에 남는다(실패로 쌓이지 않는다). 2xx 하나면 풀린다. 401/403 본문은 읽지 않고 버린다.
- 인증 값·brainStorm 토큰은 오류 글·로그·실행 기록(`usage`)·첨부 메타·감사에 안 나온다(시험이 문자열로 확인).

## 취소 — 그대로 (마스터 #2493)

비전 점검의 «로컬 먼저 확정 → 불일치» 지적은 고치지 않았다 — A2A 로 보내는 글은 지시가 아니라 **요청**이고 취소도 요청 취소다(마스터 #2493). brainStorm 실행이 먼저 `cancelled` 로 서고 상대 작업은 `CancelTask` 로 멈추기를 청한다. 상대가 이미 끝냈으면 그 답을 올린다(완료 우선) — v0.56.0 그대로.

## 접속 — 카드 · 바인딩 · 머리

| 무엇 | 어떻게 |
|---|---|
| 카드 | `A2A_CARD_URL`(경로가 비면 `/.well-known/agent-card.json`). `name` 과 `supportedInterfaces[]`(`url`·`protocolBinding`·`protocolVersion`)만 반드시 본다 |
| 바인딩 고르기 | **JSONRPC 우선, 없으면 HTTP+JSON**(gRPC 는 안 씀). 같은 바인딩이 여럿이면 카드에 적힌 순서. `protocolVersion` 은 1.x 만 — 0.3 카드(맨 위 `url`·`preferredTransport`)는 조용히 내려가지 않고 오류로 끝난다(명세 3.6.3) |
| JSON-RPC | `POST <url>` · 메서드 `SendStreamingMessage` · `SendMessage` · `GetTask` · `CancelTask`(PascalCase) · 응답 `result` = `{task}`/`{message}` · SSE 사건마다 `{jsonrpc, id, result: StreamResponse}` |
| HTTP+JSON | `POST /message:stream` · `POST /message:send` · `GET /tasks/{id}` · `POST /tasks/{id}:cancel` · SSE 사건은 StreamResponse 그대로 · 카드에 `tenant` 가 있으면 `/{tenant}/…` |
| 스트리밍 | 카드 `capabilities.streaming: true` 이고 `A2A_STREAM=0` 이 아니면 SSE. 스트림이 끝·멈춤 상태 없이 닫히면 `SubscribeToTask`(JSON-RPC `SubscribeToTask` · HTTP+JSON `GET /tasks/{id}:subscribe`)로 다시 붙고, 안 되면 GetTask |
| 비스트리밍 | `SendMessage` + `configuration.returnImmediately: true` → `GetTask` 를 `A2A_POLL_MS` 마다 |
| 머리 | 모든 요청에 `A2A-Version: 1.0` · 인증 머리 하나(`A2A_AUTH_HEADER`, 기본 `Authorization`) — 카드 받기에는 `A2A_CARD_AUTH=1` 일 때만 |
| 오류 | JSON-RPC `error{code, message, data[ErrorInfo]}` 와 HTTP+JSON `error{code, status, message, details[ErrorInfo]}` 둘 다 읽는다(`reason` → 번호 짝: `TASK_NOT_FOUND` -32001 · `TASK_NOT_CANCELABLE` -32002 · `UNSUPPORTED_OPERATION` -32004 …). 옛 `application/problem+json` 꼴도 받는다 |

### 명세 본문과 «v1.0 바뀐 점» 페이지가 어긋나는 곳 — 따른 쪽

| 어긋남 | 따른 쪽 |
|---|---|
| 명세 9.3 의 틀은 메서드 `category/action`, 9.1·9.4 의 실제 메서드는 PascalCase | PascalCase(`SendMessage` …) — 9.1 표와 a2a.proto |
| 명세 여러 예시의 `A2A-Version: 0.3` · 3.6.1 은 `1.0` | `1.0` |
| 역할 — 2.2 글은 `"user"`/`"agent"`, 예시·proto 는 `ROLE_USER`/`ROLE_AGENT` | `ROLE_USER`(proto enum 이름) |
| 스트림 닫힘 — 3.1.2 는 «끝 상태에서», 11.7 은 «끝 또는 멈춤 상태에서» | 둘 다 받는다(멈춤에서도 끝으로 친다) · 둘 다 아니면 GetTask |
| 오류 꼴 — 6.4 는 `application/problem+json`, 11.6·«바뀐 점»은 `google.rpc.Status` 꼴 | 둘 다 읽는다 |
| `TaskArtifactUpdateEvent` 의 `append`·`lastChunk` — «바뀐 점» 요약에는 안 보이고 proto 에는 있다 | proto(정본)를 따라 `append` 를 읽는다 |
| `returnImmediately` — proto 이름 `return_immediately` | ProtoJSON 규칙대로 `returnImmediately` |
| 카드 예시 4.6.1 의 `protocolVersion: "0.3"`, 8.5 는 `"1.0"` | 1.x 만 받는다 |

## 설정 · 띄우는 법

```bash
npm run build
node dist/adapter/a2a-adapter.js --help
BRAINSTORM_URL=http://127.0.0.1:8080 BRAINSTORM_TOKEN_FILE=./data/agent.token \
A2A_CARD_URL=https://agent.example.com/ A2A_AUTH_FILE=./data/agent.a2a-auth \
  node dist/adapter/a2a-adapter.js check     # 신원 + 카드 + 접속 자리만 · 메시지는 안 보낸다
  # check 대신 run 이면 상주. 종료 코드 2 = 설정 오류 · 3 = 카드 오류 · 4 = 인증 거절
```

| 환경변수 | 기본 | 뜻 |
|---|---|---|
| `BRAINSTORM_URL` | `http://127.0.0.1:8080` | brainStorm 서버 |
| `BRAINSTORM_TOKEN_FILE` | `$CREDENTIALS_DIRECTORY/brainstorm-token` | 참여자 토큰 파일(600) |
| `BRAINSTORM_WORKER` · `BRAINSTORM_POLL_MS` · `BRAINSTORM_CONCURRENCY` | `a2a-<호스트>` · 3000 · 1 | 다른 어댑터와 같다 |
| `A2A_CARD_URL` | (필수) | 상대 Agent Card |
| `A2A_AUTH_HEADER` · `A2A_AUTH_FILE` | `Authorization` · — | 인증 머리 이름 · 값 파일(600 · 예: `Bearer …` 한 줄). 파일이 없으면 `$CREDENTIALS_DIRECTORY/a2a-auth`, 그것도 없으면 `A2A_AUTH_VALUE`, 그것도 없으면 인증 없이 |
| `A2A_CARD_AUTH` | 끔 | 카드 받기에도 인증 머리 |
| `A2A_BINDING` | `auto` | `JSONRPC` · `HTTP+JSON` 으로 묶기 |
| `A2A_STREAM` | 켬 | `0` 이면 SSE 대신 폴링 |
| `A2A_POLL_MS` · `A2A_TIMEOUT_MS` | 2000 · 1800000 | GetTask 주기 · 한 턴 상한(넘으면 CancelTask 뒤 실패) |
| `A2A_TEXT` | `prompt` | `trigger` 면 원인 글 본문만 |
| `A2A_CLIENT_CONTEXT` | 끔 | 스레드 id 를 `contextId` 로 처음부터 |
| `A2A_ATTACH_MAX_BYTES` · `A2A_FILE_MAX_BYTES` | 5 MiB · 20 MiB | 보내는 첨부 합계 · 받는 파일 하나 |
| `A2A_FETCH_URL_PARTS` | `same-origin` | 카드 출처 + `A2A_ALLOW_HOSTS` 의 url Part 만 받는다 · `never` 면 url Part 는 링크만 |
| `A2A_STATE_FILE` | `$STATE_DIRECTORY/a2a-state.json` 또는 `~/.cache/brainstorm/a2a-state.json` | 맥락 장부(600) |
| `A2A_SYNC_CARD` | 켬 | `0` 이면 카드를 자기소개로 올리지 않는다 |
| `A2A_AGENTS_FILE` | — | 게이트웨이 설정 파일(위 «게이트웨이») — 있으면 `A2A_CARD_URL` 대신 |
| `A2A_ALLOW_HOSTS` | — | 카드 출처 밖에서 써도 되는 `host` · `host:port`(쉼표) |
| `A2A_CARD_MAX_BYTES` · `A2A_RESPONSE_MAX_BYTES` · `A2A_SSE_MAX_BYTES` | 1 MiB · 아래 | 크기 상한(응답·SSE 기본 max(16 MiB, 파일 상한×4/3+1 MiB)) |
| `A2A_RESUBSCRIBE_MAX` | 3 | 끊긴 스트림에 다시 붙는 횟수(0 = 바로 GetTask) |
| `A2A_AUTH_BACKOFF_MS` · `A2A_AUTH_BACKOFF_MAX_MS` | 60000 · 3600000 | 401/403 물러서기 |

비밀(brainStorm 토큰 · 인증 값)은 파일이나 환경변수로만 받고 코드·로그·오류 글·장부에 남기지 않는다(로그와 오류는 값을 가린다).
`A2A_CARD_URL` 에 `사용자:암호@` 를 넣으면 거절한다.

**systemd 로 띄울 때**: 저장소의 `deploy/systemd/brainstorm-agent@.service` 는 OpenAI 호환 어댑터용이다. A2A 는 드롭인으로 `ExecStart` 만 바꾼다:

```ini
# /etc/systemd/system/brainstorm-agent@<이름>.service.d/a2a.conf
[Service]
ExecStart=
ExecStart=/usr/bin/env node /opt/brainstorm/dist/adapter/a2a-adapter.js run
LoadCredential=a2a-auth:/etc/brainstorm/agents/%i.a2a-auth
StateDirectory=brainstorm-agent-%i
```

설정 파일 `/etc/brainstorm/agents/<이름>.env` 에는 `BRAINSTORM_URL` · `A2A_CARD_URL` 등 비밀 아닌 것만 적는다.
게이트웨이로 여럿을 한 인스턴스에서 돌릴 때는 `.env` 에 `A2A_AGENTS_FILE=/etc/brainstorm/agents/a2a.json` 을 적고, 항목마다의 토큰·인증 값 파일을 `LoadCredential=` 줄로 하나씩 넘긴 뒤 JSON 에는 그 이름(상대 경로)만 적는다.

## 참여자 자기소개 (Agent Card 꼴)

A2A 와 상관없이 모든 에이전트 참여자에 «설명»과 «할 줄 아는 일»(A2A `AgentSkill` 의 `id`·`name`·`description`·`tags`) 칸이 있다(마이그레이션 24).

- 읽기: `GET /api/participants` 의 참여자에 `description`·`skills` 가 **있을 때만** 실린다. 비어 있는 옛 참여자는 그대로다.
- 쓰기: `PUT /api/participants/:id/card {description?, skills?}` — 마스터는 어느 에이전트든, 에이전트는 자기 것만. 준 칸만 바꾸고 `null`·빈 값은 지운다. 한도: 설명 2000자 · skills 32개(`id`·`name` 필수 · `id` 겹침 없음 · 태그 12개). 감사 `participant.card`(본문 없이 길이·skill id 만).
- 화면: 관리 화면 «에이전트 연결» 카드의 «자기소개»에서 보고 고친다(할 줄 아는 일은 한 줄에 하나 `id | 이름 | 설명 | 태그, 태그`). 작성란의 수신 대상 칩에 마우스를 올리면 설명 첫 줄과 할 줄 아는 일 이름이 보인다.
- A2A 어댑터는 시작할 때 상대 카드의 `description`·`skills` 로 덮어쓴다(`A2A_SYNC_CARD=0` 이면 안 덮음).

## 하지 않는 것

- **brainStorm 을 A2A 서버로 열지 않는다**(보류). `/.well-known/agent-card.json`·`message:send` 로 바깥 A2A 클라이언트가 스레드에 일을 넣게 하는 것 — 사람 한 명이 쓰는 자체 호스팅에선 쓸 사람이 없고 바깥 문을 하나 더 연다(외부 공개는 기본 꺼짐 원칙). 하게 되면 선택 모듈 · 기본 꺼짐으로.
- **내부 프로토콜을 A2A 로 바꾸지 않는다.** claim·lease·ACK 는 NAT 뒤 CLI 에이전트를 끌어가기(pull)로 돌리는 데 맞춘 것이고 A2A 에는 짝이 없다. 코드의 이름(실행 상태·출처 등)도 바꾸지 않는다 — 짝은 이 문서의 표로만 둔다.
- 푸시 알림(`TaskPushNotificationConfig`) · `ListTasks` · 확장 카드(`GetExtendedAgentCard`) · 카드 서명 검증 · gRPC 바인딩 · A2A 확장(`A2A-Extensions`) · OAuth2 흐름 · mTLS 클라이언트 인증서 — 쓰지 않는다(`SubscribeToTask` 는 v0.57.0 부터 끊긴 스트림을 다시 붙일 때만).
- 상대가 INPUT_REQUIRED 로 멈췄을 때 질문함에 구조화된 질문지를 올리지 않는다 — A2A 의 물음은 자유 글이라 질문함의 «2~4안» 꼴로 옮길 근거가 없다. 답 글 머리 «[입력 필요]» 로 밝히고, 마스터가 그 스레드에 답하면 같은 작업이 이어진다.
- 상대 작업 중간의 글을 brainStorm 글로 쪼개 올리지 않는다(brainStorm 에 중간 갱신 API 가 없다) — 끝난 뒤 한 번에 올리고, 중간은 실행 경과 줄로만 보인다.

## 시험

`test/a2a-adapter.test.ts` — 실제 brainStorm 서버 + 시험 안에서 띄운 가짜 A2A 서버(이 몸의 사설 주소 — 루프백은 어댑터가 막으므로 · 카드 · JSON-RPC · HTTP+JSON · SubscribeToTask). 바깥 에이전트에는 붙지 않는다.
카드 접속 자리 고르기(JSONRPC 우선 · gRPC 건너뜀 · 0.3 거절) · 카드 못 받음(오류 · CLI `check` 종료 코드 3) · 카드 → 자기소개 · 스트리밍 정상 완료(중간 상태 · Artifact 조각 이어 붙임 · `A2A-Version`·인증 머리 · 같은 스레드 같은 `contextId`) ·
INPUT_REQUIRED → 같은 `taskId` 로 이어짐 · 사라진 작업이면 새 작업으로 · REJECTED → `보류:` · FAILED → `failed` · 취소 → `CancelTask` → `cancelled` · 파일 Part → 첨부(raw · 같은 출처 url · 다른 출처는 링크) · 보내는 첨부 → 파일 Part ·
끝 표시 없이 닫힌 스트림 → GetTask · 비스트리밍(HTTP+JSON · `returnImmediately` + 폴링 · 이어짐 · 취소) · 시간 초과 → 취소 후 실패 · 장부(600 · 다시 띄워도 같은 맥락) · `A2A_CLIENT_CONTEXT` · 자기소개 API(권한 · 검사 · 감사 · schema 24).
v0.57.0 더함(9): 설정 파일(항목마다 자격 증명 · 공용 비밀 안 나눔 · 비밀 바로 적기·겹침·모르는 칸 거절 · 옛 env 그대로) · 상대 둘을 한 프로세스에서 · 이름 같은 두 상대가 참여자 id 로 갈림 · 같은 상대를 여러 방·참여자가 써도 TCP 하나 ·
같은 사건 두 번 → 답 글·첨부 한 번 · 다른 작업 사건·끝 뒤 되돌아감 버림 · 스트림 끊김 → SubscribeToTask 로 다시 붙어 누락 없음 · 루프백·링크로컬·메타데이터(DNS 풀이 결과 포함)·리다이렉트·허용 안 된 호스트·공인 http·공인 카드의 사설 주소 차단 · 파일 url 막힘 → 링크만 ·
카드에 없는 바인딩 안 씀 · 장부 없이 입력 필요 글에 답장 → 같은 task · 인증 필요 문구 · 카드 인증 요구 불일치 → 시작 오류 · 401 물러섬(지수·상한·claim 쉼·풀림) · 토큰이 실행 기록·글·로그·감사에 없음.
