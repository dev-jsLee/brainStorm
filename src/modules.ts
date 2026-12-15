// 선택 모듈의 틀(마스터 #1193 · docs/MODULES.md). core 는 이 꼴만 알고, 모듈은 src/modules/<id>/ 에서 자기 일을 한다.
// 옮긴 모듈은 REGISTRY 에 있다. 전달(forward)은 «→ 이름» 버튼의 서버 쪽이라 core 에 남겼다(docs/MODULES.md).
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { Config } from './config.js';
import type { PassLimiter } from './passlimit.js';
import type { DB } from './db.js';
import type { Store } from './store.js';
import { faceModule } from './modules/face/index.js';
import { delegationsModule } from './modules/delegations/index.js';
import { requestsModule } from './modules/requests/index.js';
import { mergeModule } from './modules/merge/index.js';
import { scheduleModule } from './modules/schedule/index.js';
import { oauthModule } from './modules/oauth/index.js';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 공식 모듈 이름(src/modules/<id>/). docs/MODULES.md */
export const KNOWN_MODULES = ['face', 'delegations', 'requests', 'merge', 'schedule', 'oauth'] as const;
/** core 로 편입된 옛 모듈 이름 — 설정에 남아 있어도 받아 주고 무시한다(questions: v0.44.0 · 마스터 #1873) */
export const FOLDED_INTO_CORE = ['questions'] as const;
/** 모듈 id — 공식(KNOWN_MODULES) 또는 커스텀(src/custom/<id>/ 폴더 이름) */
export type ModuleId = string;

/** 모듈이 받는 손잡이. Store 안쪽 중 모듈이 부르는 것은 @internal 로 표시돼 있다 */
export interface ModuleCtx {
  db: DB;
  cfg: Config;
  store: Store;
  /** 로그인 확인 preHandler — 모듈 경로도 core 와 같은 문을 지난다 */
  auth: preHandlerHookHandler;
  /** 패스프레이즈 실패 잠금 — 웹 로그인과 한 계수기(src/passlimit.ts · 마스터 #3111). oauth 동의 화면이 같은 것을 쓴다 */
  passLimit: PassLimiter;
}

export interface ModuleMigration {
  /** 모듈 안의 번호(1부터) — module_migrations(module, n) 에 적는다. core 의 user_version 과 따로 센다 */
  n: number;
  sql: string;
}

/** 모듈 매니페스트(v0.53.0 · 마스터 #2098) — 관리 화면 «모듈» 카드와 GET /api/modules 가 그린다 */
export interface ModuleManifest {
  /** 모듈의 판 — 모듈 폴더를 고칠 때 올린다(서버 판과 따로) */
  version: string;
  /** 이름·설명의 i18n 키 — 공식은 core 사전(i18n/ko.json · en.json) · 커스텀은 자기 ui/i18n/<언어>.json(카드 글자로 서버가 실어 보냄) */
  name: string;
  description: string;
  /**
   * 공식/커스텀(마스터 #3032) — 생략하면 official. 커스텀은 src/custom/<id>/ 에 살고,
   * 인스턴스가 BRAINSTORM_CUSTOM_MODULES 로 이름을 허용했을 때만 존재가 보이며 `all` 에 안 들어간다(docs/MODULES.md 8절)
   */
  kind?: 'official' | 'custom';
  /** 커스텀만 — public 은 공개본(GitHub)에 들어가고 private 은 git-lay 가 뺀다(scripts/git-lay.mjs · 시험 test/custom-modules.test.ts) */
  visibility?: 'public' | 'private';
}

export interface BrainstormModule {
  id: ModuleId;
  manifest: ModuleManifest;
  migrations?: ModuleMigration[];
  /** Store 에 자기 일을 붙인다(경로보다 먼저) — 설치할 때마다 불린다 */
  attach?(store: Store): void;
  /** Store 의 자기 칸을 비운다(제거) — 데이터는 안 지운다 */
  detach?(store: Store): void;
  /** 경로 — 서버가 뜰 때 늘 붙고, 꺼져 있으면 켜짐 검사가 404 module_off 로 막는다. 핸들러 안에서 store.<칸>! 을 부른다(붙일 때 잡아 두지 않는다) */
  routes?(f: FastifyInstance, ctx: ModuleCtx): void;
  /** 이 모듈의 화면 조각(v0.54.0 · 마스터 #2098) — 설치돼 있을 때만 서버가 /modules/<id>/… 로 낸다 · docs/MODULES.md «모듈 만드는 법» */
  ui?: ModuleUi;
}

