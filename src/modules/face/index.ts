// 대면 모듈 — 경로·붙이기. 일은 ./store.ts(FaceStore), 규칙 조각(순수 계산)은 ./rules.ts, 화면은 ./ui/(face.js·face.html·face.css·i18n) — v0.54.0 마스터 #2098
import { fileURLToPath } from 'node:url';
import type { BrainstormModule } from '../../modules.js';
import { FaceStore } from './store.js';

type P = { Params: { id: string } };

export const faceModule: BrainstormModule = {
  id: 'face',
  manifest: { version: '1.1.0', name: 'mod.face.name', description: 'mod.face.desc' },
  attach(store) {
    store.face = new FaceStore(store);
  },
  detach(store) {
    store.face = null;
  },
  routes(fastify, { store, auth }) {
    // 설치/제거가 Store 칸을 갈아 끼우므로 부를 때마다 읽는다(마스터 #2098) — 꺼져 있으면 켜짐 검사가 먼저 막는다
    const face = () => store.face!;
    // 대면 모드(마스터 #581): 켜고 끄기·결정·판정·멈추기·다시 돌리기는 마스터만 · 보기는 멤버
    fastify.post<P & { Body: { mode?: unknown } }>('/api/threads/:id/mode', { preHandler: auth }, async (req) =>
      face().setThreadMode(req.principal!, req.params.id, (req.body ?? {}).mode),
    );
    fastify.get<P & { Querystring: { round?: string } }>('/api/threads/:id/face', { preHandler: auth }, async (req) =>
      face().getFace(req.principal!, req.params.id, req.query.round || undefined),
    );
    fastify.post<{ Params: { id: string; iid: string } }>('/api/face/:id/issues/:iid/decide', { preHandler: auth }, async (req) =>
      face().decideIssue(req.principal!, req.params.id, req.params.iid, (req.body ?? {}) as any),
    );
    fastify.post<P>('/api/face/:id/verdict', { preHandler: auth }, async (req) => face().faceVerdict(req.principal!, req.params.id, (req.body ?? {}) as any));
    fastify.post<P>('/api/face/:id/stop', { preHandler: auth }, async (req) => face().faceStop(req.principal!, req.params.id));
    fastify.post<P>('/api/face/:id/retry', { preHandler: auth }, async (req) => face().faceRetry(req.principal!, req.params.id));
  },
  ui: { dir: fileURLToPath(new URL('./ui/', import.meta.url)), scripts: ['face.js'], styles: ['face.css'], html: 'face.html' },
};
