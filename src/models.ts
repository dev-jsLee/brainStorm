// 벤더별 기본 모델(v0.74.0 · 마스터 #3368) — 벤더는 «기본 모델»을 따로 알려 주지 않으므로 «권장» 값을 여기서 관리한다.
//   권장값은 이 표 한 곳이다. 벤더가 모델을 갈거나 지원을 끝내면 model·checked 를 고쳐 새 판으로 낸다.
//   설치마다 고르는 것은 meta 'vendor_model:<벤더>' — 없음(안 씀) · '@recommended'(이 표를 따라감) · 모델 이름(직접).
//   순서: 에이전트별 모델 → 벤더 기본값 → 어댑터 설정(env). 아무것도 안 고르면 전과 똑같다.

export const RECOMMENDED = '@recommended';

export interface Vendor {
  id: string;
  name: string;
  /** 권장 모델 */
  model: string;
  /**
   * CLI 로 붙는 에이전트는 낡은 CLI 가 새 모델을 거절한다(마스터 #3418) — 런타임별로 «이 버전부터 이 모델». 높은 버전부터 적는다.
   * 맨 아래 min 보다 낮거나 버전을 모르면 권장값을 안 싣는다(어댑터 설정대로). 옛 줄은 쓰는 곳이 없어지면 지운다
   */
  cli?: { runtime: string; name: string; models: readonly { min: string; model: string }[] };
  /** 벤더 문서에서 확인한 날 */
  checked: string;
  /** 확인한 문서 */
  source: string;
}

export const VENDORS: readonly Vendor[] = [
  { id: 'anthropic', name: 'Anthropic', model: 'claude-opus-5-5', checked: '2026-12-21', source: 'https://platform.claude.com/docs/en/about-claude/models/overview' },
  { id: 'openai', name: 'OpenAI', model: 'gpt-6.2-sol', checked: '2026-12-21', source: 'https://developers.openai.com/api/docs/models',
    // `codex debug models` 를 판별로 돌려 잰 경계(2026-12-23): 6.2-sol 은 0.165.0 에 없고 0.166.0 부터 · 6.1-sol 은 0.157.1 에 없고 0.162.0 에 있음(사이는 안 잼)
    cli: { runtime: 'codex-cli', name: 'Codex CLI', models: [{ min: '0.166.0', model: 'gpt-6.2-sol' }, { min: '0.162.0', model: 'gpt-6.1-sol' }] } },
  { id: 'google', name: 'Google', model: 'gemini-4-neon', checked: '2026-12-21', source: 'https://ai.google.dev/gemini-api/docs/models' },
];

/**
 * 최근 실행의 런타임·모델로 벤더를 안다. 모르면 null — 벤더 기본값을 안 싣는다.
 * openai-compat 은 서버가 무엇이든 될 수 있어(로컬 모델 · 중계) 이름이 그 벤더 고유 꼴일 때만 친다(gpt-oss 같은 공개 가중치 모델은 뺀다).
 */
export function vendorOf(runtime: string | null | undefined, model: string | null | undefined): string | null {
  if (runtime === 'claude-cli') return 'anthropic';
  if (runtime === 'codex-cli') return 'openai';
  if (runtime !== 'openai-compat' || !model) return null;
  if (/^gemini-/.test(model)) return 'google';
  if (/^gpt-\d/.test(model)) return 'openai';
  if (/^claude-/.test(model)) return 'anthropic';
  return null;
}

/** a ≥ b 인가(semver 앞 세 자리 · 같은 자리면 시험판은 정식판보다 낮다). 꼴이 아니면 false */
export function versionAtLeast(a: string, b: string): boolean {
  const p = (v: string) => v.match(/^(\d+)\.(\d+)\.(\d+)(-.+)?$/);
  const x = p(a);
  const y = p(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return !x[4] || !!y[4];
}

/** 이 런타임·버전에 실을 권장 모델 — 버전을 가리는 런타임인데 모르거나 너무 낮으면 null */
export function recommendedFor(v: Vendor, runtime: string | null | undefined, version: string | null | undefined): string | null {
  if (!v.cli || v.cli.runtime !== runtime) return v.model;
  return (version && v.cli.models.find((m) => versionAtLeast(version, m.min))?.model) || null;
}