/** 모듈 화면 조각 — 파일은 모두 `dir` 안(빌드가 src/modules/<id>/ui/ 를 dist 로 복사한다 · scripts/copy-module-ui.mjs) */
export interface ModuleUi {
  /** ui 폴더의 절대 경로 — 보통 fileURLToPath(new URL('./ui/', import.meta.url)) */
  dir: string;
  /** 읽을 스크립트(순서대로) — 각 파일은 window.bsModules.register({ id, setup(core) }) 를 부른다 */
  scripts: string[];
  /** 붙일 css */
  styles?: string[];
  /** 화면 조각 html — <template data-slot="convo-head|convo-main">…</template> 를 core 의 .mod-slot 자리에 붙인다 */
  html?: string;
}

/** 화면에 내는 모듈 조각 한 벌(GET /modules/ · /modules/<id>/) */
export interface ModuleUiManifest {
  id: string;
  version: string;
  scripts: string[];
  styles: string[];
  html: string;
  /** ui/i18n/<언어>.json — {언어: {키: 값}} */
  i18n: Record<string, Record<string, string>>;
}

/** ui 폴더를 읽어 화면 매니페스트와 낼 파일 목록을 만든다(서버가 뜰 때 한 번) */
export function readModuleUi(m: BrainstormModule): { manifest: ModuleUiManifest; files: Map<string, string> } | null {
  const ui = m.ui;
  if (!ui) return null;
  const files = new Map<string, string>();
  const v = encodeURIComponent(m.manifest.version);
  const url = (f: string) => `/modules/${m.id}/${f}?v=${v}`;
  for (const f of [...ui.scripts, ...(ui.styles ?? [])]) {
    if (!/^[A-Za-z0-9_-]+\.(js|css)$/.test(f)) throw new Error(`module ${m.id}: ui 파일 이름 ${f}`);
    const p = path.join(ui.dir, f);
    if (!fs.existsSync(p)) throw new Error(`module ${m.id}: ui 파일 없음 ${p} — npm run build 가 ui 폴더를 복사했나`);
    files.set(f, p);
  }
  const i18n: Record<string, Record<string, string>> = {};
  const idir = path.join(ui.dir, 'i18n');
  if (fs.existsSync(idir))
    for (const f of fs.readdirSync(idir).sort()) {
      const lm = /^([a-z]{2,3}(?:-[A-Za-z0-9]+)?)\.json$/.exec(f);
      if (lm) i18n[lm[1]] = JSON.parse(fs.readFileSync(path.join(idir, f), 'utf8'));
    }
  return {
    manifest: {
      id: m.id,
      version: m.manifest.version,
      scripts: ui.scripts.map(url),
      styles: (ui.styles ?? []).map(url),
      html: ui.html ? fs.readFileSync(path.join(ui.dir, ui.html), 'utf8') : '',
      i18n,
    },
    files,
  };
}

/** 공식 모듈 — 순서대로 붙는다 */
export const REGISTRY: BrainstormModule[] = [faceModule, delegationsModule, requestsModule, mergeModule, scheduleModule, oauthModule];

/** 커스텀 모듈 폴더(마스터 #3032) — 빌드 뒤엔 dist/src/custom/ */
export const CUSTOM_DIR = fileURLToPath(new URL('./custom/', import.meta.url));

/**
 * 커스텀 모듈을 폴더에서 찾는다 — src/custom/<id>/index.js 의 export 중 manifest.kind === 'custom' 이고 id 가 폴더 이름인 것.
 * 등록부가 폴더 탐색인 까닭: 공개본에는 private 폴더가 없다 — 정적 import 목록이면 공개본이 빌드되지 않는다.
 * 이 저장소 안의 한 폴더만 본다(바깥 경로·외부 패키지·마켓은 여전히 없다 — 머리의 마스터 결정).
 * 커스텀 모듈은 modules.js 를 값으로 import 하지 않는다(`import type` 만) — 이 탐색이 최상위 await 라 값 import 는 순환 대기가 된다.
 */
