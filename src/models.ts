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
  /** 벤더 문서에서 확인한 날 */
  checked: string;
  /** 확인한 문서 */
  source: string;
}

export const VENDORS: readonly Vendor[] = [
  { id: 'anthropic', name: 'Anthropic', model: 'claude-opus-5-5', checked: '2026-12-21', source: 'https://platform.claude.com/docs/en/about-claude/models/overview' },
  { id: 'openai', name: 'OpenAI', model: 'gpt-6.2-sol', checked: '2026-12-21', source: 'https://developers.openai.com/api/docs/models' },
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
