// OAuth 모듈(oauth · 공식 · v0.68.0 · 마스터 #3123·#3125 · docs/OAUTH.md) — claude.ai 맞춤 커넥터(Claude Duet)가 /mcp 에 붙는 길.
// 경로(/.well-known/oauth-* · /oauth/*)는 ./routes.ts, 표 읽기·쓰기는 ./store.ts. 표는 core 마이그레이션 25(이미 깔린 DB 의 번호 — 옛 12·14·16·17 과 같게 core 에 둔다).
// core 에 남긴 것: 패스프레이즈 실패 계수기(ModuleCtx.passLimit) · «범위 mcp 토큰은 /mcp 만»(src/mcp.ts mcpOnly) · duet 메인 채팅방 자동 가입 막기(createParticipant joinRoom:false).
// core 가 이 모듈을 보는 자리: /mcp(src/mcp.ts) — 도구 넷의 module:'oauth' · 401 안내 머리 · 꺼졌을 때 범위 mcp 토큰 거절. Store 칸은 없다.
// 끄면: 경로 404 module_off · 도구 넷 안 보임 · /mcp 401 에 WWW-Authenticate 없음 · 낸 토큰은 /mcp 에서도 거절. 표와 행은 남는다 — 다시 켜면 그대로.
// 새 설치의 기본은 꺼짐(인터넷에 OAuth 를 여는 일이라 운영자가 켠다) · BRAINSTORM_MODULES=all 에는 들어간다(공식 모듈이라 — docs/MODULES.md).
import type { BrainstormModule } from '../../modules.js';
import { oauthRoutes } from './routes.js';

export { resourceMetadataUrl } from './routes.js';

export const oauthModule: BrainstormModule = {
  id: 'oauth',
  manifest: { version: '1.0.0', name: 'mod.oauth.name', description: 'mod.oauth.desc' },
  routes: oauthRoutes,
};