export async function discoverCustom(dir: string = CUSTOM_DIR): Promise<BrainstormModule[]> {
  if (!fs.existsSync(dir)) return [];
  const out: BrainstormModule[] = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true }).filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const f = path.join(dir, d.name, 'index.js');
    if (!fs.existsSync(f)) continue;
    const ns = (await import(pathToFileURL(f).href)) as Record<string, unknown>;
    const m = Object.values(ns).find((v): v is BrainstormModule => !!v && typeof v === 'object' && (v as BrainstormModule).manifest?.kind === 'custom');
    if (!m) throw new Error(`custom module ${d.name}: manifest.kind 'custom' 인 BrainstormModule export 가 없음`);
    if (m.id !== d.name) throw new Error(`custom module ${d.name}: id(${m.id})가 폴더 이름과 다름`);
    if ((KNOWN_MODULES as readonly string[]).includes(m.id)) throw new Error(`custom module ${m.id}: 공식 모듈 이름과 겹침`);
    if (m.manifest.visibility !== 'public' && m.manifest.visibility !== 'private') throw new Error(`custom module ${m.id}: manifest.visibility 는 public | private`);
    out.push(m);
  }
  return out;
}

/** 이 빌드에 있는 커스텀 모듈 전부(폴더 이름 순) — 허용 목록과 상관없이. 보이는 것은 visibleRegistry */
export const CUSTOM_REGISTRY: BrainstormModule[] = await discoverCustom();
export const CUSTOM_IDS: readonly string[] = CUSTOM_REGISTRY.map((m) => m.id);

export const isCustom = (m: BrainstormModule) => m.manifest.kind === 'custom';

/**
 * BRAINSTORM_CUSTOM_MODULES — 이 인스턴스가 존재를 허용한 커스텀 모듈(쉼표). 비면 커스텀은 하나도 안 보인다
 * (GitHub 에서 받아 새로 깐 bs 가 이 경우 — «올리되 설치 시 안 보이게» · 마스터 #3032). 모르는 이름은 시작을 멈춘다(오타로 조용히 빠지지 않게)
 */
