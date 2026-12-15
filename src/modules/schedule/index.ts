// 스케쥴 모듈(schedule · 공식 · 마스터 #3062~#3064·#3066) — 경로·붙이기. 일은 ./store.ts(ScheduleStore), 반복 계산은 ./rules.ts, 화면은 ./ui/.
// core 가 이 모듈을 부르는 자리는 없다 — Store 칸 대신 Store 마다 하나(WeakMap · notice 꼴). core 에 닿는 곳은 postMessage 의 안쪽 길 opts.selfWake 하나.
// 끄면(detach) 타이머가 멈추고 표는 남는다 — 다시 켜면 next_at 이 지난 일정은 마지막 회차 하나만 쏜다(rules.ts catchUp).
import { fileURLToPath } from 'node:url';
import type { BrainstormModule } from '../../modules.js';
import type { Store } from '../../store.js';
import { SCHEDULE_SQL, ScheduleStore } from './store.js';

const live = new WeakMap<Store, ScheduleStore>();
/** 시험·CLI 가 켜진 모듈의 일을 집는다(꺼져 있으면 undefined) */
export const scheduleOf = (store: Store): ScheduleStore | undefined => live.get(store);

type P = { Params: { id: string } };
type B = { Body: Record<string, unknown> | null };

export const scheduleModule: BrainstormModule = {
  id: 'schedule',
  manifest: { version: '1.0.0', name: 'mod.schedule.name', description: 'mod.schedule.desc' },
  migrations: [{ n: 1, sql: SCHEDULE_SQL }],
  attach(store) {
    live.get(store)?.stop();
    const ss = new ScheduleStore(store);
    live.set(store, ss);
    ss.start();
  },
  detach(store) {
    live.get(store)?.stop();
    live.delete(store);
  },
  routes(fastify, { store, auth }) {
    // 부를 때마다 읽는다 — 꺼져 있으면 켜짐 검사가 먼저 404 module_off
    const ss = () => live.get(store)!;
    fastify.get('/api/schedules', { preHandler: auth }, async (req) => ss().list(req.principal!));
    fastify.post<B>('/api/schedules', { preHandler: auth }, async (req, reply) => reply.code(201).send(ss().create(req.principal!, req.body ?? {})));
    fastify.patch<P & B>('/api/schedules/:id', { preHandler: auth }, async (req) => ss().update(req.principal!, req.params.id, req.body ?? {}));
    fastify.delete<P>('/api/schedules/:id', { preHandler: auth }, async (req) => ss().remove(req.principal!, req.params.id));
    fastify.post<P>('/api/schedules/:id/run', { preHandler: auth }, async (req, reply) => reply.code(201).send(ss().runNow(req.principal!, req.params.id)));
    fastify.get<P & { Querystring: { limit?: string } }>('/api/schedules/:id/runs', { preHandler: auth }, async (req) => ss().runs(req.principal!, req.params.id, req.query.limit));
  },
  ui: { dir: fileURLToPath(new URL('./ui/', import.meta.url)), scripts: ['schedule.js'], styles: ['schedule.css'], html: 'schedule.html' },
};
