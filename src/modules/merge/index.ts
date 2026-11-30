// 합치기 모듈 — 경로·붙이기. 일은 ./store.ts(MergeStore). 화면은 public/app.js(머리 «상위로 합치기»)
import type { BrainstormModule } from '../../modules.js';
import { MergeStore } from './store.js';

export const mergeModule: BrainstormModule = {
  id: 'merge',
  manifest: { version: '1.0.0', name: 'mod.merge.name', description: 'mod.merge.desc' },
  attach(store) {
    store.merge = new MergeStore(store);
  },
  detach(store) {
    store.merge = null;
  },
  routes(fastify, { store, auth }) {
    // 설치/제거가 Store 칸을 갈아 끼우므로 부를 때마다 읽는다(마스터 #2098) — 꺼져 있으면 켜짐 검사가 먼저 막는다
    const mg = () => store.merge!;
    fastify.post<{ Params: { id: string } }>('/api/threads/:id/merge', { preHandler: auth }, async (req, reply) => reply.code(201).send(mg().mergeThread(req.principal!, req.params.id)));
  },
};