export function parseCustomModules(s: string | undefined, known: readonly string[] = CUSTOM_IDS): string[] {
  const raw = (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const bad = raw.filter((x) => !known.includes(x));
  if (bad.length) throw new Error(`BRAINSTORM_CUSTOM_MODULES: 모르는 커스텀 모듈 ${bad.join(', ')} — 이 빌드에 있는 것: ${known.join(', ') || '(없음)'}`);
  return [...new Set(raw)];
}

/** 이 인스턴스에 보이는 모듈 — 공식 전부 + 허용된 커스텀(폴더 이름 순) */
export function visibleRegistry(customAllowed: readonly string[], custom: readonly BrainstormModule[] = CUSTOM_REGISTRY): BrainstormModule[] {
  return [...REGISTRY, ...custom.filter((m) => customAllowed.includes(m.id))];
}

/** 커스텀 모듈의 카드 글자 — 자기 ui/i18n 의 mod.<id>.name·desc(공식은 core 사전이라 없음) */
function cardLabels(m: BrainstormModule): Record<string, { name: string; description: string }> | undefined {
  if (!isCustom(m) || !m.ui) return undefined;
  const idir = path.join(m.ui.dir, 'i18n');
  if (!fs.existsSync(idir)) return undefined;
  const out: Record<string, { name: string; description: string }> = {};
  for (const f of fs.readdirSync(idir).sort()) {
    const lm = /^([a-z]{2,3}(?:-[A-Za-z0-9]+)?)\.json$/.exec(f);
    if (!lm) continue;
    const d = JSON.parse(fs.readFileSync(path.join(idir, f), 'utf8')) as Record<string, string>;
    if (d[m.manifest.name]) out[lm[1]] = { name: d[m.manifest.name], description: d[m.manifest.description] ?? '' };
  }
  return Object.keys(out).length ? out : undefined;
}

/** core 조각 — 모듈과 같은 꼴(마이그레이션·붙이기·경로)이지만 늘 붙는다. 마이그레이션 장부는 옛 모듈 이름 그대로 module_migrations 에 */
export interface CorePart extends Omit<BrainstormModule, 'id' | 'manifest'> {
  id: string;
}

/**
 * BRAINSTORM_MODULES — 쉼표 목록 · 'all' 은 공식 모듈 전부(커스텀은 안 들어감 — 이름을 적는다) · 비면 core 만.
 * 'all,notice' 처럼 all 에 커스텀 이름을 더할 수 있다(BRAINSTORM_CUSTOM_MODULES 가 허용해야 보인다). 모르는 이름은 오타로 보고 시작을 멈춘다
 */
export function parseModules(s: string | undefined, custom: readonly string[] = CUSTOM_IDS): ModuleId[] {
  let raw = (s ?? '').split(',').map((x) => x.trim()).filter((x) => x && !(FOLDED_INTO_CORE as readonly string[]).includes(x));
  // all = 공식 모듈 전부 — 커스텀은 이름을 적어야 한다(마스터 #3032 · 옛 EXPLICIT_ONLY 를 흡수)
  if (raw.includes('all')) raw = [...KNOWN_MODULES, ...raw.filter((x) => x !== 'all')];
  const known = [...KNOWN_MODULES, ...custom];
  const bad = raw.filter((x) => !known.includes(x));
  if (bad.length) throw new Error(`BRAINSTORM_MODULES: 모르는 모듈 ${bad.join(', ')} — 아는 것: ${known.join(', ')} · all`);
  return [...new Set(raw)];
}

/** 모듈 마이그레이션 — 표 module_migrations 는 마이그레이션을 가진 모듈이 처음 켜질 때 생긴다 */
export function migrateModule(db: DB, m: { id: string; migrations?: ModuleMigration[] }): number {
  if (!m.migrations?.length) return 0;
  db.exec('CREATE TABLE IF NOT EXISTS module_migrations (module TEXT NOT NULL, n INTEGER NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (module, n))');
  const done = new Set((db.prepare('SELECT n FROM module_migrations WHERE module = ?').all(m.id) as { n: number }[]).map((r) => r.n));
  let applied = 0;
  for (const mg of [...m.migrations].sort((a, b) => a.n - b.n)) {
    if (done.has(mg.n)) continue;
    db.transaction(() => {
      db.exec(mg.sql);
      db.prepare('INSERT INTO module_migrations (module, n, applied_at) VALUES (?, ?, ?)').run(m.id, mg.n, Date.now());
    })();
    applied++;
  }
  return applied;
}

/** 설치 상태 한 줄(module_installs · 마이그레이션 23). 행이 없으면 env BRAINSTORM_MODULES 가 기본값 */
export interface InstallRow {
  module: string;
  installed: number;
  changed_at: number | null;
  changed_by: string | null;
}

export function installRows(db: DB): Map<string, InstallRow> {
  return new Map((db.prepare('SELECT * FROM module_installs').all() as InstallRow[]).map((r) => [r.module, r]));
}

/** 설치 상태를 적는다 — 서버 API 와 관리 CLI 가 같이 쓴다. 돌고 있는 서버는 다음 맞추기(sync)에 따른다 */
export function writeInstall(db: DB, id: string, installed: boolean, by: string, t = Date.now()) {
  db.prepare(
    'INSERT INTO module_installs (module, installed, changed_at, changed_by) VALUES (?, ?, ?, ?) ON CONFLICT(module) DO UPDATE SET installed = excluded.installed, changed_at = excluded.changed_at, changed_by = excluded.changed_by',
  ).run(id, installed ? 1 : 0, t, by);
}

/** 있어야 할 설치 집합 — 행이 정답, 없으면 env */
export function wantedModules(db: DB, envDefault: readonly string[], registry: readonly BrainstormModule[] = REGISTRY): ModuleId[] {
  const rows = installRows(db);
  return registry.filter((m) => (rows.has(m.id) ? rows.get(m.id)!.installed === 1 : envDefault.includes(m.id))).map((m) => m.id);
}

export interface ModuleInfo {
  id: ModuleId;
  /** 공식/커스텀 · 커스텀만 공개/비공개(마스터 #3032 — 관리 화면 «모듈» 탭과 칩) */
  kind: 'official' | 'custom';
  visibility?: 'public' | 'private';
  /** 커스텀 카드 글자 {언어: {name, description}} — 공식은 core 사전 키(name·description)를 화면이 번역 */
  labels?: Record<string, { name: string; description: string }>;
  version: string;
  name: string;
  description: string;
  installed: boolean;
  /** 'db' = 관리 화면·CLI 로 정함 · 'env' = 아직 행이 없어 BRAINSTORM_MODULES 를 따름 */
  source: 'db' | 'env';
  changed_at: number | null;
  changed_by: string | null;
  tables_kept?: boolean;
}

/**
 * 살아 있는 모듈 집합(마스터 #2098) — 다시 띄우지 않고 설치/제거.
 * 경로는 모두 늘 붙고(mount) 켜짐 검사가 막는다 · 설치 = 마이그레이션 + attach · 제거 = detach(Store 칸 null) · 데이터는 안 지운다.
 */
export class ModuleHost {
  private on = new Set<ModuleId>();
  private listeners: ((ids: ModuleId[]) => void)[] = [];

  constructor(
    readonly db: DB,
    readonly store: Store,
    readonly envDefault: readonly string[],
    readonly registry: readonly BrainstormModule[] = REGISTRY,
  ) {}

  isOn(id: string): boolean {
    return this.on.has(id as ModuleId);
  }

  /** 켜진 모듈 id — REGISTRY 순서 */
  enabled(): ModuleId[] {
    return this.registry.filter((m) => this.on.has(m.id)).map((m) => m.id);
  }

  /** 바뀌면 불린다(WS 알림) */
  onChange(fn: (ids: ModuleId[]) => void) {
    this.listeners.push(fn);
  }

  private activate(m: BrainstormModule) {
    migrateModule(this.db, m);
    m.attach?.(this.store);
    this.on.add(m.id);
  }

  private deactivate(m: BrainstormModule) {
    m.detach?.(this.store);
    this.on.delete(m.id);
  }

  /** 경로를 모두 붙인다(켜짐 검사와 함께) · 저장된 설치 상태대로 켠다 */
  mount(f: FastifyInstance, ctx: ModuleCtx) {
    for (const m of this.registry) {
      if (!m.routes) continue;
      f.register(async (sub) => {
        sub.addHook('onRequest', async () => {
          if (!this.on.has(m.id)) throw new ModuleOff(m.id);
        });
        m.routes!(sub, ctx);
      });
    }
    this.sync(false);
  }

  /** 저장된 상태와 맞춘다 — 관리 CLI 가 바꾼 것도 몇 초 안에 따른다. 바뀌었으면 true */
  sync(notify = true): boolean {
    const want = new Set(wantedModules(this.db, this.envDefault, this.registry));
    let changed = false;
    for (const m of this.registry) {
      if (want.has(m.id) && !this.on.has(m.id)) (this.activate(m), (changed = true));
      else if (!want.has(m.id) && this.on.has(m.id)) (this.deactivate(m), (changed = true));
    }
    if (changed && notify) this.fire();
    return changed;
  }

  /** 서버를 닫을 때 — 켜진 모듈을 떼기만 한다(행은 안 바꿈 · 모듈의 타이머 등을 멈추게) */
  shutdown() {
    for (const m of this.registry) if (this.on.has(m.id)) this.deactivate(m);
  }

  private fire() {
    const ids = this.enabled();
    for (const fn of this.listeners) fn(ids);
  }

  private find(id: string): BrainstormModule {
    const m = this.registry.find((x) => x.id === id);
    if (!m) throw new ModuleUnknown(id);
    return m;
  }

  list(): ModuleInfo[] {
    const rows = installRows(this.db);
    const applied = new Set((this.db.prepare('SELECT DISTINCT module FROM module_migrations').all() as { module: string }[]).map((r) => r.module));
    return this.registry.map((m) => {
      const r = rows.get(m.id);
      return {
        id: m.id,
        kind: isCustom(m) ? 'custom' : 'official',
        ...(isCustom(m) ? { visibility: m.manifest.visibility, labels: cardLabels(m) } : {}),
        version: m.manifest.version,
        name: m.manifest.name,
        description: m.manifest.description,
        installed: this.on.has(m.id),
        source: r ? 'db' : 'env',
        changed_at: r?.changed_at ?? null,
        changed_by: r?.changed_by ?? null,
        ...(m.migrations?.length ? { tables_kept: applied.has(m.id) } : {}),
      };
    });
  }

  /** 설치/제거 — 행을 적고 바로 맞춘다. 이미 그 상태면 행만 적고 changed:false */
  set(id: string, installed: boolean, by: string): { changed: boolean; module: ModuleInfo } {
    const m = this.find(id);
    const was = this.on.has(m.id);
    this.db.transaction(() => {
      writeInstall(this.db, m.id, installed, by);
      if (installed && !was) this.activate(m);
      if (!installed && was) this.deactivate(m);
    })();
    const changed = was !== installed;
    if (changed) this.fire();
    return { changed, module: this.list().find((x) => x.id === m.id)! };
  }
}

/** 꺼진 모듈의 경로 — 앱의 오류 처리가 404 module_off 로 바꾼다 */
export class ModuleOff extends Error {
  constructor(readonly module: string) {
    super(`module_off: ${module}`);
  }
}
export class ModuleUnknown extends Error {
  constructor(readonly module: string) {
    super(`unknown module: ${module}`);
  }
}
