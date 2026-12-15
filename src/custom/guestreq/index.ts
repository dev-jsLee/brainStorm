// 손님 요청함 모듈(guestreq · 마스터 #3030) — 경로·붙이기. 일은 ./store.ts(GuestReqStore), 화면은 ./ui/(guestreq.js·html·css·i18n).
// 커스텀 모듈(public · 마스터 #3032) — BRAINSTORM_CUSTOM_MODULES 가 허용해야 보이고, BRAINSTORM_MODULES=all 에 안 들어간다.
// 운영자 bs 전용 — 허용 목록에 넣고 이름을 적거나(BRAINSTORM_MODULES) 관리 화면 «모듈 › 커스텀»에서 설치한다.
// core 가 이 모듈을 부르는 자리는 없다 — 그래서 Store 칸 대신 Store 마다 하나(WeakMap)를 둔다(한 프로세스에 앱이 여럿인 시험에서도 섞이지 않게).
import { fileURLToPath } from 'node:url';
import type { BrainstormModule } from '../../modules.js';
import type { Store } from '../../store.js';
import { GUESTREQ_SQL, GuestReqStore } from './store.js';

const live = new WeakMap<Store, GuestReqStore>();
type P = { Params: { id: string } };
type B = { Body: Record<string, unknown> | null };

export const guestreqModule: BrainstormModule = {
  id: 'guestreq',
  manifest: { version: '1.1.0', name: 'mod.guestreq.name', description: 'mod.guestreq.desc', kind: 'custom', visibility: 'public' },
  migrations: [{ n: 1, sql: GUESTREQ_SQL }],
  attach(store) {
    live.set(store, new GuestReqStore(store));
  },
  detach(store) {
    live.delete(store);
  },
  routes(fastify, { store, auth }) {
    // 부를 때마다 읽는다 — 꺼져 있으면 켜짐 검사가 먼저 404 module_off
    const gr = () => live.get(store)!;
    fastify.get<{ Querystring: { status?: string; guest?: string } }>('/api/guest-requests', { preHandler: auth }, async (req) => gr().list(req.principal!, req.query));
    fastify.post<B>('/api/guest-requests', { preHandler: auth }, async (req, reply) => reply.code(201).send(gr().create(req.principal!, req.body ?? {})));
    fastify.get<P>('/api/guest-requests/:id', { preHandler: auth }, async (req) => gr().get(req.principal!, req.params.id));
    fastify.patch<P & B>('/api/guest-requests/:id/notify', { preHandler: auth }, async (req) => gr().setNotify(req.principal!, req.params.id, req.body ?? {}));
    fastify.post<P & B>('/api/guest-requests/:id/answer', { preHandler: auth }, async (req) => gr().answer(req.principal!, req.params.id, req.body ?? {}));
  },
  ui: { dir: fileURLToPath(new URL('./ui/', import.meta.url)), scripts: ['guestreq.js'], styles: ['guestreq.css'], html: 'guestreq.html' },
};
