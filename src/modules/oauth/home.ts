// 모듈 `oauth` — Duet 기본 방(v0.72.0 · 마스터 #3203 «duet 기본 스레드 묶기» · v0.72.1 에 core Store 에서 이 모듈로 옮김 · 마스터 #3206).
// meta 'mcp_home:<id>' 한 줄. MCP 도구가 thread_id 없이 불리고 도는 실행도 없을 때 이 방으로 간다(src/mcp.ts threadFor · read_thread).
// 표를 따로 두지 않는다 — 모듈을 꺼도 그 줄은 남고, 꺼진 동안은 범위 mcp 토큰이 /mcp 에서 거절되니 쓰일 일이 없다.
import { ApiError, type Principal, type Row, type Store } from '../../store.js';

const key = (agentId: string) => `mcp_home:${agentId}`;

/** 그 에이전트의 MCP 기본 방 · 없으면 null */
export function mcpHome(s: Store, agentId: string): string | null {
  const r = s.db.prepare('SELECT value FROM meta WHERE key = ?').get(key(agentId)) as Row | undefined;
  return (r?.value as string) ?? null;
}

/** MCP 기본 방 정하기(마스터만 · CLI `participant mcp-home`) — null 은 지움. 그 방에 그 에이전트가 읽기 멤버여야 한다(권한은 도구가 부를 때 다시 본다) */
export function setMcpHome(s: Store, pr: Principal, agentId: string, threadId: string | null): { agent_id: string; thread_id: string | null } {
  s.requireMaster(pr, 'agents.mcp_home');
  const p = s.getParticipant(agentId);
  if (!p || p.kind !== 'agent') throw new ApiError(404, 'not_found', 'agent not found');
  if (threadId !== null) {
    const t = s.db.prepare('SELECT id FROM threads WHERE id = ? AND deleted_at IS NULL').get(threadId) as Row | undefined;
    if (!t) throw new ApiError(404, 'not_found', 'thread not found');
    const m = s.db.prepare('SELECT can_read FROM thread_members WHERE thread_id = ? AND participant_id = ?').get(threadId, p.id) as Row | undefined;
    if (!m || !m.can_read) throw new ApiError(400, 'not_member', `${p.id} 은 이 방의 멤버가 아니다 — 먼저 멤버 권한을 준다`);
  }
  const before = mcpHome(s, p.id);
  if (threadId) s.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key(p.id), threadId);
  else s.db.prepare('DELETE FROM meta WHERE key = ?').run(key(p.id));
  if (before !== threadId)
    s.audit({ actor: s.actorOf(pr), action: 'agents.mcp_home', result: 'ok', target_type: 'participant', target_id: p.id, before: { thread_id: before }, after: { thread_id: threadId } });
  return { agent_id: p.id, thread_id: threadId };
}
