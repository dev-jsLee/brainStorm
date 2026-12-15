// A2A v1.0 선(wire) 꼴 — 이 어댑터가 읽고 쓰는 만큼만. 정본은 명세의 a2a.proto(ProtoJSON: 칸 이름 camelCase · enum 은 이름 문자열).
// https://a2a-protocol.org/latest/specification/ · https://github.com/a2aproject/A2A/blob/main/specification/a2a.proto
// 짝표(brainStorm ↔ A2A)는 docs/A2A.md.

export const A2A_VERSION = '1.0';

export type TaskState =
  | 'TASK_STATE_UNSPECIFIED'
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_REJECTED'
  | 'TASK_STATE_AUTH_REQUIRED';

/** 끝난 상태(명세 3.1.2) — 더 이어 보낼 수 없다 */
export const TERMINAL: ReadonlySet<string> = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
/** 멈춰 기다리는 상태(명세 3.2.2) — 같은 taskId 로 이어 보낸다 */
export const INTERRUPTED: ReadonlySet<string> = new Set(['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']);

export interface Part {
  text?: string;
  /** 바이트 — JSON 에서는 base64 */
  raw?: string;
  url?: string;
  data?: unknown;
  metadata?: Record<string, unknown>;
  filename?: string;
  mediaType?: string;
}

export interface A2AMessage {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: 'ROLE_USER' | 'ROLE_AGENT' | 'ROLE_UNSPECIFIED' | string;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

export interface TaskStatus {
  state: TaskState | string;
  message?: A2AMessage;
  timestamp?: string;
}

export interface Artifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
}

export interface Task {
  id: string;
  contextId?: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

export interface TaskStatusUpdateEvent {
  taskId: string;
  contextId: string;
  status: TaskStatus;
  metadata?: Record<string, unknown>;
}

export interface TaskArtifactUpdateEvent {
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
}

/** SendMessage 응답(oneof) · 스트림 사건(StreamResponse oneof) — 열쇠 하나만 있다 */
export interface StreamResponse {
  task?: Task;
  message?: A2AMessage;
  statusUpdate?: TaskStatusUpdateEvent;
  artifactUpdate?: TaskArtifactUpdateEvent;
}

export interface AgentInterface {
  url: string;
  protocolBinding: string;
  protocolVersion?: string;
  tenant?: string;
}

export interface AgentSkill {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface AgentCard {
  name: string;
  description?: string;
  version?: string;
  supportedInterfaces?: AgentInterface[];
  capabilities?: { streaming?: boolean; pushNotifications?: boolean; extendedAgentCard?: boolean };
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  skills?: AgentSkill[];
  /** 인증 방식 이름 → 방식(명세 a2a.proto AgentCard.security_schemes) */
  securitySchemes?: Record<string, SecurityScheme>;
  /** 요구(OR 목록 · 항목 안은 AND): [{schemes: {이름: {list: [scope]}}}] (a2a.proto security_requirements) */
  securityRequirements?: { schemes?: Record<string, { list?: string[] }> }[];
}

export interface SecurityScheme {
  apiKeySecurityScheme?: { location?: string; name?: string; description?: string };
  httpAuthSecurityScheme?: { scheme?: string; bearerFormat?: string; description?: string };
  oauth2SecurityScheme?: { flows?: unknown; oauth2MetadataUrl?: string; description?: string };
  openIdConnectSecurityScheme?: { openIdConnectUrl?: string; description?: string };
  mtlsSecurityScheme?: { description?: string };
}

/** A2A 오류(JSON-RPC error 또는 HTTP+JSON error) — code 는 JSON-RPC 번호(-32001 등), HTTP 꼴이면 reason 으로 번호를 맞춘다 */
export class A2AError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly reason: string | null = null,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
  }
}

export const ERR = {
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  VERSION_NOT_SUPPORTED: -32009,
} as const;

/** HTTP+JSON 오류의 ErrorInfo.reason → JSON-RPC 번호(명세 5.4 표) */
export const REASON_CODE: Record<string, number> = {
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
  EXTENDED_AGENT_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008,
  VERSION_NOT_SUPPORTED: -32009,
};

export type Binding = 'JSONRPC' | 'HTTP+JSON';

/**
 * 카드에서 접속 자리를 고른다 — JSONRPC 우선, 없으면 HTTP+JSON(gRPC 는 안 씀).
 * 같은 바인딩이 여럿이면 카드에 적힌 순서(명세: 앞이 선호)를 따른다. 판은 1.x 만(0.3 카드는 거절 — 명세 3.6.3 «조용히 옛 판으로 내려가지 말 것»).
 */
export function pickInterface(
  card: AgentCard,
  /** 주소 검사(v0.57.0) — 막으면 사유 문자열. 막힌 자리는 건너뛰고 다음 자리를 본다 */
  vet?: (url: string) => string | null,
): { binding: Binding; url: string; tenant?: string; protocolVersion: string } {
  const list = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
  const skipped: string[] = [];
  const ok = (i: AgentInterface) => {
    const v = String(i.protocolVersion ?? '');
    if (!(typeof i.url === 'string' && /^https?:\/\//.test(i.url) && (v === '' || /^1(\.|$)/.test(v)))) return false;
    const why = vet?.(i.url) ?? null;
    if (why) skipped.push(`${i.protocolBinding} ${why}`);
    return !why;
  };
  for (const b of ['JSONRPC', 'HTTP+JSON'] as Binding[]) {
    const hit = list.find((i) => String(i.protocolBinding).toUpperCase() === b && ok(i));
    if (hit) return { binding: b, url: hit.url.replace(/\/+$/, ''), tenant: hit.tenant || undefined, protocolVersion: hit.protocolVersion || A2A_VERSION };
  }
  if (!list.length && (card as any).url) throw new A2AError('카드에 supportedInterfaces 가 없다 — A2A 0.3 카드로 보인다(1.0 만 받는다)', null);
  throw new A2AError(
    `쓸 수 있는 접속 자리가 없다(JSONRPC·HTTP+JSON · protocolVersion 1.x${vet ? ' · 허용된 주소' : ''}) — 카드: ${list.map((i) => `${i.protocolBinding}@${i.protocolVersion ?? '?'}`).join(', ') || '없음'}${skipped.length ? ` · 막음: ${skipped.join(' · ')}` : ''}`,
    null,
  );
}

/** 카드 겉모양 검사 — name 과 접속 자리 */
export function checkCard(j: unknown): AgentCard {
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new A2AError('Agent Card 가 JSON 객체가 아니다', null);
  const c = j as AgentCard;
  if (typeof c.name !== 'string' || !c.name.trim()) throw new A2AError('Agent Card 에 name 이 없다', null);
  return c;
}

/** 상태 → brainStorm 화면 경과 한 줄(언어 무관 짧은 이름) */
export function shortState(s: string | undefined): string {
  return String(s ?? '').replace(/^TASK_STATE_/, '').toLowerCase() || 'unspecified';
}
