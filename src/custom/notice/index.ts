// 공지 모듈(notice · 커스텀 public · 마스터 #3032) — 경로·붙이기. 일은 ./store.ts(NoticeStore), 화면은 ./ui/(notice.js·html·css·i18n).
// 운영자 bs(BRAINSTORM_NOTICE_ROLE=publish · 기본)에서 쓴 공지를 손님 bs(subscribe)가 피드로 끌어와 띄운다 — docs/internal/README.md «공지 모듈».
// core 가 이 모듈을 부르는 자리는 없다 — Store 칸 대신 Store 마다 하나(WeakMap). modules.js 는 type 으로만 import 한다(docs/MODULES.md 8절).
import { fileURLToPath } from 'node:url';
import type { BrainstormModule } from '../../modules.js';
import type { Store } from '../../store.js';
import { NOTICE_SQL, NoticeStore } from './store.js';

const live = new WeakMap<Store, NoticeStore>();
type P = { Params: { id: string } };
type B = { Body: Record<string, unknown> | null };

export const noticeModule: BrainstormModule = {
  id: 'notice',
  manifest: { version: '1.0.0', name: 'mod.notice.name', description: 'mod.notice.desc', kind: 'custom', visibility: 'public' },
  migrations: [{ n: 1, sql: NOTICE_SQL }],
  attach(store) {
    live.get(store)?.stop();
    const ns = new NoticeStore(store);
    live.set(store, ns);
    ns.start();
  },
  detach(store) {
    live.get(store)?.stop();
    live.delete(store);
  },
  routes(fastify, { store, auth }) {
    // 부를 때마다 읽는다 — 꺼져 있으면 켜짐 검사가 먼저 404 module_off
    const ns = () => live.get(store)!;
    fastify.get('/api/notices', { preHandler: auth }, async (req) => ns().list(req.principal!));
    fastify.post<B>('/api/notices', { preHandler: auth }, async (req, reply) => reply.code(201).send(ns().create(req.principal!, req.body ?? {})));
    fastify.post('/api/notices/read-all', { preHandler: auth }, async (req) => ns().readAll(req.principal!));
    // 피드 — 로그인 없이 키 머리로만(손님 bs 가 127.0.0.1 로 끌어간다)
    fastify.get<{ Querystring: { since?: string } }>('/api/notices/feed', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const k = req.headers['x-notice-key'];
      return ns().feed(Array.isArray(k) ? k[0] : k, req.query.since);
    });
    fastify.patch<P & B>('/api/notices/:id', { preHandler: auth }, async (req) => ns().update(req.principal!, req.params.id, req.body ?? {}));
    fastify.delete<P>('/api/notices/:id', { preHandler: auth }, async (req) => ns().remove(req.principal!, req.params.id));
    fastify.post<P>('/api/notices/:id/read', { preHandler: auth }, async (req) => ns().read(req.principal!, req.params.id));
  },
  ui: { dir: fileURLToPath(new URL('./ui/', import.meta.url)), scripts: ['notice.js'], styles: ['notice.css'], html: 'notice.html' },
};
