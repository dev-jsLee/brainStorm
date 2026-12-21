// brainStorm 작업 화면. 빌드 단계 없음.
// 원칙: REST 가 원본, WebSocket 은 «새 것 있음» 알림. 재접속하면 커서(seq) 이후를 다시 읽는다.
// 화면: 메뉴 · 대화 목록(채팅방/스레드) · 대화 · 보조 패널(실행·세션·참여자). 좁은 화면은 목록=서랍, 보조 패널=아래 시트.
// 실행 상태 목록·상세·취소 결과는 runs.js, 감사 기록·에이전트 연결·멤버 권한은 admin.js, 선점 레인(보조 패널 «선점» 탭)은 claims.js(같은 전역을 쓴다).
// 주소: #<대화 id> · #runs[?…] · #run/<id> · #run/<id>/cancel · #audit[?…] · #agents · #members[?thread=…]
'use strict';

const $ = (id) => document.getElementById(id);
const S = {
  me: null,
  participants: new Map(),
  agents: new Map(), // id → 연결 상태(/api/agents)
  threads: [],
  tags: [], // 태그 등록부(보관·숨김 포함 · 마스터는 휴지통도 · /api/tags?archived=1&hidden=1[&trash=1] · 마이그레이션 19·21)
  defaultAgent: null, // 대표 에이전트(meta default_agent)
  tagCur: null, // 태그 보기 페이지의 태그 id
  roomDetail: null,
  cur: null, // 현재 대화 id
  detail: null, // {thread, members, sessions}
  messages: [], // 현재 대화 메시지 (seq 오름차순) — 방을 열 때는 최근 PAGE 개만, 위로 굴리면 옛 글을 앞에 붙인다(마스터 #1732)
  seen: new Set(), // 이미 표시한 seq
  hasOlder: false, // 화면에 안 불러온 옛 글이 서버에 더 있나
  olderLoading: null, // 옛 글 받는 중(Promise)
  opened: null, // 첫 읽기(최근 글)가 끝난 대화 id — 링크 이동·자리 되살림이 이걸 기다린다
  context: [], // 분기 때 가져온 메시지
  cursor: 0,
  runs: [],
  deliveries: [],
  replyTo: null,
  replyAuthor: null,
  outbox: [], // 이 화면에서 보낸 것 — {id, thread, payload, file, state: sending|unknown|failed|stored, error, retryable, seq}
  sentKeys: new Set(), // 이 화면에서 저장이 확인된 client_key
  ws: null,
  wsBackoff: 1000,
  wsOpen: false,
  everConnected: false,
  lastSync: null,
  auxOpen: false,
  live: new Map(), // 대화 id → 실행 중(대기·실행) 에이전트 이름들 — 목록의 깜빡이는 점(디자인 #782)
  tab: 'runs',
  fork: null,
  pendingCompose: null,
  prefillTo: null,
  roomDirty: false,
  mode: 'convo', // 'convo' = 대화 작업 · 'runs' = 실행 화면(목록·상세·취소 결과) · 'audit' · 'agents' · 'members' (admin.js)
  runsPane: null,
  rp: null, // 실행 목록 필터
  rpData: null,
  rd: null, // 열린 실행 상세
  rdId: null, // 지금 화면이 보여 줄 실행 id(늦게 온 응답 거르기)
  cancelResult: null, // 방금 한 취소 요청의 결과(취소 결과 화면용)
  cancelAckMs: 30000,
  dlg: null, // 위임 대장 목록(선점 탭 · claims.js) — null 이면 탭을 열 때 읽는다
  claimScene: null, // 지난 장면(연출은 장면 차이로)
  claimSig: null, // 지난 장면 서명(같으면 다시 그리지 않는다)
  claimSel: null, // 고른 위임 id
};

// ───── 안전한 렌더: 먼저 이스케이프, 그다음 최소 마크다운 ─────
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
// 마크다운(마스터 #477): 이스케이프한 글을 줄 단위로 읽어 블록을 고르고, 인라인은 코드 조각을 먼저 떼어 둔다.
//   링크는 http(s)·mailto 만 — 그 밖의 주소는 글자로 남긴다. 원문 보기는 이스케이프만 한다(renderPlain).
const MD_LINK_OK = /^(https?:\/\/|mailto:)/i;
function mdInline(t) {
  const keep = [];
  const hold = (h) => `\u0000${keep.push(h) - 1}\u0000`;
  t = t.replace(/(`+)([^`\n]|[^`\n][\s\S]*?[^`\n])\1(?!`)/g, (_, _q, c) => hold(`<code>${c.trim() || c}</code>`));
  t = t.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (all, label, url) =>
    MD_LINK_OK.test(url) ? hold(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`) : all,
  );
  t = t.replace(/(^|[\s(]|&lt;)(https?:\/\/(?:(?!&(?:lt|gt|quot|#39);)[^\s<])+)/g, (_, pre, url) => {
    const tail = url.match(/[.,;:!?)]+$/)?.[0] ?? '';
    const u = url.slice(0, url.length - tail.length);
    return pre + hold(`<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`) + tail;
  });
  // 글 번호 «#1533» → 그 글로 가는 링크(마스터 #1537). 낱말 속·URL 조각·`&#39;` 같은 이스케이프는 안 건드린다
  t = t.replace(/(^|[^\p{L}\p{N}_/&#])#(\d{1,9})(?![\p{L}\p{N}_])/gu, (_, pre, n) => pre + hold(`<a class="seq-link" href="#m${n}" data-seq="${n}">#${n}</a>`));
  t = t
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)([^\n]*?\S)__/g, '<strong>$1</strong>')
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, '<del>$1</del>')
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, '$1<em>$2</em>');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[+i]);
}
const MD_LIST = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const MD_TSEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
const mdCells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
function mdBlocks(lines) {
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(mdInline).join('<br>')}</p>`);
    para = [];
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    let m;
    if ((m = line.match(/^ {0,3}(```+|~~~+)\s*([\w+-]*)(?:\s+(\d{1,3})\s*\/\s*(\d{1,3}))?\s*$/))) {
      flush();
      const fence = m[1];
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) code.push(lines[i++]);
      i++;
      // 단계 카드(마스터 #2035) — ```steps 4/8 · 첫 줄 = 제목 · 나머지 = 마크다운(번호 목록·링크). «완료» 단추는 msgEl 이 붙인다
      if (m[2] === 'steps') {
        const body = code.slice();
        while (body.length && !body[0].trim()) body.shift();
        const title = (body.shift() ?? '').replace(/^\s*#*\s*/, '');
        const n = m[3] ? `${m[3]}/${m[4]}` : '';
        out.push(
          `<div class="steps-card"${n ? ` data-step="${m[3]}" data-total="${m[4]}"` : ''}><div class="steps-head">${n ? t('app.steps_of', { i: m[3], n: m[4] }) : t('app.steps_label')}</div><div class="steps-title">${mdInline(title)}</div><div class="steps-body">${mdBlocks(body)}</div></div>`,
        );
        continue;
      }
      out.push(`<pre><code${m[2] ? ` data-lang="${m[2]}"` : ''}>${code.join('\n')}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    if ((m = line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      flush();
      out.push(`<h${m[1].length}>${mdInline(m[2])}</h${m[1].length}>`);
      i++;
      continue;
    }
    if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) {
      flush();
      out.push('<hr>');
      i++;
      continue;
    }
    if (/^ {0,3}&gt; ?/.test(line)) {
      flush();
      const q = [];
      while (i < lines.length && /^ {0,3}&gt; ?/.test(lines[i])) q.push(lines[i++].replace(/^ {0,3}&gt; ?/, ''));
      out.push(`<blockquote>${mdBlocks(q)}</blockquote>`);
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && MD_TSEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flush();
      const head = mdCells(line);
      const align = mdCells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(mdCells(lines[i++]));
      const td = (tag, c, k) => `<${tag}${align[k] ? ` class="al-${align[k]}"` : ''}>${mdInline(c ?? '')}</${tag}>`;
      out.push(
        `<div class="tbl"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_, k) => td('td', r[k], k)).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }
    if (MD_LIST.test(line)) {
      flush();
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const lm = l.match(MD_LIST);
        if (lm) {
          items.push({ ind: lm[1].length, ord: /\d/.test(lm[2]), start: parseInt(lm[2], 10), text: [lm[3]] });
          i++;
        } else if (l.trim() && /^\s{2,}/.test(l) && items.length) {
          items.at(-1).text.push(l.trim());
          i++;
        } else break;
      }
      out.push(mdList(items, 0, items.length));
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out.join('');
}
/** items[a..b) — 첫 항목의 들여쓰기가 이 목록의 단, 더 깊은 항목은 앞 항목 안의 하위 목록 */
function mdList(items, a, b) {
  const base = items[a].ind;
  const ord = items[a].ord;
  let html = ord ? `<ol${items[a].start > 1 ? ` start="${items[a].start}"` : ''}>` : '<ul>';
  for (let k = a; k < b; ) {
    let e = k + 1;
    while (e < b && items[e].ind > base) e++;
    const it = items[k];
    html += `<li>${it.text.map(mdInline).join('<br>')}${e > k + 1 ? mdList(items, k + 1, e) : ''}</li>`;
    k = e;
  }
  return html + (ord ? '</ol>' : '</ul>');
}
function renderBody(text) {
  return mdBlocks(esc(text).replace(/\r\n?/g, '\n').split('\n'));
}
/** 이 글이 단계 카드를 그리나 — 렌더러와 같은 파싱으로 본다(~~~steps 도 카드 · 다른 코드 블록 안의 예시는 아님 · #3363). esc 를 거치므로 본문 글자로는 못 흉내 낸다 */
const hasSteps = (text) => !!text && text.includes('steps') && renderBody(text).includes('<div class="steps-card"');
function renderPlain(text) {
  return esc(text);
}
/** 대화마다 «원문 보기»(마스터 #477) — 기본은 마크다운, 원문으로 바꾼 대화만 이 브라우저에 기억 */
const isPlain = (threadId) => !!threadId && store(`bs.plain.${threadId}`) === '1';
/** 단계 카드의 «완료»(마스터 #2035) — 마스터가 누르면 «✓ 완료 · 4/8 제목»을 그 글에 답장으로 쓴 에이전트에게 보낸다(에이전트가 깨어 다음 단계를 낸다).
 *  이미 그 글에 «✓ 완료» 답장이 있으면 «완료됨»으로만 보인다 */
const STEPS_DONE = '✓ ';
function wireSteps(body, m) {
  const cards = body.querySelectorAll('.steps-card');
  if (!cards.length) return;
  const done = S.messages.some((x) => x.reply_to_seq === m.seq && x.author_id === S.me?.id && x.body.startsWith(STEPS_DONE));
  // 같은 에이전트가 이 대화에 뒤에 단계 카드를 또 냈으면 옛 카드의 «완료»는 끈다(마스터 #3138 — 두 카드가 이어지지 않아 둘 다 눌렸다)
  const newer = done ? null : S.messages.find((x) => x.seq > m.seq && x.author_id === m.author_id && (x.thread_id ?? S.cur) === (m.thread_id ?? S.cur) && hasSteps(x.body));
  for (const card of cards) {
    const title = card.querySelector('.steps-title')?.textContent.trim() ?? '';
    const n = card.dataset.step ? `${card.dataset.step}/${card.dataset.total} ` : '';
    const row = el('div', { class: 'steps-actions' });
    if (done) row.append(el('span', { class: 'steps-done' }, t('app.steps_done_mark')));
    else if (newer) row.append(el('span', { class: 'steps-done muted' }, t('app.steps_superseded', { seq: newer.seq })));
    else if (S.me?.is_master) {
      const b = el('button', { type: 'button', class: 'primary' }, t('app.steps_done'));
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        b.disabled = true;
        try {
          await api('POST', `/api/threads/${m.thread_id ?? S.cur}/messages`, {
            client_key: newKey(),
            body: `${STEPS_DONE}${t('app.steps_done_body', { n, title })}`,
            recipients: isAgent(m.author_id) ? [m.author_id] : [],
            reply_to_seq: m.seq,
          });
          row.replaceChildren(el('span', { class: 'steps-done' }, t('app.steps_done_mark')));
          if ((m.thread_id ?? S.cur) === S.cur) fetchNew().catch(() => {});
        } catch (err) {
          b.disabled = false;
          notify(t('app.steps_done_failed'), err.message ?? '');
        }
      });
      row.append(b);
    }
    if (row.childNodes.length) card.append(row);
  }
}
function fillBody(body, text, plain) {
  body.classList.toggle('plain', plain);
  body.classList.toggle('md', !plain);
  body.innerHTML = plain ? renderPlain(text) : renderBody(text); // 둘 다 이스케이프 후에만 태그를 넣는다
  if (!plain) for (const pre of body.querySelectorAll('pre')) addCodeCopy(pre);
  if (!plain) wireDiagrams(body);
}
/** 다이어그램(마스터 #2921·#2924 · 비전 #2923): ```mermaid · ```flowchart 블록을 그림으로.
 *  원문은 그대로 저장하고 화면에서만 그린다. 안전: securityLevel strict · htmlLabels 끔(순수 SVG 글자) · 결과 SVG 는
 *  <img src="data:…"> 로만 넣는다 — 그림 문서라 스크립트·링크·클릭·외부 자원이 아예 안 돈다(페이지 CSP 도 그대로).
 *  mermaid(5.7MB)는 보이는 다이어그램이 처음 생길 때만 /vendor/mermaid.min.js 로 받는다. 실패·초과면 코드 블록을 그대로 둔다 */
const DIAGRAM_LANGS = new Set(['mermaid', 'flowchart']);
const DIAGRAM_MAX_CHARS = 20000;
const DIAGRAM_MAX_EDGES = 300;
let mermaidLoad = null;
let diagramSeq = 0;
let diagramQueue = Promise.resolve();
function loadMermaid() {
  if (mermaidLoad) return mermaidLoad;
  mermaidLoad = new Promise((ok, fail) => {
    if (window.mermaid) return ok(window.mermaid);
    const sc = document.createElement('script');
    sc.src = `${BS_BASE}/vendor/mermaid.min.js`;
    sc.async = true;
    sc.onload = () => (window.mermaid ? ok(window.mermaid) : fail(new Error('mermaid_missing')));
    sc.onerror = () => fail(new Error('mermaid_load'));
    document.head.append(sc);
  }).catch((e) => {
    mermaidLoad = null; // 다음 기회에 다시 받는다
    throw e;
  });
  return mermaidLoad;
}
const isDarkTheme = () => {
  const th = document.documentElement.dataset.theme;
  return th === 'dark' || (th !== 'light' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches);
};
function diagramSource(lang, src) {
  src = src.replace(/^\s*\n/, '');
  if (lang === 'flowchart' && !/^\s*(%%.*\n\s*)*(flowchart|graph)\b/.test(src)) src = `flowchart TD\n${src}`;
  // 태그처럼 생긴 «<글자» 는 mermaid 글자 코드 #lt; 로 — 그리는 동안 라벨 HTML 이 화면 문서에 한순간도 안 닿게(줄바꿈 <br> 만 둔다).
  //   화살표 <-- · <-> 와 «a < b» 는 그대로
  return src.replace(/<(?!br\s*\/?>)(?=[A-Za-z!/?])/gi, '#lt;');
}
async function drawDiagram(src) {
  const mm = await loadMermaid();
  const dark = isDarkTheme();
  mm.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: dark ? 'dark' : 'default',
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    fontFamily: 'sans-serif',
    maxTextSize: DIAGRAM_MAX_CHARS,
    maxEdges: DIAGRAM_MAX_EDGES,
    suppressErrorRendering: true,
    // 글 안 %%{init}%% 지시문이 못 바꾸는 키 — 보안·한도·글자 모양
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels', 'flowchart', 'fontFamily', 'themeCSS', 'dompurifyConfig', 'arrowMarkerAbsolute'],
  });
  const id = `bs-diagram-${++diagramSeq}`;
  try {
    const { svg } = await mm.render(id, src);
    return svg;
  } finally {
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
  }
}
function wireDiagrams(body) {
  for (const code of body.querySelectorAll('pre > code[data-lang]')) {
    const lang = code.dataset.lang.toLowerCase();
    if (!DIAGRAM_LANGS.has(lang)) continue;
    const pre = code.parentElement;
    const src = diagramSource(lang, code.textContent ?? '');
    const fig = el('figure', { class: 'diagram', 'aria-busy': 'true' }, el('div', { class: 'diagram-note faint' }, t('app.diagram_loading')));
    pre.before(fig);
    pre.classList.add('diagram-src');
    pre.hidden = true;
    if (src.length > DIAGRAM_MAX_CHARS) {
      diagramFail(fig, pre, t('app.diagram_too_big'));
      continue;
    }
    const start = () => {
      // 한 번에 하나씩 — mermaid 는 전역 설정을 쓴다
      diagramQueue = diagramQueue.then(() =>
        drawDiagram(src).then(
          (svg) => diagramShow(fig, pre, svg),
          (e) => diagramFail(fig, pre, /maxEdges|Maximum text size|too many/i.test(String(e?.message ?? e)) ? t('app.diagram_too_big') : t('app.diagram_failed')),
        ),
      );
    };
    if (typeof IntersectionObserver === 'function') {
      const io = new IntersectionObserver((ents) => {
        if (!ents.some((x) => x.isIntersecting)) return;
        io.disconnect();
        start();
      }, { rootMargin: '400px 0px' });
      io.observe(fig);
    } else start();
  }
}
function diagramFail(fig, pre, msg) {
  fig.removeAttribute('aria-busy');
  fig.classList.add('failed');
  fig.replaceChildren(el('div', { class: 'diagram-note faint' }, msg));
  pre.hidden = false;
}
function diagramShow(fig, pre, svg) {
  if (!fig.isConnected) return;
  // mermaid 의 SVG 는 width="100%" — 그림(<img>)으로 넣으려면 제 크기가 있어야 한다. viewBox 로 너비·높이를 박는다(파싱만 · 실행 없음)
  try {
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const root = doc.documentElement;
    const vb = (root.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
    if (root.localName === 'svg' && vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
      root.setAttribute('width', String(Math.ceil(vb[2])));
      root.setAttribute('height', String(Math.ceil(vb[3])));
      root.removeAttribute('style');
      svg = new XMLSerializer().serializeToString(root);
    }
  } catch {}
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const img = el('img', { class: 'diagram-img', src: url, alt: t('app.diagram_label') });
  const wrap = el('div', { class: 'diagram-view' }, img);
  const toggle = el('button', { type: 'button', class: 'diagram-btn' }, t('app.diagram_show_src'));
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const showSrc = pre.hidden;
    pre.hidden = !showSrc;
    wrap.hidden = showSrc;
    toggle.textContent = showSrc ? t('app.diagram_show_img') : t('app.diagram_show_src');
  });
  const zoom = el('button', { type: 'button', class: 'diagram-btn' }, t('app.diagram_zoom'));
  const openZoom = (e) => {
    e.stopPropagation();
    const big = el('div', { class: 'diagram-zoom', role: 'dialog', 'aria-label': t('app.diagram_label'), tabindex: '-1' }, el('img', { src: url, alt: t('app.diagram_label') }));
    const close = () => (big.remove(), document.removeEventListener('keydown', onKey, true));
    const onKey = (ev) => {
      if (ev.key === 'Escape') (ev.stopPropagation(), close());
    };
    big.addEventListener('click', (ev) => ev.target === big && close());
    document.addEventListener('keydown', onKey, true);
    document.body.append(big);
    big.focus();
  };
  zoom.addEventListener('click', openZoom);
  img.addEventListener('dblclick', openZoom);
  fig.removeAttribute('aria-busy');
  fig.replaceChildren(el('div', { class: 'diagram-tools' }, toggle, zoom), wrap);
}
/** 코드 블록 오른쪽 위 «복사»(마스터 #1925) — 블록 안 글자(이스케이프가 풀린 원문)만 옮긴다 */
function addCodeCopy(pre) {
  const code = pre.querySelector('code') ?? pre;
  const b = el('button', { type: 'button', class: 'code-copy', title: t('app.copy_code_title') }, t('app.copy'));
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ok = await copyText(code.textContent ?? '');
    if (!ok) return notify(t('app.copy_failed'), t('app.clipboard_blocked'));
    b.textContent = t('app.copied_code');
    b.classList.add('done');
    setTimeout(() => ((b.textContent = t('app.copy')), b.classList.remove('done')), 1500);
  });
  pre.classList.add('has-copy');
  pre.prepend(b);
}
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v; // CSP: style 속성 대신 CSSOM
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
function store(key, val) {
  try {
    if (val === undefined) return localStorage.getItem(bsKey(key));
    localStorage.setItem(bsKey(key), val);
  } catch {}
  return null;
}
// 날짜 꼴은 만들어 둔 Intl 하나로(마스터 #1732: toLocaleString 은 부를 때마다 꼴을 새로 만들어 글이 많으면 방 열기의 큰 몫이었다) — 꼴은 toLocaleString 기본과 같다
const fmtCache = new Map();
const fmtWith = (kind, opts) => {
  const k = `${kind}|${I18N.locale}`;
  let f = fmtCache.get(k);
  if (!f) fmtCache.set(k, (f = new Intl.DateTimeFormat(I18N.locale, opts)));
  return f;
};
const fmtTime = (ts) => (ts ? fmtWith('full', { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false }).format(new Date(ts)) : '');
const fmtHm = (ts) => (ts ? fmtWith('hm', { hour12: false, hour: '2-digit', minute: '2-digit' }).format(new Date(ts)) : '');
function rel(ts) {
  if (!ts) return '';
  const d = Date.now() - ts;
  if (d < 60_000) return t('app.just_now');
  if (d < 3_600_000) return t('app.min_ago', { n: Math.floor(d / 60_000) });
  if (d < 86_400_000) return t('app.hours_ago', { n: Math.floor(d / 3_600_000) });
  if (d < 2 * 86_400_000) return t('app.yesterday');
  return new Date(ts).toLocaleDateString(I18N.locale);
}
function dur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return t('app.secs', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('app.dur_ms', { m, s: s % 60 });
  return t('app.dur_hm', { h: Math.floor(m / 60), m: m % 60 });
}
const pname = (id) => S.participants.get(id)?.name ?? id;
/** 수신 칩 툴팁 — 자기소개(v0.56.0 · A2A Agent Card 꼴): 설명 첫 줄 + 할 줄 아는 일 이름들. 없으면 빈 문자열 */
function cardTip(id) {
  const p = S.participants.get(id);
  if (!p) return '';
  const lines = [];
  if (p.description) lines.push(p.description.split('\n')[0].slice(0, 160));
  if (p.skills?.length) lines.push(t('app.card_skills', { list: p.skills.slice(0, 8).map((k) => k.name).join(' · ') + (p.skills.length > 8 ? ' …' : '') }));
  return lines.join('\n');
}
const initials = (id) => {
  const n = pname(id).trim();
  if (isAgent(id)) return n.slice(0, 1).toUpperCase();
  return /^[A-Za-z0-9]/.test(n) ? n.slice(0, 2).toUpperCase() : n.slice(0, 1);
};
const isAgent = (id) => S.participants.get(id)?.kind === 'agent';
/** 에이전트 작성자 색(디자인 #782) — 에이전트 이름 순서로 tone-0~3. 같은 에이전트는 화면마다 같은 색 */
const agentTone = (id) => {
  const ids = [...S.participants.values()].filter((p) => p.kind === 'agent').map((p) => p.id).sort();
  const i = ids.indexOf(id);
  return i < 0 ? '' : ` tone-${i % 4}`;
};
const KIND = { instruction: t('app.kind_instruction'), quote: t('app.kind_quote'), observation: t('app.kind_observation'), proposal: t('app.kind_proposal'), request: t('app.kind_request') };
// 공통 상태 라벨 — 화면마다 같은 뜻으로 쓴다(정책 3)
const STATE = { queued: t('app.state_queued'), running: t('app.state_running'), succeeded: t('app.state_succeeded'), failed: t('app.state_failed'), cancelled: t('app.state_cancelled'), unknown: t('app.state_unknown') };
const RUN_ERR = {
  cancelled_by_master: t('app.runerr_cancelled_by_master'),
  stop_new: t('app.runerr_stop_new'),
  generation_rotated: t('app.runerr_generation_rotated'),
  lease_expired: t('app.runerr_lease_expired'),
  cancel_ack_timeout: t('app.runerr_cancel_ack_timeout'),
};
// 취소 처리 결과(서버 판정 run.cancel_outcome) — 정책 1 «화면 안내»의 구분
const OUTCOME = {
  queued_cancelled: t('app.outcome_queued_cancelled'),
  requested: t('app.cancel_requested'),
  acked: t('app.outcome_acked'),
  no_ack: t('app.outcome_no_ack'),
  completed_first: t('app.outcome_completed_first'),
  failed_first: t('app.outcome_failed_first'),
  withdrawn: t('app.outcome_withdrawn'),
  rotated: t('app.outcome_rotated'),
  legacy: t('app.outcome_legacy'),
};
/** «중단 요청됨»은 상태가 아니라 running + 요청 기록 — 화면에서는 따로 보인다 */
const runStateKey = (r) => (r.state === 'running' && r.cancel_requested_at ? 'requested' : r.state);
const stateLabel = (r) => (runStateKey(r) === 'requested' ? t('app.cancel_requested') : STATE[r.state] ?? r.state);
const SEND_ERR = {
  thread_closed: t('app.senderr_thread_closed'),
  no_thread: t('app.senderr_no_thread'),
  no_post_permission: t('app.senderr_no_post_permission'),
  bad_recipient: t('app.senderr_bad_recipient'),
  call_budget_exceeded: t('app.senderr_call_budget_exceeded'),
  bad_call_budget: t('app.senderr_bad_call_budget'),
  client_key_reused: t('app.senderr_client_key_reused'),
  too_large: t('app.senderr_too_large'),
  bad_request: t('app.senderr_bad_request'),
  bad_attachment: t('app.senderr_bad_attachment'),
  too_many_attachments: t('app.senderr_too_many_attachments'),
};
const ATT_MAX = 5;
const ATT_MAX_BYTES = 20 * 1024 * 1024;
const ATT_ICON = { image: '🖼', pdf: '📕', text: '📄', file: '📦' };
function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
const kindLabel = (th) => (th?.kind === 'room' ? t('app.kind_room') : t('app.kind_thread'));
const threadById = (id) => S.threads.find((t) => t.id === id);
const room = () => S.threads.find((t) => t.kind === 'room') ?? null;
function pathOf(t) {
  // 상위 경로: 메인 채팅방 › 부모 › 이 스레드
  const parts = [];
  let p = t;
  const guard = new Set();
  while (p && !guard.has(p.id)) {
    guard.add(p.id);
    parts.unshift(p.title);
    p = p.parent_thread_id ? threadById(p.parent_thread_id) : null;
  }
  return parts.join(' › ');
}
function announce(text) {
  const sr = $('sr');
  sr.textContent = '';
  setTimeout(() => (sr.textContent = text), 30);
}

// ───── API ─────
async function api(method, path, body, raw) {
  const opts = { method, headers: { 'X-BS-Lang': I18N.lang }, credentials: 'same-origin' };
  if (raw) {
    opts.headers['Content-Type'] = 'application/octet-stream';
    opts.body = raw;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BS_BASE + path, opts); // 기준 경로(#2900) — path 는 늘 '/api/…' 꼴
  const json = await res.json().catch(() => null);
  if (res.status === 401 && path !== '/api/auth/login') {
    showLogin();
    throw Object.assign(new Error(t('app.login_required')), { status: 401 });
  }
  if (!res.ok) throw Object.assign(new Error(json?.message || json?.error || res.statusText), { status: res.status, code: json?.error, json });
  return Object.assign(json ?? {}, { _status: res.status });
}

// ───── 확인 상자 ─────
let confirmResolve = null;
function ask({ title, text, ok, danger, extra }) {
  $('confirm-h').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-extra').replaceChildren(...(extra ? [extra] : []));
  $('confirm-ok').textContent = ok;
  $('confirm-ok').className = danger ? 'primary danger-fill' : 'primary';
  $('confirm').hidden = false;
  const back = document.activeElement;
  $('confirm-ok').focus();
  return new Promise((resolve) => {
    confirmResolve = (v) => {
      $('confirm').hidden = true;
      confirmResolve = null;
      if (back && back.focus) back.focus();
      resolve(v);
    };
  });
}
$('confirm-ok').addEventListener('click', () => confirmResolve && confirmResolve(true));
$('confirm-no').addEventListener('click', () => confirmResolve && confirmResolve(false));
$('confirm-x').addEventListener('click', () => confirmResolve && confirmResolve(false));
function notify(title, text) {
  return ask({ title, text, ok: t('app.ok') });
}

// ───── 로그인 ─────
function showLogin() {
  $('app-view').hidden = true;
  $('login-view').hidden = false;
  $('logout-btn').hidden = true;
  $('top-aux-btn').hidden = true;
  $('me').textContent = '';
  if (S.ws) S.ws.close();
}
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-err').textContent = '';
  try {
    await api('POST', '/api/auth/login', { passphrase: $('login-pass').value });
    $('login-pass').value = '';
    await boot();
  } catch (err) {
    $('login-err').textContent = err.status === 429 ? t('app.login_too_many') : t('app.login_bad_pass');
  }
});
$('logout-btn').addEventListener('click', async () => {
  await api('POST', '/api/auth/logout').catch(() => {});
  showLogin();
});

// ───── 좁은 화면: 서랍·시트는 동시에 하나만 ─────
/** 키 낮은 창(마스터 #2139 · v0.55.0) — style.css 의 같은 미디어 쿼리와 짝 */
const COMPACT_MQ = '(min-width: 761px) and (max-height: 860px)';
const isNarrow = () => (typeof matchMedia === 'function' ? matchMedia('(max-width: 760px)').matches : false);
/** 보조 패널이 대화 위를 덮는 폭(작성란 전송 버튼이 가려질 수 있음) */
const listDrawer = () => (typeof matchMedia === 'function' ? matchMedia('(max-width: 999px)').matches : false); // 대화 목록이 서랍인 폭(디자인 #782)
const auxOverlays = () => (typeof matchMedia === 'function' ? matchMedia('(max-width: 1279px)').matches : false); // 보조 패널이 대화를 덮는 폭(디자인 #782 · 1279 아래는 서랍)
function setDrawer(open) {
  document.body.classList.toggle('show-sidebar', open);
  $('menu-btn').setAttribute('aria-expanded', String(open));
  if (open && listDrawer()) setAux(false);
  syncBackdrop();
}
function syncBackdrop() {
  $('backdrop').hidden = !(listDrawer() && document.body.classList.contains('show-sidebar'));
}
$('menu-btn').addEventListener('click', () => {
  const open = !document.body.classList.contains('show-sidebar');
  setDrawer(open);
  if (open) focusList();
});
$('side-close').addEventListener('click', () => setDrawer(false));
// 분기 때 가져온 맥락(마스터 #3150): 제목 오른쪽 접힘 단추 — 바깥을 누르거나 Esc 면 닫힌다(목록 안 링크·글 누름은 그대로)
document.addEventListener('click', (e) => {
  const box = $('context-box');
  if (box.open && !box.contains(e.target)) box.open = false;
});
document.addEventListener('keydown', (e) => {
  const box = $('context-box');
  if (e.key === 'Escape' && box.open) { e.stopPropagation(); box.open = false; box.querySelector('summary')?.focus(); }
}, true);
$('backdrop').addEventListener('click', () => setDrawer(false));

// ───── 메뉴 ─────
for (const b of document.querySelectorAll('.menu-item')) {
  b.addEventListener('click', () => {
    const m = b.dataset.menu;
    // ≤999 에서 펼친 메뉴는 서랍 안에 있다(디자인 #782 · #1740) — 고르면 서랍을 닫는다
    if (listDrawer() && document.body.classList.contains('show-sidebar')) setDrawer(false);
    if (m === 'logout') return $('logout-btn').click();
    if (m === 'runs' || m === 'audit' || m === 'agents' || m === 'modules' || m === 'questions') {
      location.hash = m;
      return;
    }
    if (m === 'members') {
      location.hash = S.cur ? `members?thread=${encodeURIComponent(S.cur)}` : 'members';
      return;
    }
    if (S.mode !== 'convo') location.hash = S.cur ?? '';
    if (m === 'convo') {
      setAux(false);
      $('body').focus();
    } else setAux(true, m);
  });
}
// ───── 메뉴 묶음 접기(마스터 #3190): «작업»·«에이전트»·«관리» 머리를 누르면 그 묶음만 펼치고 접는다 — 여럿 열어 둘 수 있다(하나만 여는 아코디언 아님) ·
// 처음은 모두 접힘 · 열린 묶음은 이 브라우저에 기억(bs.menu-open = 묶음 이름 쉼표 목록) · 접힌 묶음 안에 지금 보조 화면(«대화 작업» 빼고)이 있으면 머리에 점(펼치지는 않는다 — 고른 접힘을 지킨다),
// 숫자 배지(질문함·모듈 요청함 등 .menu-count)가 있으면 머리에 합계 · 접힌 사이드바(64px 레일)는 CSS 가 접힘을 무시하고 아이콘을 다 보인다
const menuOpenSet = () => new Set((store('bs.menu-open') ?? '').split(',').filter(Boolean));
function setMenuGroup(sec, open, { save = true } = {}) {
  sec.classList.toggle('open', open);
  sec.querySelector('.menu-group').setAttribute('aria-expanded', open ? 'true' : 'false');
  if (save) {
    const set = menuOpenSet();
    if (open) set.add(sec.dataset.group);
    else set.delete(sec.dataset.group);
    store('bs.menu-open', [...set].join(','));
  }
  syncMenuGroups();
}
/** 묶음 머리 표시: 접힌 묶음 안의 지금 화면(점) · 숫자 배지 합계 — 바뀔 때만 쓴다(아래 관찰자가 자기 쓰기로 다시 돌지 않게) */
function syncMenuGroups() {
  for (const sec of document.querySelectorAll('#menu .menu-sec')) {
    const closed = !sec.classList.contains('open');
    // «대화 작업»은 기본 화면이라 늘 활성 — 점은 보조 화면(보조 패널 탭·한 장짜리 화면·모듈 창)일 때만
    const here = closed && !!sec.querySelector('.menu-item.active:not([hidden]):not([data-menu="convo"])');
    let n = 0;
    if (closed) for (const c of sec.querySelectorAll('.menu-item:not([hidden]) .menu-count:not([hidden])')) n += parseInt(c.textContent, 10) || 0;
    const h = sec.querySelector('.menu-group');
    if (h.classList.contains('has-active') !== here) h.classList.toggle('has-active', here);
    const dot = h.querySelector('.mg-dot');
    const sr = h.querySelector('.mg-here');
    if (dot.hidden === here) dot.hidden = !here;
    if (sr.hidden === here) sr.hidden = !here;
    const cnt = h.querySelector('.mg-count');
    const txt = n ? String(n > 99 ? '99+' : n) : '';
    if (cnt.textContent !== txt) cnt.textContent = txt;
    if (cnt.hidden !== !n) cnt.hidden = !n;
  }
}
{
  const open = menuOpenSet();
  for (const sec of document.querySelectorAll('#menu .menu-sec')) {
    setMenuGroup(sec, open.has(sec.dataset.group), { save: false });
    // Enter·Space 는 단추가 click 으로 바꿔 준다
    sec.querySelector('.menu-group').addEventListener('click', () => setMenuGroup(sec, !sec.classList.contains('open')));
  }
  // 활성 항목·배지는 여러 곳(syncMenu · 질문함 · 모듈 조각)이 고친다 — 메뉴 안의 바뀜을 보고 머리를 맞춘다
  new MutationObserver(syncMenuGroups).observe($('menu'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
}
// ───── 사이드바 접기(디자인 #782 · #1740): ≥1000 에서 사이드바(메뉴 + 대화 목록)를 아이콘 줄(64px)로 — 대화 목록은 숨는다 · 이 브라우저에 기억 · 기억이 없으면 펼친 채 ─────
function setRail(collapsed, remember) {
  document.body.classList.toggle('rail-collapsed', collapsed);
  const b = $('rail-btn');
  b.setAttribute('aria-expanded', String(!collapsed));
  const label = collapsed ? t('app.menu_expand') : t('app.menu_collapse');
  b.setAttribute('aria-label', label);
  b.title = label;
  if (remember) store('bs.rail', collapsed ? 'collapsed' : 'open');
  if (remember) syncToBottom(); // 대화 칸 폭이 바뀐다 — «가장 아래로» 자리를 다시 잰다(시작 때는 아직 그릴 것이 없다)
}
$('rail-btn').addEventListener('click', () => setRail(!document.body.classList.contains('rail-collapsed'), true));
{
  const saved = store('bs.rail');
  // 한 사이드바(#1740)는 옛 메뉴 + 목록(64+248)보다 좁다 — 1000–1279 도 펼친 채 시작(접으면 대화 목록이 숨으므로)
  setRail(saved === 'collapsed', false);
}
// ───── 사이드바 너비 조정(마스터 #2031): ≥1000 · 펼친 사이드바 오른쪽 손잡이(#nav-resize)를 끌거나 ←→(Shift 는 48px) · 두 번 누르면 기본 · bs.nav-w 에 기억 ─────
{
  const NAV_MIN = 200;
  const NAV_MAX = 560;
  const h = $('nav-resize');
  const clamp = (w) => Math.round(Math.max(NAV_MIN, Math.min(w, NAV_MAX, Math.max(NAV_MIN, window.innerWidth - 480)))); // 대화 칸은 480px 넘게 남긴다
  const setNavW = (w, remember) => {
    if (w == null) {
      document.body.classList.remove('nav-sized');
      document.body.style.removeProperty('--nav-user-w');
      if (remember) {
        try { localStorage.removeItem(bsKey('bs.nav-w')); } catch {}
      }
    } else {
      w = clamp(w);
      document.body.style.setProperty('--nav-user-w', `${w}px`);
      document.body.classList.add('nav-sized');
      if (remember) store('bs.nav-w', String(w));
    }
    h.setAttribute('aria-valuenow', String(Math.round($('nav').getBoundingClientRect().width)));
  };
  const saved = Number(store('bs.nav-w'));
  if (saved > 0) setNavW(saved, false);
  h.setAttribute('aria-valuemin', String(NAV_MIN));
  h.setAttribute('aria-valuemax', String(NAV_MAX));
  h.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    const left = $('nav').getBoundingClientRect().left;
    document.body.classList.add('nav-resizing');
    const move = (ev) => setNavW(ev.clientX - left, false);
    const up = (ev) => {
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      h.removeEventListener('pointercancel', up);
      document.body.classList.remove('nav-resizing');
      setNavW(ev.clientX - left, true);
      syncToBottom();
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
    h.addEventListener('pointercancel', up);
  });
  h.addEventListener('dblclick', () => {
    setNavW(null, true);
    syncToBottom();
  });
  h.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = (e.shiftKey ? 48 : 16) * (e.key === 'ArrowLeft' ? -1 : 1);
    setNavW($('nav').getBoundingClientRect().width + step, true);
    syncToBottom();
  });
}
function syncMenu() {
  // 실행 화면이면 «실행 상태». 대화 작업 중에는 보조 패널의 세션·참여자 탭을 따른다(실행 탭은 대화 작업의 일부)
  const active = S.mode !== 'convo' ? S.mode : S.auxOpen && S.tab !== 'runs' ? S.tab : 'convo';
  for (const b of document.querySelectorAll('.menu-item')) {
    const on = b.dataset.menu === active;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
}

// ───── 보조 패널 ─────
function setAux(open, tab) {
  if (tab) S.tab = tab;
  S.auxOpen = open;
  store('bs.aux-tab', S.tab);
  store('bs.aux-open', open ? '1' : '0');
  $('aux').hidden = !open;
  $('app-view').classList.toggle('aux-open', open);
  $('aux-btn').textContent = open ? t('app.aux_close') : t('app.aux_open');
  $('aux-btn').setAttribute('aria-expanded', String(open));
  $('top-aux-btn').setAttribute('aria-expanded', String(open));
  if (open && listDrawer()) setDrawer(false);
  for (const b of document.querySelectorAll('.tabs [role=tab]')) {
    const on = b.dataset.tab === S.tab;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    $(`tab-${b.dataset.tab}`).hidden = !on;
  }
  syncMenu();
  syncSendable();
  if (open) renderAux();
  if (open && S.tab === 'people') loadAgents();
  if (open && S.tab === 'claims') loadClaims().catch(() => {});
}
$('aux-btn').addEventListener('click', () => setAux(!S.auxOpen));
$('top-aux-btn').addEventListener('click', () => setAux(!S.auxOpen));
$('aux-close').addEventListener('click', () => setAux(false));
for (const b of document.querySelectorAll('.tabs [role=tab]')) {
  b.addEventListener('click', () => setAux(true, b.dataset.tab));
  b.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const tabs = [...document.querySelectorAll('.tabs [role=tab]')];
    const i = tabs.indexOf(b) + (e.key === 'ArrowRight' ? 1 : -1);
    const nb = tabs[(i + tabs.length) % tabs.length];
    setAux(true, nb.dataset.tab);
    nb.focus();
  });
}
function renderAux() {
  if (!S.auxOpen) return;
  const t = S.detail?.thread;
  $('aux-ctx').textContent = t ? `· ${t.title}` : '';
  if (S.tab === 'runs') renderRunsTab();
  else if (S.tab === 'sessions') renderSessionsTab();
  else if (S.tab === 'claims') renderClaims();
  else renderPeopleTab();
}

// ───── 대화 목록 ─────
async function loadThreads() {
  S.threads = (await api('GET', '/api/threads')).threads;
  const r = room();
  if (r && (S.roomDirty || !S.roomDetail || S.roomDetail.thread.id !== r.id)) {
    S.roomDirty = false;
    S.roomDetail = await api('GET', `/api/threads/${r.id}`).catch(() => null);
  }
  renderList();
}
// 스레드 상태 이름(목록 배지·필터)
function stateOf(t) {
  if (t.kind === 'room') return 'room';
  if (t.deleted_at) return 'trash';
  if (t.hidden) return 'hidden';
  return t.status === 'archived' ? 'archived' : 'open';
}
const STATE_LABEL = { room: t('app.active'), open: t('app.tstate_open'), archived: t('app.tstate_archived'), hidden: t('app.tstate_hidden'), trash: t('app.tstate_trash') };
// 필터: 진행 중(열림·안 숨김) · 보관 포함 · 보관 · 숨김 · 휴지통 — 휴지통은 휴지통 필터에서만 보인다
const FILTERS = {
  open: (t) => !t.deleted_at && !t.hidden && t.status === 'open',
  all: (t) => !t.deleted_at && !t.hidden,
  archived: (t) => !t.deleted_at && !t.hidden && t.status === 'archived',
  hidden: (t) => !t.deleted_at && t.hidden,
  trash: (t) => !!t.deleted_at,
};
// 접힌 분기(브라우저에만 저장 — 화면 취향이라 서버에 안 둔다)
function collapsedSet() {
  try {
    return new Set(JSON.parse(store('bs.collapsed') || '[]'));
  } catch {
    return new Set();
  }
}
function saveCollapsed(set) {
  store('bs.collapsed', JSON.stringify([...set]));
}
function toggleCollapsed(id) {
  const c = collapsedSet();
  if (c.has(id)) c.delete(id);
  else c.add(id);
  saveCollapsed(c);
  renderList();
}
// ───── 안 본 답 N 배지 (마스터 #535) ─────
// 받는 이를 골라 보낸 대화에 그 뒤 글(답)이 생겼는데 그 대화를 화면에 띄워 받지 않았으면 왼쪽 목록에 N.
// 열어서 그 글까지 받으면 지운다. 보낸 뒤 열어 봤어도 답이 오기 전이면 그대로 기다린다. 이 브라우저에만(localStorage bs.await = {대화: 내가 보낸 seq})
function awaitMap() {
  try {
    const m = JSON.parse(store('bs.await') || '{}');
    return m && typeof m === 'object' ? m : {};
  } catch {
    return {};
  }
}
function markAwait(thread, seq) {
  const m = awaitMap();
  m[thread] = Math.max(m[thread] ?? 0, seq);
  store('bs.await', JSON.stringify(m));
}
const viewing = (id) => id === S.cur && S.mode === 'convo' && document.visibilityState !== 'hidden';
/** 지금 보는 대화가 기다리던 답까지 받았으면 기다림을 지운다 */
function clearSeenAwait() {
  const m = awaitMap();
  if (!S.cur || m[S.cur] == null || !viewing(S.cur) || S.cursor <= m[S.cur]) return false;
  delete m[S.cur];
  store('bs.await', JSON.stringify(m));
  return true;
}
function hasNew(t) {
  const s = awaitMap()[t.id];
  return s != null && (t.last_seq ?? 0) > s && !viewing(t.id);
}
const newBadge = (inner) => el('span', { class: `new-badge${inner ? ' inner' : ''}`, title: inner ? t('app.new_badge_inner_title') : t('app.new_badge_title'), 'aria-label': t('app.new_badge_aria') }, 'N');
function convItem(th, depth, tree) {
  const active = th.id === S.cur;
  const paused = th.invoke_paused ? t('app.paused_prefix') : '';
  let l2;
  if (th.kind === 'room') {
    const n = S.roomDetail?.members.filter((m) => m.kind === 'agent').length ?? 0;
    l2 = t('app.room_line', { paused, n, time: rel(th.updated_at) });
  } else {
    const parent = th.parent_thread_id ? threadById(th.parent_thread_id) : null;
    const from = parent ? t('app.forked_from', { parent: parent.kind === 'room' ? t('app.main_room') : parent.title, seq: th.fork_seq }) : t('app.standalone_thread');
    l2 = `${paused}${from} · ${rel(th.updated_at)}`;
  }
  const st = stateOf(th);
  const n = tree?.kids ?? 0;
  const a = el(
    'a',
    { href: `#${th.id}`, class: `conv-item${active ? ' active' : ''}${st !== 'open' && st !== 'room' ? ' dimmed' : ''}`, 'aria-current': active ? 'true' : null, 'data-id': th.id },
    el(
      'div',
      { class: 'l1' },
      el('span', { class: 'ttl' }, th.title),
      hasNew(th) ? newBadge(false) : tree?.kidsNew ? newBadge(true) : null,
      tree?.collapsed && n ? el('span', { class: 'kids', title: t('app.collapsed_branches', { n }) }, `+${n}`) : null,
      S.live.has(th.id)
        ? el('span', { class: 'live', title: t('app.running_names', { names: S.live.get(th.id).join(', ') }) }, S.live.get(th.id)[0] + (S.live.get(th.id).length > 1 ? ` +${S.live.get(th.id).length - 1}` : ''))
        : el('span', { class: `pill st-${st}` }, STATE_LABEL[st]),
    ),
    el('div', { class: 'l2' }, l2),
  );
  if (!tree) return a;
  const tw = n
    ? el(
        'button',
        {
          type: 'button',
          class: 'twisty',
          'aria-expanded': tree.collapsed ? 'false' : 'true',
          'aria-label': t(tree.collapsed ? 'app.branch_expand_aria' : 'app.branch_collapse_aria', { title: th.title, n }),
          onclick: () => toggleCollapsed(th.id),
        },
        tree.collapsed ? '▸' : '▾',
      )
    : el('span', { class: 'twisty-sp', 'aria-hidden': 'true' });
  return el('div', { class: `conv-row depth${Math.min(depth, 3)}` }, tw, a);
}
function renderList() {
  const q = $('search').value.trim().toLowerCase();
  const filter = FILTERS[$('thread-filter').value] ? $('thread-filter').value : 'open';
  const r = room();
  const rl = $('room-list');
  rl.replaceChildren(...(r && (!q || r.title.toLowerCase().includes(q)) ? [convItem(r, 0)] : [el('div', { class: 'empty-list' }, r ? t('app.no_search_results') : t('app.no_room_yet'))]));
  const threads = S.threads.filter((t) => t.kind !== 'room' && FILTERS[filter](t));
  const nav = $('thread-list');
  const items = [];
  let parents = 0;
  if (q) {
    for (const t of threads.filter((t) => t.title.toLowerCase().includes(q)).sort((a, b) => b.updated_at - a.updated_at)) items.push(convItem(t, 0));
  } else {
    // 트리: 방에서 갈라진 것과 부모 없는 옛 스레드(또는 부모가 이 필터에 없는 것)가 맨 위, 그 아래 재분기 — 폴더처럼 접는다
    const ids = new Set(threads.map((t) => t.id));
    const kids = new Map();
    for (const t of threads) {
      const k = t.parent_thread_id && ids.has(t.parent_thread_id) ? t.parent_thread_id : '';
      if (!kids.has(k)) kids.set(k, []);
      kids.get(k).push(t);
    }
    const coll = collapsedSet();
    const count = (id) => (kids.get(id) ?? []).reduce((n, c) => n + 1 + count(c.id), 0);
    const anyNew = (id) => (kids.get(id) ?? []).some((c) => hasNew(c) || anyNew(c.id));
    // 최근 순(마스터 #3301): 가지 안에서 가장 최근 활동(자기 + 모든 하위 스레드의 updated_at)으로 줄 세운다 — 하위가 최근이면 상위 째 위로
    const rec = new Map();
    const recent = (t) => {
      if (!rec.has(t.id)) rec.set(t.id, (kids.get(t.id) ?? []).reduce((m, c) => Math.max(m, recent(c)), t.updated_at ?? 0));
      return rec.get(t.id);
    };
    const walk = (k, depth) => {
      for (const t of (kids.get(k) ?? []).sort((a, b) => recent(b) - recent(a) || b.updated_at - a.updated_at)) {
        const n = count(t.id);
        if (n) parents++;
        const closed = n > 0 && coll.has(t.id);
        items.push(convItem(t, depth, { kids: n, collapsed: closed, kidsNew: closed && anyNew(t.id) }));
        if (!closed) walk(t.id, depth + 1);
      }
    };
    walk('', 0);
  }
  const empty = q ? t('app.no_search_results') : filter === 'open' ? t('app.no_threads_hint') : t('app.no_threads_filter', { filter: $('thread-filter').selectedOptions[0]?.textContent ?? '' });
  nav.replaceChildren(...(items.length ? items : [el('div', { class: 'empty-list' }, empty)]));
  const tb = $('tree-toggle-all');
  tb.hidden = !!q || parents === 0;
  const anyOpen = threads.some((t) => !collapsedSet().has(t.id) && threads.some((c) => c.parent_thread_id === t.id));
  tb.textContent = anyOpen ? t('app.collapse_all') : t('app.expand_all');
  tb.dataset.mode = anyOpen ? 'close' : 'open';
}
$('tree-toggle-all').addEventListener('click', () => {
  const c = collapsedSet();
  const parentsHere = S.threads.filter((t) => S.threads.some((x) => x.parent_thread_id === t.id)).map((t) => t.id);
  if ($('tree-toggle-all').dataset.mode === 'close') for (const id of parentsHere) c.add(id);
  else for (const id of parentsHere) c.delete(id);
  saveCollapsed(c);
  renderList();
});
// 검색(마스터 #3190 · 늘 보임): 메인 채팅방 + 지금 탭의 절을 거른다 — 스레드 탭은 스레드 제목, 태그 탭은 태그 이름
$('search').addEventListener('input', () => {
  renderList();
  renderTagList();
});
$('thread-filter').addEventListener('change', () => {
  store('bs.filter', $('thread-filter').value);
  renderList();
});
{
  const f = store('bs.filter');
  if (f && FILTERS[f]) $('thread-filter').value = f;
}
// 대화 목록 탭(마스터 #2935 · #3190) — 검색·메인 채팅방은 위에 고정이고, 그 아래 태그·스레드 절 중 하나만 보인다. 마지막 탭은 이 브라우저에 기억
// 처음은 스레드 · 옛 «메인» 탭(room)을 기억하고 있으면 스레드로 읽는다
const SIDE_TABS = ['tags', 'threads'];
function setSideTab(tab, { save = true } = {}) {
  if (!SIDE_TABS.includes(tab)) tab = 'threads';
  $('sidebar').dataset.sideTab = tab;
  for (const b of document.querySelectorAll('#side-tabs .side-tab')) {
    const on = b.dataset.sideTab === tab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  }
  if (save) store('bs.side-tab', tab);
}
$('side-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.side-tab');
  if (b) setSideTab(b.dataset.sideTab);
});
$('side-tabs').addEventListener('keydown', (e) => {
  const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (!d) return;
  const i = SIDE_TABS.indexOf($('sidebar').dataset.sideTab);
  const next = SIDE_TABS[(i + d + SIDE_TABS.length) % SIDE_TABS.length];
  setSideTab(next);
  document.getElementById(`side-tab-${next}`)?.focus();
  e.preventDefault();
});
setSideTab(store('bs.side-tab') ?? 'threads', { save: false });
function focusList() {
  const a = document.querySelector('.conv-item.active') ?? document.querySelector('.conv-item');
  if (a) a.focus();
  else $('search').focus();
}

// ───── 대화 열기 ─────
/** 마지막으로 화면에 올린 주소의 # — popstate 가 주소를 바꾸는 뒤로가기인지(→ hashchange 가 뒤따른다) 같은 주소 안인지 가른다 */
let lastHash = location.hash;
window.addEventListener('hashchange', () => {
  const st = popPending;
  popPending = null;
  const done = route();
  if (st) Promise.resolve(done).then(() => restorePos(st), () => {});
});

/** 주소 → 화면. 대화(#th_…) · 실행 목록(#runs?…) · 실행 상세(#run/<id>) · 취소 결과(#run/<id>/cancel) */
function parseHash() {
  const h = location.hash.slice(1);
  if (h === 'runs' || h.startsWith('runs?')) return { page: 'runs', q: new URLSearchParams(h.slice(5)) };
  for (const pg of ['audit', 'agents', 'members', 'modules', 'questions']) if (h === pg || h.startsWith(`${pg}?`)) return { page: pg, q: new URLSearchParams(h.slice(pg.length + 1)) };
  const m = /^run\/([^/?]+)(\/cancel)?$/.exec(h);
  if (m) return { page: m[2] ? 'cancel' : 'run', id: decodeURIComponent(m[1]) };
  const tg = /^tag\/([^/?]+)$/.exec(h);
  if (tg) return { page: 'tag', id: decodeURIComponent(tg[1]) };
  return { page: 'convo', id: h };
}
/** 화면 전환: 'convo' 는 대화 목록·대화·보조 패널, 그 밖은 한 장짜리 화면(실행·감사·연결·멤버 권한)이 그 자리를 쓴다 */
function setMode(mode) {
  S.mode = mode;
  if (mode !== 'tag') S.tagShown = null;
  const page = mode !== 'convo';
  for (const x of [$('app-view'), document.body]) {
    x.classList.toggle('mode-page', page);
    x.classList.toggle('mode-runs', mode === 'runs');
    x.classList.toggle('mode-tag', mode === 'tag'); // 태그 방은 사이드바(채팅방·태그 절)를 남긴다(마스터 #1700)
  }
  if (mode === 'tag') setSideTab('tags', { save: false }); // 태그 방에 들어가면 태그 탭(#2935)
  $('runs-page').hidden = mode !== 'runs';
  $('audit-page').hidden = mode !== 'audit';
  $('agents-page').hidden = mode !== 'agents';
  $('members-page').hidden = mode !== 'members';
  $('modules-page').hidden = mode !== 'modules';
  $('questions-page').hidden = mode !== 'questions';
  $('tag-page').hidden = mode !== 'tag';
  if (mode !== 'tag') S.tagCur = null;
  if (page) setDrawer(false);
  if (mode !== 'convo') $('q-dock').hidden = true;
  else if (QD.all.length) renderQDock();
  syncMenu();
  syncToBottom();
}
async function route() {
  lastHash = location.hash;
  const r = parseHash();
  if (r.page === 'convo') {
    const was = S.mode;
    setMode('convo');
    if (was !== 'convo' && r.id && r.id === S.cur && S.detail) {
      // 실행 화면에서 같은 대화로 돌아오면 다시 읽지 않고 실행 상태만 새로
      loadRuns().catch(() => {});
      return;
    }
    return openThread(r.id);
  }
  if (r.page === 'tag') {
    setMode('tag');
    return showTag(r.id);
  }
  if (r.page === 'questions') {
    setMode('questions');
    return showQuestions(r.q);
  }
  if (r.page === 'modules') {
    setMode('modules');
    return showModules();
  }
  if (r.page === 'audit' || r.page === 'agents' || r.page === 'members') {
    setMode(r.page);
    if (r.page === 'audit') return showAudit(r.q);
    if (r.page === 'agents') return showAgents();
    return showMembers(r.q);
  }
  setMode('runs');
  if (r.page === 'runs') return showRuns(r.q);
  if (r.page === 'run') return showRun(r.id);
  return showCancelResult(r.id);
}

async function openThread(id) {
  if (!id) {
    const r = room();
    const last = store('bs.cur');
    id = last && threadById(last) ? last : r?.id;
    if (!id) {
      $('thread').hidden = true;
      $('empty').hidden = false;
      $('empty').textContent = t('app.no_main_room');
      return;
    }
    history.replaceState(null, '', `#${id}`);
    lastHash = location.hash;
  }
  setDrawer(false);
  S.cur = id;
  store('bs.cur', id);
  // 스레드가 열리면(링크·분기 등) 스레드 탭으로 — 목록에 지금 대화가 보이게 · 기억한 탭은 안 바꾼다(#2935 · #3190 메인 탭이 없어져 태그 탭에서도)
  if ($('sidebar').dataset.sideTab !== 'threads' && threadById(id) && threadById(id).kind !== 'room') setSideTab('threads', { save: false });
  syncMdToggle();
  S.messages = [];
  S.seen = new Set();
  S.cursor = 0;
  S.hasOlder = false;
  S.olderLoading = null;
  S.opened = null;
  runLineSig = new WeakMap();
  S.runs = [];
  S.deliveries = [];
  S.detail = null;
  modCall('onThreadOpen', id); // 모듈이 앞 대화의 제 상태를 비운다(대면 라운드 등)
  clearReply();
  QD.all = [];
  QD.list = [];
  renderQDock(); // 앞 대화의 질문창을 걷는다(questions.js)
  $('messages').replaceChildren();
  $('empty').hidden = true;
  $('thread').hidden = false;
  $('empty-thread').hidden = true;
  setBanner(null);
  renderList();
  try {
    await Promise.all([loadDetail(), loadContext(), fetchNew(), loadRuns()]);
    if (S.detail) renderRecipients(); // 글을 다 읽은 뒤 «직전 대화 상대»를 다시 고른다(상세가 글보다 먼저 올 수 있다) — 모듈이 받는 이 칸을 쥐면 그것(대면)
    syncEmpty();
    loadQDock().catch(() => {}); // 이 대화의 열린 질문(마스터 #1874)
    applyPendingCont(); // «#B 스레드로 이어 가기»(#1937)
    const th = S.detail.thread;
    announce(t('app.thread_opened', { kind: kindLabel(th), title: th.title, path: pathOf(th) }));
    renderList();
  } catch (err) {
    if (id !== S.cur) return;
    S.detail = null;
    $('messages').replaceChildren(
      el(
        'div',
        { class: 'empty-thread' },
        el('p', {}, el('b', {}, t('app.cannot_open_dot'))),
        el('p', { class: 'muted small' }, err.status === 404 ? t('app.cannot_open_404') : t('app.error_msg', { msg: err.message })),
        room() && room().id !== id ? el('button', { type: 'button', class: 'primary', onclick: () => (location.hash = room().id) }, t('app.to_main_room')) : null,
      ),
    );
    $('c-target').textContent = t('app.unopenable');
    syncSendable();
    announce(t('app.cannot_open'));
  }
}

async function loadDetail() {
  const th = S.cur;
  const d = await api('GET', `/api/threads/${th}`);
  if (th !== S.cur) return;
  S.detail = d;
  if (d.thread.kind === 'room') S.roomDetail = d;
  const i = S.threads.findIndex((t) => t.id === d.thread.id);
  if (i >= 0) S.threads[i] = { ...S.threads[i], ...d.thread };
  renderHead();
  modCall('onDetail', d); // 모듈이 상세를 본다(대면이면 세 열 · src/modules/face/ui/face.js)
  renderRunLines(); // 보류된 요청 줄(request_holds)은 상세에서 온다
  renderComposerTarget();
  renderRecipients();
  syncSendable();
  renderAux();
}

function renderHead() {
  const d = S.detail;
  if (!d) return;
  const th = d.thread;
  $('t-kind').textContent = kindLabel(th);
  $('t-kind').className = `pill ${th.kind === 'room' ? 'room' : ''}`;
  $('t-title').textContent = th.title;
  const pin = pinnedTag();
  const pb = $('t-pin');
  pb.hidden = !pin;
  if (pin) {
    pb.textContent = t('app.pin_badge', { name: pin.name });
    pb.title = t('app.pin_badge_title', { name: pin.name });
    pb.href = tagHref(pin.id);
  }
  renderStateMenu(th);
  renderTagPick();
  refillContinue();
  $('t-audit').href = `#audit?thread=${encodeURIComponent(th.id)}&since=`;
  $('people-perm').href = `#members?thread=${encodeURIComponent(th.id)}`;
  const parent = th.parent_thread_id ? threadById(th.parent_thread_id) : null;
  if (th.kind === 'room') $('t-path').textContent = t('app.room_path');
  else if (parent) {
    const fp = [...S.context, ...S.messages].find((m) => m.seq === th.fork_seq);
    $('t-path').textContent = `${t('app.branched_from', { parent: parent.kind === 'room' ? t('app.main_chat') : parent.title, seq: th.fork_seq })}${fp ? t('app.branch_point_suffix', { time: fmtTime(fp.created_at), author: pname(fp.author_id) }) : ''}`;
  } else $('t-path').textContent = t('app.orphan_thread');
  // 합치기(#706): 하위 스레드면 머리에 «⤴ 상위로 합치기 (안 합친 글 N)» · 지난 합침은 경로 줄 끝에
  const mb = $('t-merge');
  mb.hidden = !(S.modules?.has('merge') && S.me?.is_master && parent && th.kind !== 'room');
  if (!mb.hidden) {
    const n = d.unmerged ?? 0;
    mb.textContent = n ? t('app.merge_up_n', { n }) : t('app.merge_up_btn');
    mb.disabled = !n;
    mb.title = n ? t('app.merge_up_title', { n, parent: parent.kind === 'room' ? t('app.main_room') : parent.title }) : t('app.no_new_since_merge');
    const ms = d.merges ?? [];
    if (ms.length) $('t-path').textContent += t('app.merged_up_suffix', { n: ms.length, seq: ms[ms.length - 1].to_seq });
  }
  renderSummary();
}
$('t-merge').addEventListener('click', async () => {
  const d = S.detail;
  const parent = d?.thread.parent_thread_id ? threadById(d.thread.parent_thread_id) : null;
  if (!parent || !d.unmerged) return;
  const where = parent.kind === 'room' ? t('app.main_room') : `«${parent.title}»`;
  const again = (d.merges ?? []).length ? t('app.merge_again') : '';
  if (!(await ask({ title: t('app.merge_up'), text: t('app.merge_up_text', { n: d.unmerged, where, again }), ok: t('app.merge') }))) return;
  try {
    const r = await api('POST', `/api/threads/${d.thread.id}/merge`);
    announce(t('app.merged_done', { title: r.parent.title }));
    location.hash = r.parent.id;
  } catch (e) {
    notify(t('app.merge_failed'), e.message);
  }
});
function renderSummary() {
  const d = S.detail;
  if (!d) return;
  const agents = d.members.filter((m) => m.kind === 'agent');
  const active = S.runs.filter((r) => r.state === 'queued' || r.state === 'running').length;
  const waiting = S.deliveries.filter((x) => (x.status === 'pending' || x.status === 'leased') && !S.runs.some((r) => r.trigger_seq === x.message_seq && r.agent_id === x.recipient_id)).length;
  const unknown = S.runs.filter((r) => r.state === 'unknown').length;
  const gens = d.sessions.filter((s) => s.status === 'active').map((s) => `${pname(s.agent_id)} ${t('app.gen_n', { n: s.generation })}${s.metrics?.ctx_tokens ? ` · ${ctxK(s.metrics.ctx_tokens)}` : ''}`);
  const th = d.thread;
  $('t-summary').replaceChildren(
    el('span', {}, t('app.sum_targets'), el('b', {}, agents.length ? agents.map((a) => a.name).join(', ') : t('app.no_agents'))),
    el('span', {}, t('app.sum_current'), el('b', {}, pathOf(th))),
    el('span', {}, t('app.sum_runs'), el('b', {}, t('app.in_progress_n', { n: active + waiting })), unknown ? el('span', { class: 'alertish' }, t('app.unknown_n_suffix', { n: unknown })) : null),
    el('span', {}, t('app.sum_gens'), el('b', {}, gens.length ? gens.join(', ') : t('app.none_yet'))),
    ...(th.invoke_paused ? [el('span', { class: 'alertish' }, t('app.paused_badge'))] : []),
  );
  // 머리에는 손이 필요한 경고만 남긴다(새 호출 금지 · 미확인 실행 · 보류된 요청) — 나머지 정보는 보조 패널(#325)
  const held = openHolds().length;
  const alerts = [
    ...(th.invoke_paused ? [el('span', { class: 'alertish' }, t('app.paused_badge'))] : []),
    ...(unknown ? [el('span', { class: 'alertish' }, t('app.unknown_runs_alert', { n: unknown }))] : []),
    ...(held
      ? [el('button', { type: 'button', class: 'alertish linkish', id: 't-holds', title: t('app.holds_alert_title'), onclick: () => setAux(true, 'runs') }, t('app.holds_alert', { n: held }))]
      : []),
  ];
  $('t-alert').replaceChildren(...alerts);
  $('t-alert').hidden = !alerts.length;
}
function renderComposerTarget() {
  const t = S.detail?.thread;
  if (!t) return;
  $('c-target').replaceChildren(el('span', { class: `pill ${t.kind === 'room' ? 'room' : ''}` }, kindLabel(t)), el('span', { class: 'path' }, pathOf(t)));
}

// ───── 수신 칩 ─────
function renderRecipients() {
  const d = S.detail;
  // 모듈이 받는 이 칸을 쥐면 칩 대신 그것(대면 모드: 받는 이는 서버가 정한다 — 한 줄)
  const own = modFirst('recipients', d);
  if (own) return $('recipients').replaceChildren(...own);
  const agents = d.members.filter((m) => m.kind === 'agent' && m.can_read);
  const box = $('recipients');
  // 기본 수신 대상(마스터 #1535 «직전에 대화한 상대» · «수신 대상은 항상 켜 둔다»): 이 화면에서 칩을 만졌으면 그것 →
  // 이 대화에서 내가 마지막으로 누군가에게 보낸 글의 수신자(메모 글은 건너뜀) → 마지막으로 말한 에이전트 →
  // 대화에 정해 둔 기본 수신자 → 에이전트가 하나뿐이면 그 에이전트 → 대표 에이전트(태그 등록부 · 마스터가 정함)
  const ids = new Set(agents.map((a) => a.participant_id));
  const sole = d.members.filter((m) => m.kind === 'agent').length === 1 && agents.length === 1 ? agents[0].participant_id : null;
  const kept = S.rcptPick?.thread === d.thread.id ? S.rcptPick : null;
  const fallback = [d.thread.default_recipient, sole, S.defaultAgent].find((x) => x && ids.has(x));
  const pickSet = new Set(kept ? kept.to : lastPartners(ids) ?? (fallback ? [fallback] : []));
  const chip = (value, label, checked, { key, ...extra } = {}) => {
    const input = el('input', { type: 'checkbox', value, checked, ...extra });
    const about = extra['data-agent'] ? cardTip(value) : '';
    const tip = [about, key ? t('app.shortcut', { key }) : ''].filter(Boolean).join('\n');
    const c = el('label', { class: `chip${checked ? ' on' : ''}`, title: tip || null }, input, label);
    input.addEventListener('change', () => onChip(input));
    return c;
  };
  box.replaceChildren(
    el('span', { class: 'lbl' }, t('app.recipients')),
    ...(agents.length
      ? [
          // «메모» = 명시적으로 아무에게도 안 보냄(마스터 #271) — 에이전트를 고르면 꺼지고, 메모를 켜면 에이전트가 다 꺼진다
          chip('*memo', t('app.memo'), !!kept?.memo, { 'data-memo': '1', title: t('app.memo_title') }),
          chip('*all', t('app.all'), !kept?.memo && agents.filter((a) => !S.onCallOnly?.has(a.participant_id)).length > 0 && agents.filter((a) => !S.onCallOnly?.has(a.participant_id)).every((a) => pickSet.has(a.participant_id)), { 'data-all': '1', title: t('app.all_title'), key: 'Alt+0' }),
          ...agents.map((a, i) => chip(a.participant_id, a.name, !kept?.memo && pickSet.has(a.participant_id), { 'data-agent': '1', ...(i < 9 ? { key: `Alt+${i + 1}` } : {}), ...(S.onCallOnly?.has(a.participant_id) ? { 'data-oncall': '1' } : {}) })),
        ]
      : [el('span', { class: 'small faint' }, t('app.no_member_agents_saved'))]),
    el('span', { class: 'small faint', id: 'rcpt-note' }),
  );
  applyPrefillTo();
  syncChips();
}
// 주소로 고른 수신 대상(?to=)은 사람이 칩을 만지거나 보낼 때까지 남는다 — 채운 뒤 실시간 연결이 붙으며 칩을 다시 그려도 지워지지 않게(마스터 #323)
/** 이 대화의 «직전 대화 상대» — 내가 마지막으로 보낸 글(수신자 있는 것)의 수신자, 없으면 마지막으로 말한 에이전트. 고를 수 있는 칩만 · 없으면 null */
function lastPartners(ids) {
  const ms = S.messages ?? [];
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    if (!S.me || m.author_id !== S.me.id || !m.recipients?.length) continue;
    const to = m.recipients.filter((x) => ids.has(x));
    if (to.length) return to;
  }
  for (let i = ms.length - 1; i >= 0; i--) if (ids.has(ms[i].author_id)) return [ms[i].author_id];
  return null;
}
function applyPrefillTo() {
  const p = S.prefillTo;
  if (!p || p.thread !== S.cur) return;
  const chips = [...$('recipients').querySelectorAll('input[data-agent]')];
  if (!chips.some((i) => p.to.includes(i.value))) return;
  for (const i of chips) i.checked = p.to.includes(i.value);
  const all = $('recipients').querySelector('input[data-all]');
  if (all) all.checked = false;
  const memo = $('recipients').querySelector('input[data-memo]');
  if (memo) memo.checked = false;
}
function onChip(input) {
  chipToggle(input);
  S.rcptPick = { thread: S.cur, to: selectedRecipients(), memo: memoChosen() }; // 사람이 고른 것 — 다시 그려도 지킨다
}
function chipToggle(input) {
  S.prefillTo = null;
  const all = $('recipients').querySelector('input[data-all]');
  const memo = $('recipients').querySelector('input[data-memo]');
  const each = [...$('recipients').querySelectorAll('input[data-agent]')];
  // 메모와 에이전트는 함께 켜지지 않는다
  if (input === memo) {
    if (memo.checked) {
      for (const i of each) i.checked = false;
      if (all) all.checked = false;
    }
    syncChips();
    return;
  }
  if (memo && input.checked) memo.checked = false;
  // «전체»는 이름을 골라야만 부르는 에이전트(사서 등 · on_call_only)를 건드리지 않는다
  const group = each.filter((i) => !i.dataset.oncall);
  if (input === all) for (const i of group) i.checked = all.checked;
  else if (all) all.checked = group.length > 0 && group.every((i) => i.checked);
  syncChips();
}
function selectedRecipients() {
  return [...$('recipients').querySelectorAll('input[data-agent]:checked')].map((i) => i.value);
}
/** «메모»가 켜졌나 — 명시적으로 아무에게도 안 보냄 */
function memoChosen() {
  return !!$('recipients').querySelector('input[data-memo]:checked');
}
function syncChips() {
  for (const i of $('recipients').querySelectorAll('input')) i.parentElement.classList.toggle('on', i.checked);
  renderReplyInfo();
  const n = selectedRecipients().length;
  const b = $('budget');
  // «전체»가 예산보다 많으면 예산을 수신자 수로 올린다(서버는 수신자 > 예산이면 거절) — 보이게 바꾼다
  if (n > Number(b.value)) b.value = String(Math.min(n, Number(b.max)));
  const note = $('rcpt-note');
  if (note) {
    note.classList.remove('rcpt-warn');
    const hasAgents = !!$('recipients').querySelector('input[data-agent]');
    note.textContent = n ? t('app.calling_n', { n }) : memoChosen() || !hasAgents ? t('app.calling_none') : t('app.pick_recipient');
  }
  syncMore();
}
function syncMore() {
  const sk = $('source-kind');
  const parts = [t('app.more_source', { kind: sk.options[sk.selectedIndex].text })];
  if (selectedRecipients().length) parts.push(t('app.more_budget', { n: $('budget').value }));
  $('more-sum').textContent = parts.join(' · ');
}
$('source-kind').addEventListener('change', syncMore);
$('budget').addEventListener('input', syncMore);

// ───── 첨부: 고르기 · 끌어다 놓기 · 붙여넣기 → 보낼 때 먼저 올리고(업로드) 메시지에 묶는다 ─────
S.attach = []; // {file, url(그림 미리보기 objectURL)}
function addFiles(files) {
  const list = [...(files ?? [])];
  const skipped = [];
  for (const f of list) {
    if (S.attach.length >= ATT_MAX) {
      skipped.push(t('app.att_skip_count', { name: f.name, max: ATT_MAX }));
      continue;
    }
    if (f.size === 0) skipped.push(t('app.att_skip_empty', { name: f.name }));
    else if (f.size > ATT_MAX_BYTES) skipped.push(t('app.att_skip_size', { name: f.name, size: fmtSize(f.size) }));
    else S.attach.push({ file: f, url: /^image\/(png|jpeg|gif|webp)$/.test(f.type) && URL.createObjectURL ? URL.createObjectURL(f) : null });
  }
  if (skipped.length) notify(t('app.att_skipped'), skipped.join(', '));
  renderAttach();
}
function removeAttach(x) {
  if (x.url) URL.revokeObjectURL(x.url);
  S.attach = S.attach.filter((y) => y !== x);
  renderAttach();
}
function renderAttach() {
  const box = $('att-list');
  box.hidden = !S.attach.length;
  box.replaceChildren(
    ...S.attach.map((x) =>
      el(
        'span',
        { class: 'att-chip', title: x.file.name },
        x.url ? el('img', { class: 'att-thumb', src: x.url, alt: '' }) : el('span', { 'aria-hidden': 'true' }, '📄'),
        el('span', { class: 'att-name' }, x.file.name),
        el('span', { class: 'faint' }, fmtSize(x.file.size)),
        el('button', { type: 'button', class: 'att-x', 'aria-label': t('app.att_remove', { name: x.file.name }), onclick: () => removeAttach(x) }, '✕'),
      ),
    ),
  );
}
$('attach-btn').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', () => {
  addFiles($('file').files);
  $('file').value = '';
});
$('composer').addEventListener('dragover', (e) => {
  if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
  e.preventDefault();
  $('composer').classList.add('dragover');
});
$('composer').addEventListener('dragleave', (e) => {
  if (!$('composer').contains(e.relatedTarget)) $('composer').classList.remove('dragover');
});
$('composer').addEventListener('drop', (e) => {
  $('composer').classList.remove('dragover');
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  addFiles(e.dataTransfer.files);
});
/** 지역 시각 YYYYMMDD-HHMMSS */
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
$('body').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.length) return; // 글자 붙여넣기는 그대로
  e.preventDefault();
  // 캡처 붙여넣기는 이름이 늘 image.png — 시각을 붙여 가른다
  addFiles(files.map((f) => (f.name === 'image.png' ? new File([f], t('app.paste_filename', { stamp: stamp() }), { type: f.type }) : f)));
});

function syncSendable() {
  const blocked = auxOverlays() && S.auxOpen; // 패널이 대화를 덮는 폭: 패널을 닫은 뒤에만 전송
  const ok = !!S.detail && S.detail.thread.status === 'open' && !S.detail.thread.deleted_at;
  $('send-btn').disabled = blocked || !ok;
  $('fork-btn').disabled = !S.detail;
  $('send-hint').hidden = !blocked;
}

async function loadContext() {
  const th = S.cur;
  const ctx = (await api('GET', `/api/threads/${th}/context`)).messages;
  if (th !== S.cur) return;
  S.context = ctx;
  $('context-box').hidden = S.context.length === 0;
  $('context-count').textContent = String(S.context.length);
  $('context').replaceChildren(...S.context.map((m) => msgEl(m, true)));
  $('context-box').open = false; // 대화를 바꾸면 접힌 채로(마스터 #3150 — 눌러야 나온다)
}

// ───── 메시지 ─────
function insertMsg(m) {
  if (S.seen.has(m.seq)) return false;
  S.seen.add(m.seq);
  const node = msgEl(m, false);
  const i = S.messages.findIndex((x) => x.seq > m.seq);
  if (i === -1) {
    S.messages.push(m);
    $('messages').append(node);
  } else {
    const nextEl = $(`m${S.messages[i].seq}`);
    S.messages.splice(i, 0, m);
    $('messages').insertBefore(node, nextEl);
  }
  retireSteps(m);
  return true;
}
/** 새 단계 카드가 들어오면 같은 에이전트의 앞 카드에 남은 «완료» 단추를 «새 카드로 넘어감»으로 바꾼다(#3138) */
function retireSteps(m) {
  if (!hasSteps(m.body)) return;
  for (const x of S.messages) {
    if (x.seq >= m.seq || x.author_id !== m.author_id) continue;
    for (const row of $(`m${x.seq}`)?.querySelectorAll('.steps-actions') ?? []) {
      if (row.querySelector('button')) row.replaceChildren(el('span', { class: 'steps-done muted' }, t('app.steps_superseded', { seq: m.seq })));
    }
  }
}
// ───── 원문 → 답 묶어 보이기(마스터 #2039) ─────
// 지시를 잇달아 보내도 «원문1 > 원문1의 답 > 원문2 > 원문2의 답»으로 보이게, 에이전트 글이 이 화면에 있는 글에 답장(reply_to_seq)이면
// 그 글 묶음 끝으로 옮겨 그린다. 사람(마스터) 글은 늘 시간 순서 자리에 둔다 — 대화 흐름의 뼈대. 저장 순서·번호는 그대로이고 화면 순서만 바꾼다.
/** 화면에 그릴 순서 — list 는 seq 순 */
function displayOrder(list) {
  const bySeq = new Map(list.map((m) => [m.seq, m]));
  const kids = new Map();
  const roots = [];
  for (const m of list) {
    const p = m.reply_to_seq != null && m.reply_to_seq < m.seq && isAgent(m.author_id) ? bySeq.get(m.reply_to_seq) : null;
    if (p) {
      if (!kids.has(p.seq)) kids.set(p.seq, []);
      kids.get(p.seq).push(m);
    } else roots.push(m);
  }
  const out = [];
  const walk = (m) => {
    out.push(m);
    for (const k of kids.get(m.seq) ?? []) walk(k);
  };
  for (const r of roots) walk(r);
  return out;
}
/** DOM 의 글 순서를 displayOrder 에 맞춘다(이미 맞는 글은 안 건드림) · 끝이 아닌 자리에 들어간 새 글 seq 들을 돌려준다 */
function arrangeMsgs(fresh) {
  const box = $('messages');
  const nextMsg = (n) => {
    let x = n?.nextElementSibling ?? null;
    while (x && !x.classList.contains('msg')) x = x.nextElementSibling;
    return x;
  };
  let at = box.querySelector(':scope > .msg');
  const order = displayOrder(S.messages);
  for (const m of order) {
    const n = document.getElementById(`m${m.seq}`);
    if (!n || n.parentNode !== box) continue;
    if (n === at) at = nextMsg(at);
    else box.insertBefore(n, at);
  }
  if (!fresh?.size) return [];
  const tail = order.at(-1)?.seq;
  return order.filter((m) => fresh.has(m.seq) && m.seq !== tail && m.reply_to_seq != null && isAgent(m.author_id) && order.indexOf(m) < order.length - 1).map((m) => m.seq);
}
/** 위쪽 묶음에 들어간 새 답 알림 — 누르면 그 글로 간다(바닥에 있는 사람은 위에 들어온 답을 못 보므로) */
function notePlaced(seqs) {
  let b = $('placed-note');
  if (!seqs.length) return;
  const seq = seqs.at(-1);
  const m = S.messages.find((x) => x.seq === seq);
  if (!b) {
    b = el('button', { type: 'button', id: 'placed-note', class: 'placed-note' });
    b.addEventListener('click', () => {
      b.hidden = true;
      if (b.dataset.seq) goSeq(Number(b.dataset.seq));
    });
    $('to-bottom').before(b);
  }
  b.dataset.seq = String(seq);
  b.textContent = t('app.placed_note', { seq, to: m?.reply_to_seq ?? '' });
  b.hidden = false;
  clearTimeout(b._t);
  b._t = setTimeout(() => (b.hidden = true), 20000);
}
function syncEmpty() {
  const empty = S.messages.length === 0 && !!S.detail;
  $('empty-thread').hidden = !empty;
}
// ───── 옛 글 이어 받기(마스터 #1732 «대화기록이 너무 많이 쌓여서 느려짐»): 방을 열면 최근 PAGE 개만 그리고, 위로 굴려 꼭대기 근처에 오면 그 앞 PAGE 개를 붙인다 ─────
const PAGE = 100;
const OLDER_GAP = 600; // 꼭대기에서 이만큼(px) 안이면 미리 받는다
/** 목록 맨 위 «이전 글 더 보기» 줄 — 옛 글이 서버에 더 있을 때만 */
function syncOlder() {
  const box = $('messages');
  let bar = $('older-bar');
  if (!S.hasOlder) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = el('div', { id: 'older-bar', class: 'older-bar' }, el('button', { type: 'button', class: 'link', onclick: () => loadOlder().catch(() => {}) }, t('app.load_older')));
  }
  if (box.firstChild !== bar) box.prepend(bar);
  bar.classList.toggle('busy', !!S.olderLoading);
  bar.firstChild.disabled = !!S.olderLoading;
  bar.firstChild.textContent = S.olderLoading ? t('app.loading_older') : t('app.load_older');
}
/** 지금 화면 맨 위 글 — 앞에 글을 붙인 뒤 같은 글을 같은 자리에 두려고(브라우저의 스크롤 고정에 기대지 않는다) */
function topAnchor() {
  const sc = $('messages');
  const top = sc.getBoundingClientRect().top;
  for (const e of sc.children) {
    if (!e.classList.contains('msg')) continue;
    const b = e.getBoundingClientRect();
    if (b.bottom > top + 1) return { e, off: b.top - top };
  }
  return null;
}
/** before = 지금 가장 옛 글 · limit 개를 더 받아 앞에 붙인다 · 받은 수 */
function loadOlder(limit = PAGE) {
  if (S.olderLoading) return S.olderLoading;
  if (!S.hasOlder || !S.messages.length) return Promise.resolve(0);
  const th = S.cur;
  const before = S.messages[0].seq;
  S.olderLoading = (async () => {
    const r = await api('GET', `/api/threads/${th}/messages?before=${before}&limit=${Math.min(500, Math.max(1, limit))}`);
    if (th !== S.cur || S.messages[0]?.seq !== before) return 0; // 그새 대화가 바뀌었거나 다시 읽혔다
    const fresh = r.messages.filter((m) => !S.seen.has(m.seq));
    const anchor = topAnchor();
    const sc = $('messages');
    const nodes = fresh.map((m) => (S.seen.add(m.seq), msgEl(m, false)));
    S.messages = [...fresh, ...S.messages];
    S.hasOlder = r.has_more;
    const bar = $('older-bar');
    if (bar) bar.after(...nodes);
    else sc.prepend(...nodes);
    for (const m of fresh) retireSteps(m);
    arrangeMsgs();
    renderRunLines();
    if (anchor) sc.scrollTop += anchor.e.getBoundingClientRect().top - sc.getBoundingClientRect().top - anchor.off;
    return fresh.length;
  })().finally(() => {
    if (th === S.cur) {
      S.olderLoading = null;
      syncOlder();
    }
  });
  syncOlder();
  return S.olderLoading;
}
/** seq 글이 이 대화에 있으면 그 글까지 옛 글을 받는다(링크 이동·자리 되살림 · 마스터 #1732) — 첫 읽기를 기다린 뒤 */
async function ensureSeq(seq) {
  const th = S.cur;
  const end = Date.now() + 6000;
  while (S.opened !== th && th === S.cur && Date.now() < end) await new Promise((ok) => setTimeout(ok, 40));
  while (th === S.cur && S.hasOlder && !S.seen.has(seq) && S.messages.length && S.messages[0].seq > seq) {
    const before = S.messages[0].seq;
    // 사이 글 수는 seq 차이보다 적다(seq 는 대화 전체에 걸친 번호) — 한 번에 넉넉히
    await loadOlder(Math.min(500, before - seq + 20));
    if (S.messages[0]?.seq === before) break; // 안 늘었다(실패·경합)
  }
  return S.seen.has(seq);
}
/** 화면에 안 불러온 옛 글까지 — 그리지 않고 받기만(스레드 만들기 후보 · 대면 모드 등) */
async function olderHistory() {
  const th = S.cur;
  const upto = S.messages[0]?.seq ?? Infinity;
  const all = [];
  let after = 0;
  for (;;) {
    const r = await api('GET', `/api/threads/${th}/messages?after=${after}&limit=500`);
    all.push(...r.messages.filter((m) => m.seq < upto));
    if (!r.has_more || !r.messages.length || r.next_cursor >= upto) break;
    after = r.next_cursor;
  }
  return all;
}
$('messages').addEventListener(
  'scroll',
  () => {
    if (S.hasOlder && !S.olderLoading && S.mode === 'convo' && $('messages').scrollTop < OLDER_GAP) loadOlder().catch(() => {});
  },
  { passive: true },
);
$('first-msg-btn').addEventListener('click', () => $('body').focus());

/** 커서 이후만 가져온다. 재접속·알림 모두 이 한 길로. onPage(받은 수, 커서) 는 복구 진행률용 */
let fetching = null;
let fetchingThread = null;
let fetchAgain = false;
async function fetchNew(onPage) {
  if (!S.cur) return;
  if (fetching && fetchingThread === S.cur) {
    fetchAgain = true; // 도중에 온 알림을 놓치지 않게 한 번 더
    return fetching;
  }
  const th = S.cur;
  fetchingThread = th;
  let added = 0;
  const before = new Set(S.seen);
  fetching = (async () => {
    for (;;) {
      // 처음 읽기(아무것도 안 그린 대화)는 맨 끝 PAGE 개만 — 옛 글은 위로 굴리면 loadOlder 가 받는다(마스터 #1732)
      const first = S.cursor === 0 && S.messages.length === 0;
      const r = await api('GET', first ? `/api/threads/${th}/messages?tail=1&limit=${PAGE}` : `/api/threads/${th}/messages?after=${S.cursor}&limit=200`);
      if (th !== S.cur) return;
      if (first) {
        S.hasOlder = r.has_more;
        $('messages').append(...r.messages.filter((m) => !S.seen.has(m.seq)).map((m) => (S.seen.add(m.seq), S.messages.push(m), added++, msgEl(m, false))));
        for (const m of S.messages) retireSteps(m); // 한꺼번에 그릴 때는 뒤 글이 아직 S.messages 에 없다
      } else for (const m of r.messages) if (insertMsg(m)) added++;
      S.cursor = Math.max(S.cursor, r.next_cursor);
      if (onPage) onPage(added, S.cursor, !first && r.has_more);
      if (first || !r.has_more) break;
    }
    S.lastSync = Date.now();
    S.opened = th;
    syncOlder();
  })().finally(() => {
    fetching = null;
    if (fetchAgain && th === S.cur) {
      fetchAgain = false;
      fetchNew();
    }
  });
  const atBottom = nearBottom();
  await fetching;
  if (th !== S.cur) return added;
  if (clearSeenAwait()) renderList();
  const placed = added ? arrangeMsgs(new Set(before.size ? [...S.seen].filter((q) => !before.has(q)) : [])) : [];
  settleOutbox();
  syncEmpty();
  renderRunLines();
  if (S.detail) renderHead();
  if (added) modCall('onMessages');
  if (atBottom || added) scrollBottom();
  if (placed.length) notePlaced(placed);
  if (S.auxOpen && S.tab === 'people') renderPeopleTab();
  return added;
}
function nearBottom() {
  const m = $('messages');
  return m.scrollHeight - m.scrollTop - m.clientHeight < 80;
}
function scrollBottom() {
  const m = $('messages');
  m.scrollTop = m.scrollHeight;
  syncToBottom();
}
// ───── 가장 아래로(마스터 #1700): 지금 보이는 스크롤 칸(대화 #messages · 태그 방 #tag-page)이 바닥에서 멀면 우하단에 뜬다 ─────
const TO_BOTTOM_GAP = 240; // 바닥에서 이만큼(px) 넘게 떨어지면 띄운다
function bottomScroller() {
  if (S.mode === 'convo') return $('messages');
  if (S.mode === 'tag') return $('tag-page');
  return null;
}
function syncToBottom() {
  const b = $('to-bottom');
  if (!b) return;
  const sc = bottomScroller();
  const far = !!sc && sc.offsetParent !== null && sc.scrollHeight - sc.scrollTop - sc.clientHeight > TO_BOTTOM_GAP;
  b.hidden = !far;
  if (!far) return;
  const r = sc.getBoundingClientRect();
  const z = uiZoom(); // 재는 값은 화면 px, 쓰는 값은 body zoom 안 px
  b.style.right = `${Math.max(12, (window.innerWidth - r.right) / z + 18)}px`;
  b.style.bottom = `${Math.max(12, (window.innerHeight - r.bottom) / z + 18)}px`;
}
$('to-bottom').addEventListener('click', () => {
  const sc = bottomScroller();
  if (!sc) return;
  if (sc.scrollTo) sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' });
  else sc.scrollTop = sc.scrollHeight;
  $('to-bottom').hidden = true;
});
for (const id of ['messages', 'tag-page']) $(id).addEventListener('scroll', syncToBottom, { passive: true });
window.addEventListener('resize', syncToBottom);
// ───── 화면 크기(마스터 #3148 «모바일에서 UI 가 크다 · 상단에 −+») ─────
// body 에 CSS zoom 을 건다(70~130% · 10% 칸). 배율을 누르면 100%. 이 브라우저에 기억. 좁은 화면(≤760)에서만 단추가 보이고,
// 넓은 화면으로 바뀌면 배율을 풀어(브라우저 확대가 있다) 단추 없이 갇히지 않게 한다. 위치를 px 로 다시 쓰는 곳은 uiZoom() 으로 나눈다.
const UI_ZOOM_KEY = 'bs.ui-zoom';
const UI_ZOOM_MIN = 0.7;
const UI_ZOOM_MAX = 1.3;
const narrowMq = window.matchMedia ? window.matchMedia('(max-width: 760px)') : { matches: false };
let uiZoomPref = (() => {
  const v = Number(store(UI_ZOOM_KEY)) /* 저장소가 막혀도 100% 로 시작(#3363) */;
  return v >= UI_ZOOM_MIN && v <= UI_ZOOM_MAX ? Math.round(v * 10) / 10 : 1;
})();
function uiZoom() {
  return narrowMq.matches ? uiZoomPref : 1;
}
function applyUiZoom() {
  const z = uiZoom();
  document.body.style.zoom = z === 1 ? '' : String(z);
  const val = $('ui-zoom-val');
  if (val) val.textContent = `${Math.round(uiZoomPref * 100)}%`;
  if ($('ui-zoom-out')) $('ui-zoom-out').disabled = uiZoomPref <= UI_ZOOM_MIN + 0.001;
  if ($('ui-zoom-in')) $('ui-zoom-in').disabled = uiZoomPref >= UI_ZOOM_MAX - 0.001;
  window.dispatchEvent(new Event('bs-ui-zoom'));
}
function setUiZoom(v) {
  uiZoomPref = Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, Math.round(v * 10) / 10));
  store(UI_ZOOM_KEY, String(uiZoomPref));
  applyUiZoom();
}
$('ui-zoom-out')?.addEventListener('click', () => setUiZoom(uiZoomPref - 0.1));
$('ui-zoom-in')?.addEventListener('click', () => setUiZoom(uiZoomPref + 0.1));
$('ui-zoom-val')?.addEventListener('click', () => setUiZoom(1));
narrowMq.addEventListener?.('change', applyUiZoom);
applyUiZoom();
// ───── 폰 키보드 · 폴드 화면 전환(마스터 #2025·#2027) ─────
// 키보드: viewport 의 interactive-widget=resizes-content 가 앱 높이를 줄이게 하고, 그 값을 무시하는 브라우저는 실제로 보이는 높이(visualViewport)를
// 앱 높이로 넣고 페이지가 밀렸으면 맨 위로 되돌린다(상단 바가 화면 밖으로 밀려 올라가던 것). 사용자가 손으로 확대한 동안은 손대지 않는다.
// 폴드: 바깥 화면(약 400px)에서 펼치면 그때의 확대 배율이 남아 화면이 커진 채 잘렸다 — 폭이 크게 바뀌었는데 배율이 1이 아니면 viewport 를 다시 써 1로 돌린다.
{
  const vv = window.visualViewport;
  const meta = document.querySelector('meta[name="viewport"]');
  const root = document.documentElement;
  let lastW = root.clientWidth;
  const fit = () => {
    if (!vv) return;
    const zoomed = Math.abs((vv.scale || 1) - 1) > 0.01;
    const h = zoomed ? '' : `${Math.round(vv.height)}px`;
    const bh = zoomed ? '' : `${Math.round(vv.height / uiZoom())}px`; // body 에 zoom 이 걸리면 지정 높이도 배율만큼 커진다
    if (root.style.height !== h || document.body.style.height !== bh) {
      root.style.height = h;
      document.body.style.height = bh;
    }
    if (!zoomed && (window.scrollY || root.scrollTop || document.body.scrollTop)) window.scrollTo(0, 0);
  };
  const unzoom = () => {
    const w = root.clientWidth;
    const jump = lastW && Math.abs(w - lastW) / lastW > 0.25;
    lastW = w;
    if (!jump || !meta || !vv || Math.abs((vv.scale || 1) - 1) <= 0.01) return;
    const c = meta.getAttribute('content') ?? '';
    meta.setAttribute('content', `${c}, maximum-scale=1`);
    setTimeout(() => meta.setAttribute('content', c), 300); // 손 확대는 다시 된다
  };
  if (vv) {
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
  }
  window.addEventListener('resize', () => {
    unzoom();
    fit();
  });
  window.addEventListener('bs-ui-zoom', fit);
  fit();
}
// 새 글이 붙거나 목록이 다시 그려지면 바닥까지 거리가 바뀐다 — 스크롤 없이도 다시 잰다
{
  let q = 0;
  const later = () => q || (q = requestAnimationFrame(() => ((q = 0), syncToBottom())));
  const mo = new MutationObserver(later);
  for (const id of ['messages', 'tg-msgs']) mo.observe($(id), { childList: true, subtree: true });
}

function contSlot(m) {
  const s = el('span', { class: 'cont-slot' });
  s._m = m;
  fillContinue(s);
  return s;
}
function msgEl(m, inherited) {
  const agent = isAgent(m.author_id);
  const mine = S.me && m.author_id === S.me.id;
  const head = el(
    'div',
    { class: 'head' },
    el('b', {}, pname(m.author_id)),
    el('span', { class: `badge${m.source_kind === 'request' ? ' req' : ''}`, title: m.source_kind === 'request' ? t('app.badge_request_title') : t('app.source') }, KIND[m.source_kind] ?? m.source_kind),
    m.input_mode === 'voice' ? el('span', { class: 'badge' }, t('app.voice')) : null,
    el('span', {}, `#${m.seq}`),
    el('time', { datetime: new Date(m.created_at).toISOString(), title: fmtTime(m.created_at) }, fmtHm(m.created_at)),
    m.recipients.length
      ? el('span', { class: m.source_kind === 'request' ? 'req-route' : null }, m.source_kind === 'request' ? `${pname(m.author_id)} → ${m.recipients.map(pname).join(', ')}` : `→ ${m.recipients.map(pname).join(', ')}`)
      : null,
    m.reply_to_seq ? el('a', { href: `#m${m.reply_to_seq}`, onclick: (e) => (e.preventDefault(), goSeq(m.reply_to_seq)) }, `↩ #${m.reply_to_seq}`) : null,
    mine && !inherited && S.sentKeys.has(m.client_key) ? el('span', { class: 'sendst ok' }, t('app.sent_ok')) : null,
  );
  // 답장·복사·분기는 머리가 아니라 글 아래 한 줄에 «전달…» 과 나란히(마스터 #327) — 전달 칸(.fwdslot)은 renderRunLines 가 채운다
  const bar = el(
    'div',
    { class: 'msgbar' },
    inherited ? null : el('span', { class: 'fwdslot' }),
    el(
      'span',
      { class: 'actions' },
      inherited ? null : el('button', { type: 'button', onclick: () => setReply(m) }, t('app.reply')),
      el('button', { type: 'button', title: t('app.copy_msg_title'), onclick: () => copyMessage(m) }, t('app.copy')),
      el('button', { type: 'button', onclick: () => openFork(m.seq) }, t('app.branch_here')),
    ),
    inherited ? null : contSlot(m), // «#B 스레드로 이어 가기»(#1937) — .actions 밖(단추 순서를 읽는 곳이 있다)
  );
  const tagLine = tagChips(m);
  const body = el('div', { class: 'body' });
  body._src = m.body;
  if (m.merge) body.append(mergeBox(m));
  else fillBody(body, m.body, isPlain(S.cur));
  if (!inherited) wireSteps(body, m);
  const qMini = inherited ? null : questionMini(m);
  const list = m.attachments ?? [];
  const imgs = list.filter((a) => a.kind === 'image');
  const files = list.filter((a) => a.kind !== 'image');
  const atts = [
    imgs.length
      ? el(
          'div',
          { class: 'att-imgs' },
          ...imgs.map((a) => {
            const src = `${BS_BASE}/api/attachments/${encodeURIComponent(a.id)}?inline=1`;
            return el('a', { href: src, target: '_blank', rel: 'noopener', title: `${a.name} · ${fmtSize(a.size)}` }, el('img', { class: 'att-img', src, alt: a.name, loading: 'lazy' }));
          }),
        )
      : null,
    files.length
      ? el(
          'div',
          { class: 'att-files' },
          ...files.map((a) =>
            el('a', { class: 'att-file', href: `${BS_BASE}/api/attachments/${encodeURIComponent(a.id)}`, title: t('app.download') }, `${ATT_ICON[a.kind] ?? '📦'} ${a.name}`, el('span', { class: 'faint' }, ` ${fmtSize(a.size)}`)),
          ),
        )
      : null,
  ];
  return el(
    'article',
    { class: `msg${agent ? ' agent' + agentTone(m.author_id) : ''}${mine ? ' mine' : ''}${inherited ? ' inherited' : ''}`, id: inherited ? `c${m.seq}` : `m${m.seq}`, 'aria-label': `${pname(m.author_id)} #${m.seq}` },
    el('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(m.author_id)),
    el('div', { class: 'main' }, head, tagLine, body, qMini, ...atts, inherited ? null : el('div', { class: 'runlines', 'data-seq': String(m.seq) }), bar),
  );
}
// ───── 태그(마이그레이션 19 · 마스터 #1475): 글의 태그 칩 · 사이드바 목록 · 태그 보기 페이지(#tag/<id> · 1단계는 읽기 전용 보기) ─────
const tagHref = (id) => `#tag/${encodeURIComponent(id)}`;
const tagById = (id) => S.tags.find((x) => x.id === id);
const isMeta = (tg) => (tg?.kind ?? tagById(tg?.id)?.kind) === 'meta';
/** rank = 주제 태그 순서 이름(마스터 #1674 · #1933): 'main'(«주제»)·'sub'·'ref' — 주제 태그가 둘 이상일 때만 · 메타 태그는 이름표 대신 «메타» 표지(마이그레이션 22) */
function tagChip(tg, inline, rank = null) {
  const meta = !inline && isMeta(tg);
  const lbl = inline ? t('app.tag_inline') : meta ? t('app.tag_meta') : rank ? t(`app.tag_${rank}`) : null;
  return el(
    'a',
    {
      class: `tag-chip${inline ? ' inline' : ''}${meta ? ' meta' : ''}${rank && !meta ? ` rank-${rank}` : ''}`,
      href: tagHref(tg.id),
      title: inline ? t('app.tag_inline_title') : meta ? t('app.tag_meta_title') : rank ? t(`app.tag_${rank}_title`) : null,
    },
    `#${tg.name}`,
    lbl ? el('span', { class: 'faint' }, lbl) : null,
  );
}
const tagRank = (i, n) => (n < 2 ? null : i === 0 ? 'main' : i === 1 ? 'sub' : 'ref');
/** 글의 태그 줄 — 주제 태그(순서 이름표) → 메타 태그 → 인라인. 모두 비면 null */
function tagChips(m) {
  const tg = m.tags;
  if (!tg || (!tg.primary?.length && !tg.inline?.length)) return null;
  const topics = (tg.primary ?? []).filter((x) => !isMeta(x));
  const metas = (tg.primary ?? []).filter((x) => isMeta(x));
  return el('div', { class: 'tags' }, ...topics.map((x, i, a) => tagChip(x, false, tagRank(i, a.length))), ...metas.map((x) => tagChip(x, false)), ...(tg.inline ?? []).map((x) => tagChip(x, true)));
}
// ── 스레드 고정 태그(마이그레이션 22 · 마스터 #1937) ──
const pinnedTag = () => {
  const th = S.detail?.thread;
  return th && th.id === S.cur && th.pinned_tag_id ? (tagById(th.pinned_tag_id) ?? { id: th.pinned_tag_id, name: th.pinned_tag_id }) : null;
};
/** «#B 스레드로 이어 가기»: 고정 스레드의 글에 고정 태그가 아닌 주제 태그가 붙어 있으면 그 글 동작 줄에 단추(마스터만) — 상세가 글보다 늦게 오면 renderHead 가 다시 채운다 */
function fillContinue(slot) {
  const m = slot._m;
  const pin = pinnedTag();
  const live = (x) => {
    const tg = tagById(x.id);
    return tg && !tg.archived_at && !tg.deleted_at && tg.kind !== 'meta';
  };
  const others = pin && S.me?.is_master ? (m.tags?.primary ?? []).filter((x) => x.id !== pin.id && !isMeta(x) && live(x)) : [];
  slot.replaceChildren(...others.map((x) => el('button', { type: 'button', class: 'cont-btn', title: t('app.continue_in_title', { name: x.name }), onclick: () => continueIn(x, m) }, t('app.continue_in', { name: x.name }))));
}
function refillContinue() {
  for (const s of $('messages').querySelectorAll('.cont-slot')) fillContinue(s);
}
async function continueIn(tg, m) {
  let th = S.threads.find((x) => x.kind === 'thread' && x.pinned_tag_id === tg.id && x.status === 'open' && !x.deleted_at);
  if (!th) {
    const d = S.detail;
    try {
      const r = await api('POST', '/api/threads', {
        title: `#${tg.name}`,
        pinned_tag_id: tg.id,
        members: (d?.members ?? []).map((x) => x.participant_id),
        default_recipient: d?.thread.default_recipient || undefined,
        client_key: newKey(),
      });
      th = r.thread;
      await loadThreads();
    } catch (e) {
      return notify(t('app.failed_title'), e.message);
    }
  }
  S.pendingCont = { thread: th.id, text: `> ${t('app.continued_from', { seq: m.seq })}\n\n` };
  location.hash = th.id;
}
/** 이어 가기로 연 스레드면 글쓰기 칸 앞에 «#N 에서 이어 감» 인용을 넣는다 */
function applyPendingCont() {
  const p = S.pendingCont;
  if (!p || p.thread !== S.cur) return;
  S.pendingCont = null;
  const ta = $('body');
  if (!ta.value.includes(p.text.trim())) ta.value = p.text + ta.value;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
/** 새 글이 오면 태그 목록(거리 순)을 다시 읽는다 — 글마다 부르지 않게 묶음 */
let tagReloadTimer = null;
function tagsSoon() {
  clearTimeout(tagReloadTimer);
  tagReloadTimer = setTimeout(() => loadTags().catch(() => {}), 1500);
}
async function loadTags() {
  const r = await api('GET', `/api/tags?archived=1&hidden=1${S.me?.is_master ? '&trash=1' : ''}`);
  S.tags = r.tags ?? [];
  S.defaultAgent = r.default_agent ?? null;
  renderTagList();
  renderTagAdmin();
  renderTagPick();
}
function tagRecipientLine(tg) {
  if (!tg.recipient_id) return t('app.tag_recipient_none');
  return tg.owner_id ? t('app.tag_recipient', { name: pname(tg.recipient_id) }) : t('app.tag_recipient_default', { name: pname(tg.recipient_id) });
}
/** 거리 단계 — 마지막 부름 뒤 지난 시간(사양 6절 D10 · 마스터 #1510). 0 하루 안 · 1 일주일 안 · 2 한 달 안 · 3 그 밖 · 4 부른 적 없음 */
const DAY = 86400000;
function tagBand(tg, now = Date.now()) {
  if (!tg.last_called_at) return 4;
  const d = now - tg.last_called_at;
  return d < DAY ? 0 : d < 7 * DAY ? 1 : d < 30 * DAY ? 2 : 3;
}
function tagItem(tg) {
  const active = S.mode === 'tag' && S.tagCur === tg.id;
  const band = tagBand(tg);
  return el(
    'a',
    { class: `conv-item tag-item orbit-${band}${active ? ' active' : ''}${tg.archived_at ? ' archived' : ''}`, href: tagHref(tg.id), 'aria-current': active ? 'page' : null },
    el(
      'div',
      { class: 'l1' },
      el('span', { class: 'orbit-dot', 'aria-hidden': 'true' }),
      el('span', { class: 'ttl' }, `#${tg.name}`),
      tg.archived_at ? el('span', { class: 'badge' }, t('app.tag_archived')) : null,
      tg.hidden_at ? el('span', { class: 'badge' }, t('app.tag_hidden')) : null,
      tg.kind === 'meta' ? el('span', { class: 'badge badge-meta', title: t('app.tag_kind_meta') }, t('app.tag_meta_badge')) : null,
      tg.deleted_at ? el('span', { class: 'badge' }, t('app.tag_trashed')) : null,
    ),
    el('div', { class: 'l2' }, `${tagRecipientLine(tg)} · ${t(`app.tag_band_${band}`)}`),
  );
}
const TAG_FOLD = 3;
function renderTagList() {
  const nav = $('tag-list');
  if (!nav) return;
  const showArchived = $('tag-show-archived').checked;
  const showHidden = $('tag-show-hidden').checked;
  // 기본 목록 = 살아 있고 안 숨긴 것 · 보관(체크) · 숨김(체크) · 휴지통(마스터만 · 마이그레이션 21) — 묶음은 접힘 상태를 기억한다
  // 검색(마스터 #3190): 태그 이름에 든 것만 · 찾는 동안은 접힘(최근 3개)을 풀고 맞는 것을 다 보인다
  const q = $('search').value.trim().toLowerCase().replace(/^#/, '');
  const all = q ? S.tags.filter((x) => x.name.toLowerCase().includes(q)) : S.tags;
  const live = all.filter((x) => !x.archived_at && !x.hidden_at && !x.deleted_at);
  const archived = all.filter((x) => !!x.archived_at && !x.deleted_at);
  const hidden = all.filter((x) => !!x.hidden_at && !x.archived_at && !x.deleted_at);
  const trash = S.me?.is_master ? all.filter((x) => !!x.deleted_at) : [];
  // 접힘(마스터 #1879): 살아 있는 태그는 기본 최근 부른 3개만(서버가 last_called_at 내림차순으로 줌) · 목록 위 «열기 (n개 더)»/«접기» ·
  // 상태는 이 브라우저에 기억 · 지금 연 태그가 3개 밖이면 접혀 있어도 그 줄은 남긴다 · 숨김·보관·휴지통 묶음은 원래 접힌 한 줄이라 그대로
  const open = store('bs.tags-open') === '1';
  const shown = open || q ? live : live.filter((x, i) => i < TAG_FOLD || (S.mode === 'tag' && S.tagCur === x.id));
  const btn = $('tag-more');
  btn.hidden = !!q || live.length <= TAG_FOLD;
  const rest = live.length - shown.length;
  btn.textContent = open ? t('app.tag_fold') : rest ? t('app.tag_unfold', { n: rest }) : t('app.tag_unfold_all');
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  const items = shown.map(tagItem);
  const group = (key, label, list) => {
    const d = el('details', { class: `tag-group tag-group-${key}`, open: store(`bs.tags-${key}-open`) === '1' ? '' : null }, el('summary', {}, label), ...list.map(tagItem));
    d.addEventListener('toggle', () => store(`bs.tags-${key}-open`, d.open ? '1' : '0'));
    items.push(d);
  };
  if (showHidden && hidden.length) group('hidden', t('app.tag_hidden_n', { n: hidden.length }), hidden);
  if (showArchived && archived.length) group('archived', t('app.tag_archived_n', { n: archived.length }), archived);
  if (trash.length) group('trash', t('app.tag_trash_n', { n: trash.length }), trash);
  nav.replaceChildren(...(items.length ? items : [el('div', { class: 'empty-list' }, q ? t('app.no_search_results') : t('app.no_tags'))]));
}
$('tag-more').addEventListener('click', () => {
  store('bs.tags-open', store('bs.tags-open') === '1' ? '0' : '1');
  renderTagList();
});
$('tag-show-hidden').addEventListener('change', () => {
  store('bs.tags-hidden', $('tag-show-hidden').checked ? '1' : '0');
  renderTagList();
});
$('tag-show-hidden').checked = store('bs.tags-hidden') === '1';
$('tag-show-archived').addEventListener('change', () => {
  store('bs.tags-archived', $('tag-show-archived').checked ? '1' : '0');
  renderTagList();
});
$('tag-show-archived').checked = store('bs.tags-archived') === '1';
/** 태그 보기 페이지 — 그 태그가 주 태그이거나 인라인으로 든 글을 seq 순으로 전부(읽기 전용 · 글쓰기 칸은 다음 조각) */
let tagLoading = null;
/** 태그 페이지 스크롤(마스터 #1594): 처음 열 때·글을 보낸 뒤·바닥 근처였으면 맨 아래로 — 위로 굴려 읽던 중이면 그 자리를 지킨다.
 *  S.tagShown = 지금 화면에 그려 둔 태그(다른 화면으로 가면 setMode 가 지운다) */
function tagNearBottom() {
  const p = $('tag-page');
  return p.scrollHeight - p.scrollTop - p.clientHeight < 80;
}
async function showTag(id, opts = {}) {
  const page = $('tag-page');
  const same = S.tagShown === id;
  const stick = !!opts.bottom || !same || tagNearBottom();
  const keepTop = page.scrollTop;
  S.tagCur = id;
  if (!tagById(id)) await loadTags().catch(() => {});
  const tg = tagById(id);
  renderTagList();
  $('tg-h').textContent = tg ? `#${tg.name}` : t('app.tag_not_found');
  $('tg-readonly').hidden = !tg?.archived_at || !!tg?.deleted_at;
  // 휴지통 태그(마이그레이션 21): 글은 안 읽고 안내 + 마스터에게 되살리기·영구 삭제
  $('tg-trashed').hidden = !tg?.deleted_at;
  $('tg-trash-actions').hidden = !tg?.deleted_at || !S.me?.is_master;
  $('tg-meta').textContent = tg ? tagRecipientLine(tg) : '';
  $('tg-empty').hidden = true;
  renderTagPageAdmin(tg);
  renderTagCompose(tg);
  const box = $('tg-msgs');
  // 같은 태그를 다시 읽을 때는 비우지 않는다 — 비우면 높이가 줄어 스크롤이 맨 위로 튄다
  if (!same || !tg || tg.deleted_at) box.replaceChildren();
  S.tagShown = tg && !tg.deleted_at ? id : null;
  if (!tg || tg.deleted_at) {
    $('tg-reply').hidden = true;
    return;
  }
  const key = {};
  tagLoading = key;
  const all = [];
  let after = 0;
  for (;;) {
    const r = await api('GET', `/api/tags/${encodeURIComponent(id)}/messages?after=${after}&limit=200`);
    if (tagLoading !== key || S.tagCur !== id) return;
    all.push(...r.messages);
    after = Math.max(after, r.next_cursor ?? 0);
    if (!r.has_more || !r.messages.length) break;
  }
  box.replaceChildren(...all.map(tagMsgEl));
  // 답장 기본(마스터 #1791): 이 태그 방에서 쓰는 글은 방 안 직전 글(루트 채팅방의 것)에 답장한다 — 직전 글이 바뀌면 «답장 안 함»도 풀린다
  const rid = room()?.id;
  const last = [...all].reverse().find((x) => x.thread_id === rid) ?? null;
  if (S.tagReply?.tag !== id || S.tagReply?.seq !== last?.seq) S.tagReply = { tag: id, seq: last?.seq ?? null, author: last?.author_id ?? null, off: false };
  renderTagReply();
  if (stick) {
    page.scrollTop = page.scrollHeight;
    // 그림이 늦게 그려지며 높이가 늘면 다시 바닥으로(그사이 위로 굴렸으면 안 따라감)
    for (const img of box.querySelectorAll('img'))
      if (!img.complete) img.addEventListener('load', () => S.tagShown === id && page.scrollHeight - page.scrollTop - page.clientHeight < img.clientHeight + 80 && (page.scrollTop = page.scrollHeight), { once: true });
  } else page.scrollTop = keepTop;
  $('tg-empty').hidden = all.length > 0;
  $('tg-meta').textContent = `${tagRecipientLine(tg)} · ${t('app.tag_count', { n: all.length })}`;
}
/** 태그 페이지의 글 — 대화 화면의 글(msgEl)에서 대화에 묶인 단추(답장·분기·전달)를 뺀다 */
function tagMsgEl(m) {
  const node = msgEl(m, true);
  node.removeAttribute('id');
  node.classList.add('tagview');
  node.dataset.tagSeq = String(m.seq); // 답장 줄(#1791)이 이 글로 굴러 갈 자리
  for (const b of node.querySelectorAll('.actions button')) if (b.textContent !== t('app.copy')) b.remove();
  return node;
}
$('tg-reload').addEventListener('click', () => S.tagCur && showTag(S.tagCur));
// ── 태그 관리(마스터만 · D2·D8·D9): 새 태그 · 담당자(비면 대표를 따름) · 보관/되살리기 · 대표 에이전트
const agentList = () => [...S.participants.values()].filter((p) => p.kind === 'agent' && !p.disabled_at).sort((a, b) => a.name.localeCompare(b.name));
function renderTagAdmin() {
  const master = !!S.me?.is_master;
  $('tag-new').hidden = !master;
  $('tag-kinds').hidden = !master;
  $('tag-default-row').hidden = !master;
  if (master) {
    const sel = $('tag-default-agent');
    sel.replaceChildren(el('option', { value: '' }, t('app.tag_default_none')), ...agentList().map((a) => el('option', { value: a.id, selected: S.defaultAgent === a.id }, a.name)));
  }
}
$('tag-default-agent').addEventListener('change', async () => {
  const v = $('tag-default-agent').value || null;
  try {
    await api('PUT', '/api/settings/default-agent', { default_agent: v });
    await loadTags();
    if (S.mode === 'tag' && S.tagCur) showTag(S.tagCur).catch(() => {});
  } catch (e) {
    notify(t('app.failed_title'), e.message);
    renderTagAdmin();
  }
});
$('tag-new').addEventListener('click', async () => {
  const input = el('input', { type: 'text', maxlength: '41', placeholder: t('app.tag_name_ph'), 'aria-label': t('app.tag_name_ph'), autocomplete: 'off' });
  const ok = await ask({ title: t('app.tag_new_title'), text: t('app.tag_new_text'), ok: t('app.tag_new_ok'), extra: input });
  if (!ok) return;
  const name = input.value.trim().replace(/^#/, '');
  if (!name) return;
  try {
    const r = await api('POST', '/api/tags', { name });
    await loadTags();
    location.hash = tagHref(r.tag.id).slice(1);
  } catch (e) {
    notify(t('app.failed_title'), e.message);
  }
});
// ── 태그 종류 관리(마스터 #3107): 주제 ↔ 메타를 한 창에서 여럿 골라 바꾼다 — 바로 적용(되돌리기 쉬움) · 스레드 고정 태그는 메타로 못 바꾼다(409 tag_pinned)
async function openTagKinds() {
  const msg = el('p', { class: 'small muted tk-msg', role: 'status' });
  const filter = el('input', { type: 'search', class: 'tk-filter', placeholder: t('app.tk_filter'), 'aria-label': t('app.tk_filter'), autocomplete: 'off' });
  const cols = el('div', { class: 'tk-cols' });
  const col = (kind) => {
    const to = kind === 'meta' ? 'topic' : 'meta';
    const list = S.tags.filter((x) => !x.deleted_at && (x.kind === 'meta' ? 'meta' : 'topic') === kind).sort((a, b) => a.name.localeCompare(b.name));
    const q = filter.value.trim().replace(/^#/, '').toLowerCase();
    const shown = q ? list.filter((x) => x.name.toLowerCase().includes(q)) : list;
    const box = el(
      'div',
      { class: 'tk-list', role: 'group', 'aria-label': t(`app.tag_kind_${kind}`) },
      ...shown.map((x) =>
        el('label', { class: `tk-item${x.archived_at || x.hidden_at ? ' muted' : ''}` }, el('input', { type: 'checkbox', value: x.id }), ` #${x.name}`, x.archived_at ? el('span', { class: 'badge' }, t('app.tag_archived')) : null),
      ),
    );
    if (!shown.length) box.append(el('p', { class: 'small muted' }, t('app.tk_empty')));
    const move = el('button', { type: 'button', class: 'small' }, t(`app.tk_to_${to}`));
    move.addEventListener('click', async () => {
      const ids = [...box.querySelectorAll('input:checked')].map((i) => i.value);
      if (!ids.length) return (msg.textContent = t('app.tk_pick'));
      move.disabled = true;
      const fails = [];
      for (const id of ids) {
        try {
          await api('PATCH', `/api/tags/${encodeURIComponent(id)}`, { kind: to });
        } catch (e) {
          fails.push(`#${S.tags.find((x) => x.id === id)?.name ?? id}: ${e.message}`);
        }
      }
      await loadTags();
      if (S.mode === 'tag' && S.tagCur) showTag(S.tagCur).catch(() => {});
      msg.textContent = t('app.tk_done', { n: ids.length - fails.length, kind: t(`app.tag_kind_${to}`) }) + (fails.length ? ` · ${t('app.tk_fail', { list: fails.join(' · ') })}` : '');
      draw();
    });
    return el('section', { class: 'tk-col' }, el('h4', {}, `${t(`app.tag_kind_${kind}`)} (${list.length})`), box, move);
  };
  const draw = () => cols.replaceChildren(col('topic'), col('meta'));
  filter.addEventListener('input', draw);
  draw();
  await ask({ title: t('app.tk_title'), text: t('app.tk_text'), ok: t('app.tk_close'), extra: el('div', { class: 'tk' }, filter, cols, msg) });
}
$('tag-kinds').addEventListener('click', () => openTagKinds().catch((e) => notify(t('app.failed_title'), e.message)));
function renderTagPageAdmin(tg) {
  const master = !!S.me?.is_master;
  $('tg-admin').hidden = !master || !tg || !!tg.deleted_at;
  if (!master || !tg || tg.deleted_at) return;
  const def = S.defaultAgent ? t('app.tag_owner_default', { name: pname(S.defaultAgent) }) : t('app.tag_owner_default_none');
  $('tg-owner').replaceChildren(el('option', { value: '' }, def), ...agentList().map((a) => el('option', { value: a.id, selected: tg.owner_id === a.id }, a.name)));
  $('tg-owner').disabled = !!tg.archived_at;
  $('tg-kind').replaceChildren(el('option', { value: 'topic', selected: tg.kind !== 'meta' }, t('app.tag_kind_topic')), el('option', { value: 'meta', selected: tg.kind === 'meta' }, t('app.tag_kind_meta')));
  $('tg-archive').textContent = tg.archived_at ? t('app.tag_restore') : t('app.tag_archive');
  $('tg-hide').textContent = tg.hidden_at ? t('app.tag_unhide') : t('app.tag_hide');
}
async function patchTag(id, body) {
  try {
    await api('PATCH', `/api/tags/${encodeURIComponent(id)}`, body);
    await loadTags();
    if (S.tagCur === id) await showTag(id);
  } catch (e) {
    notify(t('app.failed_title'), e.message);
  }
}
$('tg-owner').addEventListener('change', () => S.tagCur && patchTag(S.tagCur, { owner_id: $('tg-owner').value || null }));
// 종류(마이그레이션 22 · #1933): 주제 ↔ 메타 — 스레드가 고정한 태그는 메타로 못 바꾼다(409 tag_pinned)
$('tg-kind').addEventListener('change', async () => {
  if (!S.tagCur) return;
  await patchTag(S.tagCur, { kind: $('tg-kind').value });
  renderTagPageAdmin(tagById(S.tagCur));
});
$('tg-archive').addEventListener('click', async () => {
  const tg = tagById(S.tagCur);
  if (!tg) return;
  if (!tg.archived_at) {
    const ok = await ask({ title: t('app.tag_archive_title'), text: t('app.tag_archive_text', { name: tg.name }), ok: t('app.tag_archive'), danger: true });
    if (!ok) return;
  }
  patchTag(tg.id, { archived: !tg.archived_at });
});
// 숨김(마이그레이션 21): 목록·고르개·자동완성·답장 상속에서만 빠진다 — 묻지 않고 바로(되돌리기 쉬움)
$('tg-hide').addEventListener('click', () => {
  const tg = tagById(S.tagCur);
  if (tg) patchTag(tg.id, { hidden: !tg.hidden_at });
});
async function tagAction(id, method, path, body) {
  try {
    const r = await api(method, path, body);
    await loadTags();
    if (S.tagCur === id) await showTag(id);
    return r;
  } catch (e) {
    notify(t('app.failed_title'), e.message);
    return null;
  }
}
// 삭제 = 휴지통: 인식이 멈추고 글 칩에서 빠진다 · 연결은 남아 되살릴 수 있다
$('tg-trash').addEventListener('click', async () => {
  const tg = tagById(S.tagCur);
  if (!tg) return;
  const ok = await ask({ title: t('app.tag_trash_title'), text: t('app.tag_trash_text', { name: tg.name }), ok: t('app.tag_trash'), danger: true });
  if (ok) tagAction(tg.id, 'POST', `/api/tags/${encodeURIComponent(tg.id)}/trash`);
});
$('tg-untrash').addEventListener('click', () => {
  const tg = tagById(S.tagCur);
  if (tg) tagAction(tg.id, 'POST', `/api/tags/${encodeURIComponent(tg.id)}/restore`);
});
// 영구 삭제: 되돌릴 수 없다 — 태그 이름을 그대로 다시 쳐야 지운다
$('tg-purge').addEventListener('click', async () => {
  const tg = tagById(S.tagCur);
  if (!tg) return;
  const input = el('input', { type: 'text', maxlength: '41', placeholder: t('app.tag_name_ph'), 'aria-label': t('app.tag_name_ph'), autocomplete: 'off' });
  const ok = await ask({ title: t('app.tag_purge_title'), text: t('app.tag_purge_text', { name: tg.name }), ok: t('app.tag_purge'), danger: true, extra: input });
  if (!ok) return;
  if (input.value.trim().replace(/^#/, '') !== tg.name) return notify(t('app.failed_title'), t('app.tag_purge_mismatch'));
  const r = await tagAction(tg.id, 'DELETE', `/api/tags/${encodeURIComponent(tg.id)}`);
  if (r) {
    notify(t('app.tag_purged', { name: r.name, n: r.links }), '');
    if (S.tagCur === tg.id) location.hash = '';
  }
});
// ── 태그 보기 글쓰기(D1): 루트 채팅방에 들어가고 보기의 태그가 주 태그로 붙는다 · 기본 수신 = 담당자(없으면 대표) · 보관 태그면 칸 없음
function renderTagCompose(tg) {
  const form = $('tg-compose');
  const r = room();
  form.hidden = !tg || !!tg.archived_at || !!tg.deleted_at || !r;
  if (form.hidden) return;
  const to = $('tg-to');
  // 사용자가 손댄 값만 지킨다 — 담당자·대표가 바뀌면 기본값이 따라간다
  const keep = to.dataset.tag === tg.id && to.dataset.touched === '1' ? to.value : null;
  to.replaceChildren(el('option', { value: '' }, t('app.recipient_none')), ...agentList().map((a) => el('option', { value: a.id }, a.name)));
  const want = keep ?? tg.recipient_id ?? '';
  to.value = want;
  if (to.value !== want) to.value = '';
  if (to.dataset.tag !== tg.id) to.dataset.touched = '0';
  to.dataset.tag = tg.id;
}
/** 태그 방 답장 줄(마스터 #1791) — 기본은 직전 글에 답장 · «답장 안 함»으로 끄고 «#N에 답장»으로 되켠다 */
function renderTagReply() {
  const box = $('tg-reply');
  const r = S.tagReply;
  if (!box) return;
  box.hidden = !r || r.tag !== S.tagCur || r.seq == null;
  if (box.hidden) return box.replaceChildren();
  const toggle = (off) => () => ((S.tagReply.off = off), renderTagReply());
  box.replaceChildren(
    ...(r.off
      ? [el('span', {}, t('app.tag_reply_none')), ' ', el('button', { type: 'button', class: 'link', onclick: toggle(false) }, t('app.tag_reply_on', { seq: r.seq }))]
      : [
          el('a', { href: `#m${r.seq}`, onclick: (e) => (e.preventDefault(), $('tg-msgs').querySelector(`[data-tag-seq="${r.seq}"]`)?.scrollIntoView({ block: 'center' })) }, t('app.tag_reply_to', { seq: r.seq, name: pname(r.author) })),
          ' ',
          el('button', { type: 'button', class: 'link', onclick: toggle(true) }, t('app.tag_reply_off')),
        ]),
  );
}
$('tg-to').addEventListener('change', () => ($('tg-to').dataset.touched = '1'));
$('tg-compose').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tg = tagById(S.tagCur);
  const r = room();
  const body = $('tg-body').value.trim();
  if (!tg || !r || !body) return;
  const to = $('tg-to').value;
  const st = $('tg-send-st');
  $('tg-send').disabled = true;
  st.textContent = t('app.tag_sending');
  try {
    const res = await api('POST', `/api/threads/${r.id}/messages`, { client_key: newKey(), body, recipients: to ? [to] : [], tags: [tg.id], reply_to_seq: S.tagReply?.tag === tg.id && !S.tagReply.off && S.tagReply.seq != null ? S.tagReply.seq : undefined });
    $('tg-body').value = '';
    st.textContent = t('app.tag_sent', { seq: res.message.seq });
    if (to && res.message.seq) markAwait(r.id, res.message.seq);
    await showTag(tg.id, { bottom: true });
  } catch (err) {
    st.textContent = t('app.tag_send_failed', { msg: err.message });
  } finally {
    $('tg-send').disabled = false;
  }
});
$('tg-body').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    $('tg-compose').requestSubmit();
  }
});
// ───── 합침 묶음(#706): 하위 스레드에서 옮긴 글을 한 상자로 · 펼치면 그 글들을 하위 스레드에서 읽어 온다 ─────
function mergeBox(m) {
  const g = m.merge;
  const list = el('div', { class: 'merge-list', hidden: true });
  const tog = el('button', { type: 'button', class: 'small', 'aria-expanded': 'false' }, t('app.expand'));
  let loaded = false;
  tog.onclick = async () => {
    const open = list.hidden;
    list.hidden = !open;
    tog.textContent = open ? t('app.collapse') : t('app.expand');
    tog.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open || loaded) return;
    loaded = true;
    list.replaceChildren(el('div', { class: 'faint' }, t('app.loading')));
    try {
      const got = [];
      let after = g.from_seq - 1;
      for (;;) {
        const r = await api('GET', `/api/threads/${encodeURIComponent(g.child_thread_id)}/messages?after=${after}&limit=200`);
        for (const x of r.messages) if (x.seq <= g.to_seq) got.push(x);
        after = r.next_cursor;
        if (!r.has_more || after >= g.to_seq) break;
      }
      list.replaceChildren(
        ...got.map((x) => {
          const b = el('div', { class: 'body' });
          fillBody(b, x.body, isPlain(S.cur));
          return el(
            'div',
            { class: 'merge-item' },
            el('div', { class: 'head' }, el('b', {}, pname(x.author_id)), el('span', { class: 'badge' }, KIND[x.source_kind] ?? x.source_kind), el('span', {}, `#${x.seq}`), el('time', { title: fmtTime(x.created_at) }, fmtHm(x.created_at))),
            b,
          );
        }),
      );
    } catch (e) {
      loaded = false;
      list.replaceChildren(el('div', { class: 'faint' }, t('app.child_read_failed', { msg: e.message })));
    }
  };
  const known = threadById(g.child_thread_id);
  return el(
    'div',
    { class: 'merge-box' },
    el(
      'div',
      { class: 'merge-h' },
      el('span', {}, t('app.merged_from_child', { title: g.child_title, n: g.count, from: g.from_seq, to: g.to_seq })),
      tog,
      known ? el('a', { class: 'small', href: `#${g.child_thread_id}` }, t('app.open_thread')) : null,
    ),
    list,
  );
}
// ───── 복사: 메시지 하나 · 대화 전체(마크다운) ─────
/** 클립보드에 쓴다. http(보안 문맥 아님)에서는 navigator.clipboard 가 없다 — 숨은 textarea + execCommand 로 */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  const ta = el('textarea', { readonly: true, 'aria-hidden': 'true', style: 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0' });
  ta.value = text;
  const back = document.activeElement;
  document.body.append(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  ta.remove();
  back?.focus?.();
  return ok;
}
function attLine(a) {
  return `📎 ${a.name} (${fmtSize(a.size)})`;
}
async function copyMessage(m) {
  const text = [m.body, ...(m.attachments ?? []).map(attLine)].filter(Boolean).join('\n');
  const ok = await copyText(text);
  ok ? announce(t('app.copied_seq', { seq: m.seq })) : notify(t('app.copy_failed'), t('app.clipboard_blocked'));
}
/** 한 메시지 → 마크다운 덩어리(작성자 · 시각 · 번호 · 본문 · 첨부) */
function messageMd(m) {
  const p = S.participants.get(m.author_id);
  const who = p?.is_master ? t('app.who_master', { name: pname(m.author_id) }) : pname(m.author_id);
  const to = m.recipients?.length ? ` → ${m.recipients.map(pname).join(', ')}` : '';
  const re = m.reply_to_seq ? ` · ↩ #${m.reply_to_seq}` : '';
  return [`**${who}**${to} · ${fmtTime(m.created_at)} · #${m.seq}${re}`, m.body, ...(m.attachments ?? []).map(attLine)].filter(Boolean).join('\n');
}
/** 대화 전체를 서버에서 끝까지 받아(화면에 안 불러온 옛 글까지) 마크다운으로 복사 */
async function copyThread() {
  const th = S.detail?.thread;
  if (!th) return;
  const all = [];
  let after = 0;
  for (;;) {
    const r = await api('GET', `/api/threads/${th.id}/messages?after=${after}&limit=500`);
    all.push(...r.messages);
    if (!r.has_more || !r.messages.length) break;
    after = r.next_cursor;
  }
  const head = t('app.copy_head', { title: th.title, kind: kindLabel(th), n: all.length, time: fmtTime(Date.now()) });
  const ok = await copyText([head, ...all.map(messageMd)].join('\n\n---\n\n'));
  ok ? announce(t('app.thread_copied', { n: all.length })) : notify(t('app.copy_failed'), t('app.clipboard_blocked'));
  const b = $('t-copy');
  if (ok && b) {
    b.textContent = t('app.copied_n', { n: all.length });
    setTimeout(() => (b.textContent = t('app.copy_thread')), 2000);
  }
}
$('t-copy').addEventListener('click', () => copyThread().catch((e) => notify(t('app.copy_failed'), e.message)));

// ───── 마크다운 ↔ 원문 (대화 단위 · 마스터 #477) ─────
function syncMdToggle() {
  const plain = isPlain(S.cur);
  const b = $('t-md');
  b.textContent = plain ? t('app.view_markdown') : t('app.view_raw');
  b.setAttribute('aria-pressed', plain ? 'true' : 'false');
  b.title = plain ? t('app.view_markdown_title') : t('app.view_raw_title');
}
$('t-md').addEventListener('click', () => {
  if (!S.cur) return;
  const plain = !isPlain(S.cur);
  try {
    plain ? localStorage.setItem(bsKey(`bs.plain.${S.cur}`), '1') : localStorage.removeItem(bsKey(`bs.plain.${S.cur}`));
  } catch {}
  for (const b of document.querySelectorAll('#thread .msg .body')) if (typeof b._src === 'string') fillBody(b, b._src, plain);
  modCall('onMessages'); // 모듈이 그린 글도 원문/마크다운을 따른다
  syncMdToggle();
  announce(plain ? t('app.view_raw') : t('app.view_markdown'));
});

// 본문 «#1533» 링크(마스터 #1537): 이 화면에 그 글이 있으면 그리로 · 없으면 서버에 그 글의 대화를 물어 열고 그 글로 간다
document.addEventListener(
  'click',
  (e) => {
    const a = e.target instanceof Element ? e.target.closest('a.seq-link') : null;
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
    e.preventDefault();
    e.stopPropagation();
    goSeq(Number(a.dataset.seq));
  },
  true,
);
async function goSeq(seq) {
  const here = () => (S.mode === 'convo' ? ($(`m${seq}`) ?? $(`c${seq}`)) : null);
  if (here()) {
    // 같은 대화 안: 떠나는 자리를 지금 기록에 적고 같은 주소로 한 칸 쌓는다 — 뒤로가기는 popstate 로 그 자리에 돌아온다(마스터 #1704)
    savePos();
    history.pushState({ bsJump: seq }, '', location.href);
    return jumpTo(seq, true);
  }
  let r;
  try {
    r = await api('GET', `/api/messages/${seq}`);
  } catch {
    return notify(t('app.seq_missing_title'), t('app.seq_missing', { seq }));
  }
  savePos();
  if (S.mode !== 'convo' || S.cur !== r.thread_id) location.hash = r.thread_id;
  else history.pushState(null, '', location.href);
  history.replaceState({ bsJump: seq }, '', location.href);
  const end = Date.now() + 6000;
  while (!here() && Date.now() < end) {
    // 안 불러온 옛 글이면 그 글까지 받는다(마스터 #1732 — 방은 최근 글만 연다)
    if (S.mode === 'convo' && S.cur === r.thread_id && S.opened === r.thread_id && S.hasOlder) await ensureSeq(seq);
    if (!here()) await new Promise((ok) => setTimeout(ok, 80)); // ensureSeq 가 받을 게 없어 바로 돌아와도 빈 바퀴로 화면을 붙들지 않게
  }
  if (here()) jumpTo(seq, true);
  else notify(t('app.seq_missing_title'), t('app.seq_not_loaded', { seq }));
}
// ───── 글 링크 뒤로가기(마스터 #1704): 링크로 떠나기 전 읽던 자리를 history.state 에 적어 두고, 돌아오면 그 자리로 ─────
// 자리 = 화면 맨 위에 걸린 글의 번호 + 그 글이 칸 위에서 떨어진 px(다시 읽어 높이가 달라져도 같은 글에 붙는다) · 못 찾으면 scrollTop
function readPos() {
  const sc = bottomScroller();
  if (!sc) return null;
  const top = sc.getBoundingClientRect().top;
  for (const e of sc.querySelectorAll('.msg[id]')) {
    const b = e.getBoundingClientRect();
    if (b.bottom > top + 1) return { mode: S.mode, id: e.id, off: b.top - top, top: sc.scrollTop };
  }
  return { mode: S.mode, id: null, off: 0, top: sc.scrollTop };
}
function savePos() {
  const pos = readPos();
  if (pos) history.replaceState({ ...(history.state ?? {}), bsPos: pos }, '', location.href);
}
async function restorePos(st) {
  if (st?.bsPos) {
    const p = st.bsPos;
    const end = Date.now() + 6000;
    const find = () => (S.mode === p.mode && p.id ? bottomScroller()?.querySelector(`[id="${p.id}"]`) : null); // 태그 방과 대화가 같은 id 를 쓸 수 있어 지금 칸 안에서만
    const mseq = p.mode === 'convo' && /^m\d+$/.test(p.id ?? '') ? Number(p.id.slice(1)) : null;
    while (p.id && !find() && Date.now() < end) {
      // 떠났던 글이 다시 열린 대화의 최근 창보다 옛 글이면 그 글까지 받는다(마스터 #1732)
      if (mseq && S.mode === 'convo' && S.opened === S.cur && S.hasOlder) await ensureSeq(mseq);
      if (!find()) await new Promise((ok) => setTimeout(ok, 80));
    }
    const sc = bottomScroller();
    if (!sc || S.mode !== p.mode) return;
    const e = find();
    if (e) sc.scrollTop += e.getBoundingClientRect().top - sc.getBoundingClientRect().top - p.off;
    else sc.scrollTop = p.top;
    syncToBottom();
  } else if (st?.bsJump) {
    // 앞으로가기로 링크 자리에 다시 올 때
    const end = Date.now() + 6000;
    while (!($(`m${st.bsJump}`) ?? $(`c${st.bsJump}`)) && Date.now() < end) {
      if (S.mode === 'convo' && S.opened === S.cur && S.hasOlder) await ensureSeq(st.bsJump);
      if (!($(`m${st.bsJump}`) ?? $(`c${st.bsJump}`))) await new Promise((ok) => setTimeout(ok, 80));
    }
    jumpTo(st.bsJump, false);
  }
}
let popPending = null; // 주소가 바뀌는 뒤로가기는 hashchange 의 route() 가 끝난 뒤에 자리를 되살린다
window.addEventListener('popstate', (e) => {
  if (location.hash === lastHash) restorePos(e.state);
  else popPending = e.state;
});
function jumpTo(seq, flash) {
  const e = $(`m${seq}`) ?? $(`c${seq}`);
  if (e) {
    if (e.closest('details')) e.closest('details').open = true;
    e.scrollIntoView({ block: 'center' });
    if (flash) {
      e.classList.remove('flash');
      void e.offsetWidth;
      e.classList.add('flash');
      setTimeout(() => e.classList.remove('flash'), 1600);
    }
  }
}
function setReply(m) {
  S.replyTo = m.seq;
  S.replyAuthor = m.author_id;
  // 에이전트 글에 답장하면 그 에이전트를 받는 쪽으로 켠다(마스터 #271) — 빼고 싶으면 칩을 끄면 된다
  const chip = isAgent(m.author_id) ? [...$('recipients').querySelectorAll('input[data-agent]')].find((i) => i.value === m.author_id) : null;
  if (chip && !chip.checked) {
    chip.checked = true;
    onChip(chip);
  }
  renderReplyInfo();
  inheritReplyTags(m);
  $('body').focus();
}
/** 답장하면 원글의 주 태그를 글 첫 줄 태그 줄로 들고 온다(마스터 #1671 · 순서 그대로 · 개수 제한 없음 #1674) — 보관 태그는 뺀다 · 칸에 이미 태그 줄이 있으면 사용자 것을 지킨다.
 *  넣은 뒤 손대지 않은 채 답장을 취소하면 넣기 전 글로 되돌린다(S.replyTagLine·replyTagPrev). */
function inheritReplyTags(m) {
  const ta = $('body');
  if (S.replyTagLine != null && ta.value === S.replyTagLine) ta.value = S.replyTagPrev ?? ''; // 손대지 않은 채 다른 글에 답장하면 그 글의 태그로 갈아 낀다
  S.replyTagLine = null;
  // 주제 태그만(마스터 #1935 · 메타는 안 이어받는다) · 스레드 고정 태그는 서버가 늘 첫 자리에 넣으므로 줄에 안 쓴다
  const pin = pinnedTag()?.id;
  const live = new Set((S.tags ?? []).filter((x) => !x.archived_at && !x.hidden_at && !x.deleted_at && x.kind !== 'meta' && x.id !== pin).map((x) => x.id));
  const names = (m.tags?.primary ?? []).filter((x) => live.has(x.id) && !isMeta(x)).map((x) => x.name);
  if (!names.length || headTagLine(ta.value).idx >= 0) return;
  const line = names.map((n) => `#${n}`).join(' ');
  const rest = ta.value.replace(/^\n+/, '');
  S.replyTagPrev = ta.value;
  ta.value = `${line}\n${rest}`; // 본문은 둘째 줄부터 — 첫 줄 «#A ␣» 뒤에 치면 태그로 바뀐다(#1531)
  S.replyTagLine = ta.value;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
function clearReply() {
  S.replyTo = null;
  S.replyAuthor = null;
  $('reply-info').hidden = true;
  const ta = $('body');
  if (S.replyTagLine != null && ta.value === S.replyTagLine) {
    ta.value = S.replyTagPrev ?? ''; // 넣기 전 글로 되돌린다
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  S.replyTagLine = null;
}
/** 답장은 «어느 글에 대한 것인가» 표시일 뿐 전달이 아니다 — 서버는 수신 대상(recipients)에게만 전달한다.
 *  원글이 에이전트 글인데 그 에이전트가 수신 대상에 없으면 작게 알린다. */
function renderReplyInfo() {
  if (S.replyTo == null) return;
  const info = $('reply-info');
  const a = S.replyAuthor;
  let warn = null;
  if (a && isAgent(a) && !selectedRecipients().includes(a)) {
    const chip = [...$('recipients').querySelectorAll('input[data-agent]')].some((i) => i.value === a);
    warn = el(
      'span',
      { class: 'reply-warn' },
      chip
        ? t('app.reply_warn_chip', { name: pname(a) })
        : t('app.reply_warn_nonmember', { name: pname(a) }),
    );
  }
  info.hidden = false;
  // 빈 값(null)은 넣지 않는다 — replaceChildren 은 null 을 «null» 글자로 그린다(마스터 #325)
  info.replaceChildren(...[t('app.replying_to', { seq: S.replyTo }), el('button', { type: 'button', class: 'link', onclick: clearReply }, t('app.cancel')), warn ? el('br') : null, warn].filter((x) => x != null));
}

// ───── 실행 상태: 메시지 행 · 대기 띠 · 보조 패널 ─────
async function loadRuns() {
  const th = S.cur;
  if (!th) return;
  const [r, d] = await Promise.all([api('GET', `/api/threads/${th}/runs`), api('GET', `/api/threads/${th}/deliveries`)]);
  if (th !== S.cur) return;
  const atBottom = S.mode === 'convo' && nearBottom();
  S.runs = r.runs;
  S.deliveries = d.deliveries;
  renderRunLines();
  renderSummary();
  renderWait();
  if (S.auxOpen && S.tab === 'runs') renderRunsTab();
  // 실행 줄·대기 띠가 생기면 대화 칸이 줄거나 길어진다 — 바닥에 있었으면 바닥에 둔다(방을 열 때 실행 목록이 글보다 늦게 오면 띠만큼 떠 있었다)
  if (atBottom && !nearBottom()) scrollBottom();
}
/** 실행 알림이 몰려 올 때(경과 줄이 잇달아 오는 등) 한 번으로 묶는다 — 읽는 중이면 끝난 뒤 한 번 더(마스터 #1732) */
let runsTimer = 0;
let runsBusy = null;
let runsAgain = false;
function runsSoon() {
  if (runsTimer) return;
  runsTimer = setTimeout(() => {
    runsTimer = 0;
    if (runsBusy) {
      runsAgain = true;
      return;
    }
    runsBusy = loadRuns()
      .catch(() => {})
      .finally(() => {
        runsBusy = null;
        if (runsAgain) {
          runsAgain = false;
          runsSoon();
        }
      });
  }, 120);
}
const activeRun = (r) => r.state === 'queued' || r.state === 'running';
/** 전달만 있고 아직 실행이 안 생긴 것(«전달 대기») */
function waitingDeliveries() {
  return S.deliveries.filter(
    (x) => (x.status === 'pending' || x.status === 'leased') && !S.runs.some((r) => r.trigger_seq === x.message_seq && r.agent_id === x.recipient_id),
  );
}
const runHref = (r) => `#run/${encodeURIComponent(r.id)}`;
/** 어댑터가 읽었나(시작 뒤 박동·경과가 왔나) — 읽음 반응은 기계적이라도 «반응 없음»과 가른다 */
const readAck = (r) => r.state === 'running' && (r.heartbeat_at != null || r.progress != null);
/** 경과 한 줄(첫 기계적 반응은 «✓ 읽음»으로 이미 보이므로 뺀다) + 그 뒤 지난 시간 */
function progressEl(r) {
  if (!r.progress || /^읽었음 — /.test(r.progress)) return null;
  return el('span', { class: 'progress', title: r.progress }, t('app.progress_recent', { text: r.progress }), el('span', { 'data-since': String(r.progress_at) }, dur(Date.now() - r.progress_at)), t('app.ago_close'));
}
function runLineEl(r) {
  const since = r.started_at ?? r.created_at;
  const err = r.error ? RUN_ERR[r.error] ?? r.error : '';
  const narrow = isNarrow();
  const look = el('a', { href: runHref(r), class: 'look' }, narrow ? t('app.view_status') : t('app.details'));
  if (r.state === 'running' && r.cancel_requested_at)
    return el(
      'div',
      { class: 'runline cancel' },
      el('span', { class: 'badge st-requested' }, t('app.cancel_requested')),
      el('span', {}, t('app.awaiting_stop_ack_left', { name: pname(r.agent_id) }), el('span', { 'data-until': String(r.cancel_deadline_at) }, t('app.secs', { n: Math.max(0, Math.ceil((r.cancel_deadline_at - Date.now()) / 1000)) }))),
      look,
    );
  if (activeRun(r))
    return el(
      'div',
      { class: 'runline' },
      el('span', { class: `badge st-${r.state}` }, STATE[r.state]),
      el(
        'span',
        {},
        t('app.run_active_line', { name: pname(r.agent_id), state: readAck(r) ? t('app.read_working') : r.state === 'running' ? t('app.generating') : t('app.waiting_start') }),
        el('span', { 'data-since': String(since) }, dur(Date.now() - since)),
        progressEl(r),
      ),
      // 좁은 화면은 한 줄 요약 + 상태 보기. 중단은 상세 화면에서만(기획서 3.1 표시)
      narrow ? null : el('button', { type: 'button', class: 'danger', onclick: () => cancelRunAsk(r) }, t('app.cancel_run')),
      look,
    );
  if (r.state === 'failed')
    return el(
      'div',
      { class: 'runline bad' },
      el('span', { class: 'badge st-failed' }, STATE.failed),
      t('app.run_failed_line', { name: pname(r.agent_id), err: err || t('app.failed'), extra: r.cancel_outcome === 'failed_first' ? t('app.failed_first_suffix') : '' }),
      look,
    );
  if (r.state === 'unknown')
    return el(
      'div',
      { class: 'runline bad' },
      el('span', { class: 'badge st-unknown' }, STATE.unknown),
      t('app.run_unknown_line', {
        name: pname(r.agent_id),
        reason: r.error === 'cancel_ack_timeout' ? t('app.ack_timeout_reason', { n: Math.round(S.cancelAckMs / 1000) }) : t('app.result_unknown_reason', { err: err ? `(${err})` : '' }),
        time: fmtHm(r.last_checked_at ?? r.finalized_at ?? r.ended_at),
      }),
      look,
    );
  if (r.state === 'cancelled')
    return el(
      'div',
      { class: 'runline cancel' },
      el('span', { class: 'badge st-cancelled' }, STATE.cancelled),
      `${pname(r.agent_id)}${r.cancel_outcome && OUTCOME[r.cancel_outcome] ? ` — ${OUTCOME[r.cancel_outcome]}` : err ? ` — ${err}` : ''}${r.cancel_outcome === 'acked' ? t('app.adapter_ack_at', { time: fmtHm(r.stop_ack_at) }) : ''}`,
      look,
    );
  // 완료는 메시지 행에 반복하지 않는다(정책 3) — 답 글이 곧 결과. 다만 취소 요청 중 완료는 알린다(완료 우선 확정)
  if (r.cancel_outcome === 'completed_first')
    return el('div', { class: 'runline cancel' }, el('span', { class: 'badge st-succeeded' }, t('app.outcome_completed_first')), t('app.completed_first_line', { name: pname(r.agent_id) }), look);
  return null;
}
// 글마다 지난번에 그린 입력의 서명 — 같으면 그 글의 실행 줄·전달 칸을 다시 만들지 않는다(마스터 #1732: 실행 알림마다 모든 글을 다시 그려 글이 많으면 느렸다)
let runLineSig = new WeakMap();
const groupBy = (list, key) => {
  const m = new Map();
  for (const x of list) {
    const k = key(x);
    const a = m.get(k);
    if (a) a.push(x);
    else m.set(k, [x]);
  }
  return m;
};
function renderRunLines() {
  const runsBy = groupBy(S.runs, (r) => r.trigger_seq);
  const delsBy = groupBy(S.deliveries, (x) => x.message_seq);
  const holdsBy = groupBy(S.detail?.request_holds ?? [], (h) => h.request_seq);
  const msgBy = new Map(S.messages.map((m) => [m.seq, m]));
  const th = S.detail?.thread;
  // 모든 글에 같은 값 — 바뀌면 전부 다시
  const common = JSON.stringify([
    !!S.me?.is_master,
    !!S.detail,
    isNarrow(),
    I18N.locale,
    !!th?.invoke_paused,
    th?.status,
    !!th?.deleted_at,
    (S.detail?.members ?? []).filter((x) => x.kind === 'agent' && x.can_read).map((x) => x.participant_id),
    S.cancelAckMs,
  ]);
  let atBottom = null;
  for (const box of document.querySelectorAll('#messages .runlines')) {
    const seq = Number(box.dataset.seq);
    const runs = runsBy.get(seq) ?? [];
    const dels = delsBy.get(seq) ?? [];
    const holds = holdsBy.get(seq) ?? [];
    const m = msgBy.get(seq);
    // 화면에 그리는 칸은 이것들로만 정해진다(경과 초는 1초 타이머가 따로 고친다)
    const sig = `${common}|${JSON.stringify([runs, dels, holds, m?.author_id, m?.handoff_to, m?.pull_req])}`;
    if (runLineSig.get(box) === sig) continue;
    runLineSig.set(box, sig);
    if (atBottom === null) atBottom = S.mode === 'convo' && nearBottom(); // 바꾸기 전에 한 번만 — 바닥에 있었으면 늘어난 줄 뒤에도 바닥에 둔다
    const lines = [];
    const byAgent = new Map();
    for (const r of runs) if (!byAgent.has(r.agent_id) || byAgent.get(r.agent_id).generation < r.generation) byAgent.set(r.agent_id, r);
    for (const r of byAgent.values()) {
      const l = runLineEl(r);
      if (l) lines.push(l);
    }
    for (const x of dels.filter((x) => !byAgent.has(x.recipient_id))) {
      if (x.status === 'pending' || x.status === 'leased')
        lines.push(
          el(
            'div',
            { class: 'runline' },
            el('span', { class: `badge st-${x.status}` }, t('app.pending_delivery')),
            `${pname(x.recipient_id)} — ${x.status === 'leased' ? t('app.adapter_receiving') : t('app.not_taken_yet')}`,
            fwdNoteEl(x),
            // 수동 전달의 되돌리기: 대기면 «전달 취소», 실행이 생겼으면 위 실행 줄의 «실행 취소»(중단)
            x.forwarded_by && S.me?.is_master ? el('button', { type: 'button', class: 'danger', onclick: () => cancelForward(x) }, t('app.cancel_forward')) : null,
          ),
        );
      else if (x.status === 'dead') lines.push(el('div', { class: 'runline bad' }, el('span', { class: 'badge st-dead' }, t('app.delivery_failed')), `${pname(x.recipient_id)} — ${t('app.too_many_attempts')}`));
      else if (x.status === 'cancelled') lines.push(el('div', { class: 'runline cancel' }, el('span', { class: 'badge st-cancelled' }, t('app.delivery_withdrawn')), `${pname(x.recipient_id)}${x.last_error ? ` — ${RUN_ERR[x.last_error] ?? x.last_error}` : ''}`));
    }
    for (const h of holds)
      lines.push(
        el(
          'div',
          { class: `runline ${h.acked_at ? 'cancel' : 'bad'}` },
          el('span', { class: 'badge st-failed' }, h.kind === 'held' ? t('app.request_held') : t('app.request_not_sent')),
          h.kind === 'held' ? `${pname(h.recipient_id)} — ${h.reason}` : t('app.chain_limit_line', { name: pname(h.recipient_id) }),
          h.acked_at ? el('span', { class: 'muted small' }, t('app.acked_suffix')) : null,
        ),
      );
    const fb = forwardBar(seq, m, dels);
    const slot = box.parentElement?.querySelector(':scope > .msgbar > .fwdslot');
    if (slot && (fb || slot.firstChild)) slot.replaceChildren(...(fb ? [fb] : []));
    const pb = pullBar(seq, m, dels);
    if (pb) lines.push(pb);
    if (lines.length || box.firstChild) box.replaceChildren(...lines);
  }
  if (atBottom && !nearBottom()) scrollBottom();
}

// ───── 수동 전달(2026-10-12 마스터 #62) — 에이전트 글을 다른 에이전트에게. 마스터가 눌러야만 간다 ─────
/** 넘길 수 있는 대상 = 이 대화에서 읽을 수 있는 다른 에이전트 */
function forwardCandidates(m) {
  return (S.detail?.members ?? []).filter((x) => x.kind === 'agent' && x.can_read && x.participant_id !== m.author_id).map((x) => x.participant_id);
}
/** 전달 메모 한 줄(#740) — 없으면 null · 길면 잘라 보이고 전문은 title */
function fwdNoteEl(x) {
  if (!x.forward_note) return null;
  const one = x.forward_note.replace(/\s+/g, ' ');
  return el('span', { class: 'fwd-note-line small', title: x.forward_note }, t('app.note_suffix', { text: one.length > 80 ? one.slice(0, 80) + '…' : one }));
}
function forwardBar(seq, m = S.messages.find((x) => x.seq === seq), dels = S.deliveries.filter((x) => x.message_seq === seq)) {
  if (!S.me?.is_master || !S.detail) return null;
  if (!m || !isAgent(m.author_id)) return null;
  const cands = forwardCandidates(m);
  if (!cands.length) return null;
  // 거둔 전달(실행 없음)은 다시 보낼 수 있다 — 버튼을 되살린다
  const sent = new Map(
    dels.filter((x) => !((x.status === 'cancelled' || x.status === 'dead') && !x.run_id)).map((x) => [x.recipient_id, x]),
  );
  const paused = !!S.detail.thread.invoke_paused;
  const closed = S.detail.thread.status !== 'open' || !!S.detail.thread.deleted_at;
  const items = [];
  // 끝난 전달은 한 줄로 남긴다(진행 중·대기는 위 실행/전달 줄이 보여 준다)
  for (const [rid, x] of sent) {
    if (!x.forwarded_by || x.run_state !== 'succeeded') continue;
    const r = S.runs.find((r) => r.id === x.run_id);
    items.push(el('span', { class: 'small faint fwd-done' }, t('app.forwarded_to', { name: pname(rid) }), r?.result_seq ? el('a', { href: `#m${r.result_seq}`, onclick: (e) => (e.preventDefault(), jumpTo(r.result_seq)) }, t('app.reply_seq_suffix', { seq: r.result_seq })) : null, fwdNoteEl(x)));
  }
  const btn = (rid, label, signalled) =>
    el(
      'button',
      {
        type: 'button',
        class: signalled ? 'fwd primary-soft' : 'fwd',
        disabled: paused || closed,
        title: paused ? t('app.paused_cannot_forward') : t('app.forward_title', { seq, name: pname(rid) }),
        'data-fwd': `${seq}:${rid}`,
        onclick: () => doForward(m, rid),
      },
      label,
    );
  // 에이전트가 끝줄 «→ 이름»으로 고른 대상은 바로 버튼으로
  for (const rid of m.handoff_to ?? []) if (cands.includes(rid) && !sent.has(rid)) items.push(btn(rid, t('app.forward_to', { name: pname(rid) }), true));
  // 신호가 없어도 마스터는 아무 대상에게나 넘길 수 있다(신호는 편의 · 권한은 마스터)
  const rest = cands.filter((rid) => !sent.has(rid) && !(m.handoff_to ?? []).includes(rid));
  if (rest.length) {
    const menu = el('span', { class: 'fwd-menu', hidden: true }, ...rest.map((rid) => btn(rid, pname(rid), false)));
    items.push(
      el('button', { type: 'button', class: 'fwd ghost', disabled: paused || closed, 'aria-expanded': 'false', onclick: (e) => {
        menu.hidden = !menu.hidden;
        e.currentTarget.setAttribute('aria-expanded', String(!menu.hidden));
      } }, t('app.forward_more')),
      menu,
    );
  }
  if (!items.length) return null;
  if (paused && items.some((x) => x.tagName === 'BUTTON')) items.push(el('span', { class: 'small faint' }, t('app.paused')));
  return el('div', { class: 'fwdbar' }, ...items);
}
// ───── 맥락 끌어오기(2026-10-13 마스터 #162) — 에이전트가 끝줄 «← 스레드»로 청하면 마스터가 눌러 그 에이전트에게 건넨다 ─────
const pullLabel = (q) => `«${q.title}»${q.from_seq ? ` #${q.from_seq}${q.to_seq && q.to_seq !== q.from_seq ? `~#${q.to_seq}` : ''}` : ''}`;
function pullBar(seq, m = S.messages.find((x) => x.seq === seq), dels = S.deliveries.filter((x) => x.message_seq === seq)) {
  if (!S.me?.is_master || !S.detail) return null;
  if (!m || !m.pull_req) return null;
  const d = dels.find((x) => x.recipient_id === m.author_id && x.pulled_from);
  const live = d && !((d.status === 'cancelled' || d.status === 'dead') && !d.run_id);
  // 카드: 무엇을 언제 누구에게 건넸나(메시지가 아니라 배달 기록의 표시 — 스레드에 글을 만들지 않는다)
  if (live)
    return el(
      'div',
      { class: 'fwdbar pullcard' },
      el('span', { class: 'small' }, t('app.pulled_card', { title: d.pulled_title ?? d.pulled_from, from: d.pulled_from_seq, to: d.pulled_to_seq, n: d.pulled_count, name: pname(d.recipient_id) })),
      el('span', { class: 'small faint' }, ` · ${fmtHm(d.created_at)}`),
      d.pulled_truncated ? el('span', { class: 'small', title: t('app.pulled_truncated_title') }, t('app.pulled_truncated')) : null,
    );
  const paused = !!S.detail.thread.invoke_paused;
  const closed = S.detail.thread.status !== 'open' || !!S.detail.thread.deleted_at;
  return el(
    'div',
    { class: 'fwdbar' },
    el(
      'button',
      {
        type: 'button',
        class: 'fwd primary-soft pull',
        disabled: paused || closed,
        title: paused ? t('app.paused_cannot_pull') : t('app.pull_title', { name: pname(m.author_id) }),
        onclick: () => doPull(m),
      },
      t('app.pull_btn', { label: pullLabel(m.pull_req) }),
    ),
    paused ? el('span', { class: 'small faint' }, t('app.paused')) : null,
  );
}
async function doPull(m) {
  const path = `/api/threads/${encodeURIComponent(S.cur)}/messages/${m.seq}/pull`;
  let pv;
  try {
    pv = await api('GET', path);
  } catch (e) {
    await notify(t('app.cannot_pull'), e.message);
    return;
  }
  const size = t('app.pull_size', { title: pv.source.title, from: pv.from_seq, to: pv.to_seq, n: pv.count, tokens: pv.est_tokens.toLocaleString(I18N.locale) });
  if (pv.level === 'over') {
    await notify(t('app.over_budget_title'), t('app.over_budget_text', { size, name: pname(pv.recipient), budget: pv.budget_tokens.toLocaleString(I18N.locale) }));
    return;
  }
  if (pv.level === 'warn' || pv.level === 'unknown') {
    const why =
      pv.level === 'warn'
        ? t('app.pull_warn', { name: pname(pv.recipient), budget: pv.budget_tokens.toLocaleString(I18N.locale) })
        : t('app.pull_budget_unknown', { name: pname(pv.recipient) });
    const go = await ask({ title: t('app.pull_context'), text: t('app.pull_confirm', { size, why }), ok: t('app.pull') });
    if (!go) return;
  }
  try {
    await api('POST', path);
  } catch (e) {
    await notify(t('app.pull_failed'), e.code === 'invoke_paused' ? t('app.paused_retry') : e.message);
  }
  await loadRuns().catch(() => {});
}
// 전달 메모(마스터 #740) — 누르면 확인 창에 선택 입력 칸. 비우면 옛 전달 그대로 · 쓰면 받는 에이전트에게 «마스터 전달 메모 · 지시»로 실린다
const FORWARD_NOTE_MAX = 4000;
async function doForward(m, rid) {
  const note = el('textarea', { id: 'fwd-note', rows: 3, maxlength: FORWARD_NOTE_MAX, placeholder: t('app.fwd_note_ph'), 'aria-label': t('app.fwd_note_aria') });
  note.addEventListener('keydown', (e) => {
    // 여러 줄 입력 — Enter 는 줄바꿈, Ctrl/⌘+Enter 로 전달
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.preventDefault(), $('confirm-ok').click());
    e.stopPropagation();
  });
  const go = ask({ title: t('app.forward_to', { name: pname(rid) }), text: t('app.forward_text', { seq: m.seq, name: pname(rid) }), ok: t('app.forward'), extra: el('label', { class: 'fwd-note' }, note) });
  note.focus();
  if (!(await go)) return;
  const body = note.value.trim() ? { recipient: rid, note: note.value.trim() } : { recipient: rid };
  try {
    await api('POST', `/api/threads/${encodeURIComponent(S.cur)}/messages/${m.seq}/forward`, body);
  } catch (e) {
    await notify(t('app.forward_failed'), e.code === 'invoke_paused' ? t('app.paused_retry') : e.message);
  }
  await loadRuns().catch(() => {});
}
async function cancelForward(x) {
  try {
    await api('POST', `/api/deliveries/${encodeURIComponent(x.id)}/cancel`);
  } catch (e) {
    // 그새 실행이 생겼다 — 실행 줄의 «실행 취소»(중단)로
    await notify(t('app.cancel_forward_failed'), e.code === 'has_run' ? t('app.already_running') : e.message);
  }
  await loadRuns().catch(() => {});
}
function renderWait() {
  const parts = [];
  for (const r of S.runs.filter(activeRun)) {
    const since = r.started_at ?? r.created_at;
    if (r.cancel_requested_at)
      parts.push(el('span', {}, t('app.wait_stop_ack', { name: pname(r.agent_id) }), el('span', { 'data-until': String(r.cancel_deadline_at) }, t('app.secs', { n: Math.max(0, Math.ceil((r.cancel_deadline_at - Date.now()) / 1000)) }))));
    else parts.push(el('span', {}, t('app.wait_line', { name: pname(r.agent_id), state: readAck(r) ? t('app.read_working') : r.state === 'running' ? t('app.waiting_reply') : t('app.waiting_to_start') }), el('span', { 'data-since': String(since) }, dur(Date.now() - since)), t('app.elapsed_suffix')));
  }
  const w = waitingDeliveries();
  if (w.length) parts.push(el('span', {}, t('app.pending_deliveries_n', { n: w.length, names: [...new Set(w.map((x) => pname(x.recipient_id)))].join(', ') })));
  const b = $('wait-banner');
  b.hidden = parts.length === 0;
  b.replaceChildren(...parts.flatMap((p, i) => (i ? [' · ', p] : [p])));
}
// 경과 시간은 1초마다 다시 쓴다
setInterval(() => {
  for (const e of document.querySelectorAll('[data-since]')) e.textContent = dur(Date.now() - Number(e.dataset.since));
}, 1000);

function runLi(r) {
  const since = r.started_at ?? r.created_at;
  const trig = [...S.context, ...S.messages].find((m) => m.seq === r.trigger_seq);
  const err = r.error ? RUN_ERR[r.error] ?? r.error : '';
  return el(
    'li',
    {},
    el(
      'div',
      { class: 'r1' },
      el('span', { class: `badge st-${runStateKey(r)}` }, stateLabel(r)),
      el('b', {}, pname(r.agent_id)),
      el('span', { class: 'faint' }, t('app.gen_n', { n: r.generation })),
      el('span', { class: 'spacer' }),
      el('a', { href: runHref(r), class: 'look' }, isNarrow() ? t('app.view_status') : t('app.details')),
    ),
    el('div', { class: 'muted' }, t('app.cause', { seq: r.trigger_seq, snippet: trig ? ` «${trig.body.slice(0, 40)}${trig.body.length > 40 ? '…' : ''}»` : '' })),
    el(
      'div',
      { class: 'faint' },
      activeRun(r)
        ? [t('app.start_prefix'), fmtHm(since), t('app.elapsed_mid'), el('span', { 'data-since': String(since) }, dur(Date.now() - since)), progressEl(r)]
        : [`${fmtHm(r.created_at)} → ${fmtHm(r.ended_at)}`, r.ended_at && r.started_at ? t('app.took_suffix', { d: dur(r.ended_at - r.started_at) }) : ''],
    ),
    r.cancel_outcome
      ? el(
          'div',
          { class: 'muted' },
          t('app.cancel_result', { x: OUTCOME[r.cancel_outcome] ?? r.cancel_outcome }),
          r.cancel_outcome === 'requested' ? [t('app.remaining_mid'), el('span', { 'data-until': String(r.cancel_deadline_at) }, '')] : null,
        )
      : null,
    err && (r.state !== 'cancelled' || !r.cancel_outcome) ? el('div', { class: r.state === 'cancelled' ? 'muted' : 'err' }, err) : null,
    r.state === 'unknown' ? el('div', { class: 'muted' }, t('app.not_retried')) : null,
    activeRun(r) && !r.cancel_requested_at && !isNarrow() ? el('button', { type: 'button', class: 'danger', onclick: () => cancelRunAsk(r) }, t('app.cancel_this_run')) : null,
  );
}
// ───── 보류된 요청(마스터 #352) — 받은 에이전트가 «보류: 사유»로 남겼거나 연쇄 상한에 걸려 서버가 만들지 않은 요청 ─────
function openHolds() {
  return (S.detail?.request_holds ?? []).filter((h) => !h.acked_at);
}
const HOLD_KIND = { held: t('app.hold'), chain_limit: t('app.chain_limit') };
function holdLi(h) {
  const reason = h.kind === 'chain_limit' ? t('app.chain_limit_reason') : h.reason;
  return el(
    'li',
    { class: h.acked_at ? '' : 'hold-open', 'data-hold': h.id },
    el(
      'div',
      { class: 'r1' },
      el('span', { class: `badge ${h.acked_at ? 'st-succeeded' : 'st-failed'}` }, HOLD_KIND[h.kind] ?? h.kind),
      el('b', {}, `${pname(h.requester_id)} → ${pname(h.recipient_id)}`),
      h.request_seq ? el('a', { href: `#m${h.request_seq}`, onclick: (e) => (e.preventDefault(), jumpTo(h.request_seq)) }, `#${h.request_seq}`) : null,
    ),
    el('div', { class: 'hold-reason' }, t('app.reason', { reason })),
    h.note ? el('div', { class: 'muted small hold-note' }, h.note.length > 300 ? `${h.note.slice(0, 300)}…` : h.note) : null,
    el('div', { class: 'muted small' }, `${fmtTime(h.created_at)}${h.acked_at ? t('app.acked_at_suffix', { time: fmtTime(h.acked_at) }) : ''}`),
    h.acked_at ? null : el('button', { type: 'button', class: 'hold-ack', onclick: () => ackHold(h) }, t('app.ack')),
  );
}
async function ackHold(h) {
  try {
    await api('POST', `/api/request-holds/${encodeURIComponent(h.id)}/ack`);
    announce(t('app.hold_acked'));
    await loadDetail();
  } catch (e) {
    notify(t('app.ack_failed'), e.message);
  }
}
function renderHolds() {
  const hs = S.detail?.request_holds ?? [];
  $('holds-count').textContent = hs.length ? t('app.holds_count', { open: openHolds().length, n: hs.length }) : '';
  $('holds').replaceChildren(...(hs.length ? hs.slice(0, 30).map(holdLi) : [el('li', { class: 'empty' }, t('app.none'))]));
}
function renderRunsTab() {
  renderHolds();
  const th = S.detail?.thread;
  const active = S.runs.filter(activeRun).length;
  const unknown = S.runs.filter((r) => r.state === 'unknown').length;
  $('runs-count').textContent = t('app.runs_count', { active, unknown, n: S.runs.length });
  $('runs-all').href = th ? `#runs?thread=${encodeURIComponent(th.id)}&since=` : '#runs';
  $('btn-stop-new').hidden = !th || th.invoke_paused;
  $('btn-resume').hidden = !th || !th.invoke_paused;
  $('paused-note').hidden = !th?.invoke_paused;
  $('runs').replaceChildren(...(S.runs.length ? S.runs.slice(0, 50).map(runLi) : [el('li', { class: 'empty' }, t('app.no_runs'))]));
  const w = waitingDeliveries();
  $('deliveries').replaceChildren(
    ...(w.length
      ? w.map((x) =>
          el(
            'li',
            {},
            el('div', { class: 'r1' }, el('span', { class: `badge st-${x.status}` }, x.status === 'leased' ? t('app.receiving') : t('app.pending_delivery')), el('b', {}, pname(x.recipient_id))),
            el('div', { class: 'muted' }, t('app.delivery_meta', { seq: x.message_seq, n: x.attempts })),
            el('button', { type: 'button', class: 'danger', onclick: () => cancelDeliveryAsk({ ...x, thread_id: S.cur }) }, t('app.cancel_forward')),
          ),
        )
      : [el('li', { class: 'empty' }, t('app.none'))]),
  );
}
// ───── 스레드 정리: 보관·숨김·휴지통·영구 삭제(마스터만 · 아래 분기까지 묶어 걸린다) ─────
function descendants(id) {
  const out = [];
  const walk = (p) => {
    for (const t of S.threads) if (t.parent_thread_id === p) out.push(t), walk(t.id);
  };
  walk(id);
  return out;
}
function renderStateMenu(th) {
  const st = stateOf(th);
  $('t-menu').hidden = th.kind === 'room';
  $('t-menu').open = false;
  const trash = st === 'trash';
  $('st-rename').hidden = trash;
  $('st-pin').hidden = trash || !S.me?.is_master;
  $('st-archive').hidden = trash || th.status === 'archived';
  $('st-unarchive').hidden = trash || th.status !== 'archived';
  $('st-hide').hidden = trash || !!th.hidden;
  $('st-unhide').hidden = trash || !th.hidden;
  $('st-trash').hidden = trash;
  $('st-restore').hidden = !trash;
  $('st-purge').hidden = !trash;
  const note = $('t-state-note');
  const msg = trash
    ? t('app.note_trash', { time: fmtTime(th.deleted_at) })
    : th.status === 'archived'
      ? t('app.note_archived')
      : th.hidden
        ? t('app.note_hidden')
        : '';
  note.textContent = msg;
  note.hidden = !msg;
}
const STATE_ERR = {
  runs_active: t('app.stateerr_runs_active'),
  room_locked: t('app.stateerr_room_locked'),
  thread_deleted: t('app.stateerr_thread_deleted'),
  not_in_trash: t('app.stateerr_not_in_trash'),
  descendants_not_in_trash: t('app.stateerr_descendants_not_in_trash'),
  confirm_mismatch: t('app.stateerr_confirm_mismatch'),
};
const STATE_ASK = {
  archive: { title: t('app.archive'), ok: t('app.archive'), text: t('app.archive_text') },
  hide: { title: t('app.hide_title'), ok: t('app.hide'), text: t('app.hide_text') },
  trash: { title: t('app.to_trash'), ok: t('app.to_trash'), danger: true, text: t('app.trash_text') },
};
async function setStateAsk(action) {
  const th = S.detail?.thread;
  if (!th) return;
  $('t-menu').open = false;
  const d = descendants(th.id);
  const q = STATE_ASK[action];
  if (q) {
    const ok = await ask({ ...q, text: t('app.state_ask_text', { title: th.title, branches: d.length ? t('app.and_branches', { n: d.length }) : '', text: q.text }) });
    if (!ok) return;
  }
  try {
    await api('POST', `/api/threads/${th.id}/state`, { action });
  } catch (e) {
    return notify(t('app.failed_title'), STATE_ERR[e.code] ?? e.message);
  }
  await Promise.all([loadDetail(), loadThreads()]);
}
for (const a of ['archive', 'unarchive', 'hide', 'unhide', 'trash', 'restore']) $(`st-${a}`).addEventListener('click', () => setStateAsk(a));
$('st-rename').addEventListener('click', async () => {
  const th = S.detail?.thread;
  if (!th) return;
  $('t-menu').open = false;
  const input = el('input', { type: 'text', id: 'rename-input', maxlength: '200', autocomplete: 'off', 'aria-label': t('app.new_name'), value: th.title });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) (e.preventDefault(), $('confirm-ok').click());
  });
  const asked = ask({ title: t('app.rename'), ok: t('app.rename_ok'), text: t('app.rename_text', { title: th.title }), extra: el('label', { class: 'small' }, t('app.new_name_label'), input) });
  input.focus(); // ask 는 «확인»에 초점을 둔다 — 이름 칸으로 옮긴다
  input.select();
  const ok = await asked;
  const title = input.value.trim();
  if (!ok || !title || title === th.title) return;
  try {
    await api('POST', `/api/threads/${th.id}/rename`, { title });
  } catch (e) {
    return notify(t('app.failed_title'), STATE_ERR[e.code] ?? e.message);
  }
  await Promise.all([loadDetail(), loadThreads()]);
  announce(t('app.renamed', { title }));
});
// 태그 고정(마스터만 · 마이그레이션 22 · #1937): 주제 태그만 · «고정 없음»으로 푼다
$('st-pin').addEventListener('click', async () => {
  const th = S.detail?.thread;
  if (!th) return;
  $('t-menu').open = false;
  const opts = (S.tags ?? []).filter((x) => x.kind !== 'meta' && !x.archived_at && !x.deleted_at && (!x.hidden_at || x.id === th.pinned_tag_id)).sort((a, b) => a.name.localeCompare(b.name));
  const sel = el('select', { id: 'pin-select', 'aria-label': t('app.pin_label') }, el('option', { value: '' }, t('app.pin_none')), ...opts.map((x) => el('option', { value: x.id, selected: x.id === th.pinned_tag_id }, `#${x.name}`)));
  const ok = await ask({ title: t('app.pin_title'), ok: t('app.pin_ok'), text: t('app.pin_text'), extra: el('label', { class: 'small' }, t('app.pin_label'), ' ', sel) });
  if (!ok || (sel.value || null) === (th.pinned_tag_id ?? null)) return;
  try {
    await api('POST', `/api/threads/${th.id}/pin-tag`, { tag_id: sel.value || null });
  } catch (e) {
    return notify(t('app.failed_title'), e.message);
  }
  await Promise.all([loadDetail(), loadThreads()]);
});
$('st-purge').addEventListener('click', async () => {
  const th = S.detail?.thread;
  if (!th) return;
  $('t-menu').open = false;
  const d = descendants(th.id);
  const input = el('input', { type: 'text', id: 'purge-confirm', autocomplete: 'off', 'aria-label': t('app.confirm_title_aria'), placeholder: th.title });
  const extra = el('label', { class: 'small' }, t('app.purge_type_title'), el('b', {}, th.title), input);
  const ok = await ask({
    title: t('app.purge'),
    danger: true,
    ok: t('app.purge'),
    text: t('app.purge_text', { title: th.title, branches: d.length ? t('app.and_branches', { n: d.length }) : '' }),
    extra,
  });
  if (!ok) return;
  try {
    await api('POST', `/api/threads/${th.id}/purge`, { confirm: input.value });
  } catch (e) {
    return notify(t('app.failed_title'), STATE_ERR[e.code] ?? e.message);
  }
  await loadThreads();
  location.hash = room()?.id ?? '';
});

$('btn-stop-new').addEventListener('click', async () => {
  const ok = await ask({
    title: t('app.pause_calls'),
    text: t('app.pause_calls_text'),
    ok: t('app.pause_calls'),
  });
  if (!ok) return;
  await api('POST', `/api/threads/${S.cur}/stop`, { mode: 'stop_new' }).catch((e) => notify(t('app.failed_title'), e.message));
  await Promise.all([loadDetail(), loadRuns(), loadThreads()]);
});
$('btn-resume').addEventListener('click', async () => {
  await api('POST', `/api/threads/${S.cur}/resume`).catch((e) => notify(t('app.failed_title'), e.message));
  await Promise.all([loadDetail(), loadThreads()]);
});
$('btn-cancel-current').addEventListener('click', () => cancelCurrentAsk());
async function cancelCurrentAsk() {
  const ok = await ask({
    title: t('app.cancel_current'),
    text: t('app.cancel_current_text', { n: Math.round(S.cancelAckMs / 1000) }),
    ok: t('app.cancel_all'),
    danger: true,
  });
  if (!ok) return;
  const r = await api('POST', `/api/threads/${S.cur}/stop`, { mode: 'cancel_current' }).catch((e) => (notify(t('app.failed_title'), e.message), null));
  if (r) announce(t('app.cancel_current_done', { w: r.withdrawn_deliveries ?? 0, c: r.cancelled_runs.length, r: (r.cancel_requested_runs ?? []).length }));
  await loadRuns();
}

// ───── 세션 ─────
/** 맥락 크기 표시(마스터 #283 C) — 1만 토큰 단위로 */
const ctxK = (n) =>
  t('app.tokens', {
    n:
      n < 10000
        ? n.toLocaleString(I18N.locale)
        : I18N.lang === 'ko'
          ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)}만`
          : new Intl.NumberFormat(I18N.locale, { notation: 'compact', maximumFractionDigits: 1 }).format(n),
  });
function sizeLine(cur, policy) {
  const m = cur?.metrics;
  if (!m) return t('app.not_measured');
  const parts = [];
  const tokPct = policy?.tokens && m.ctx_tokens != null ? m.ctx_tokens / policy.tokens : 0;
  const repPct = policy?.replies ? m.replies / policy.replies : 0;
  parts.push(m.ctx_tokens != null ? t('app.approx', { x: ctxK(m.ctx_tokens) }) : t('app.no_size_report'));
  parts.push(t('app.replies_n', { n: m.replies }));
  const rule = [policy?.tokens ? `${ctxK(policy.tokens)}` : null, policy?.replies ? t('app.replies_n', { n: policy.replies }) : null].filter(Boolean).join(t('app.or_sep'));
  const near = Math.max(tokPct, repPct);
  return el('span', { class: near >= 0.8 ? 'alertish' : '' }, `${parts.join(' · ')}${rule ? `${t('app.auto_rotate_rule', { rule })}${near >= 1 ? t('app.rotate_next') : near >= 0.8 ? t('app.rotate_soon') : ''}` : ''}`);
}
function renderSessionsTab() {
  const d = S.detail;
  const box = $('sessions');
  if (!d) return box.replaceChildren();
  const agents = d.members.filter((m) => m.kind === 'agent');
  if (!agents.length) return box.replaceChildren(el('p', { class: 'muted small' }, t('app.no_member_agents')));
  box.replaceChildren(
    ...agents.map((a) => {
      const all = d.sessions.filter((s) => s.agent_id === a.participant_id).sort((x, y) => y.generation - x.generation);
      const cur = all.find((s) => s.status === 'active');
      const kv = (k, v) => [el('dt', {}, k), el('dd', {}, v)];
      return el(
        'div',
        { class: 'sess' },
        el('div', { class: 's1' }, el('b', {}, a.name), cur ? el('span', { class: 'pill' }, `${t('app.active')} · ${t('app.gen_n', { n: cur.generation })}`) : el('span', { class: 'pill' }, t('app.no_session')), el('span', { class: 'spacer' }), el('button', { type: 'button', onclick: () => rotateAsk(a, cur) }, t('app.rotate_session'))),
        cur
          ? el(
              'dl',
              { class: 'kv' },
              kv(t('app.actual_model'), cur.actual_model ?? t('app.not_recorded_yet')),
              kv(t('app.runtime'), cur.runtime ?? t('app.not_recorded')),
              kv(t('app.config_version'), cur.config_version ?? t('app.not_recorded')),
              kv(t('app.gen_boundary'), cur.base_seq ? t('app.raw_after', { seq: cur.base_seq }) : t('app.from_start')),
              kv(t('app.last_delivered'), cur.last_delivered_seq ? `#${cur.last_delivered_seq}` : t('app.none')),
              kv(t('app.start'), fmtTime(cur.created_at)),
              kv(t('app.ctx_usage'), sizeLine(cur, d.rotate_policy)),
              cur.carry ? kv(t('app.carry'), t('app.carry_desc')) : null,
            )
          : el('p', { class: 'muted small' }, t('app.first_gen_note')),
        all.length
          ? el(
              'table',
              { class: 'hist' },
              el('thead', {}, el('tr', {}, el('th', {}, t('app.generation')), el('th', {}, t('app.state')), el('th', {}, t('app.reason_h')), el('th', {}, t('app.start')), el('th', {}, t('app.end')))),
              el('tbody', {}, ...all.map((s) => el('tr', {}, el('td', {}, String(s.generation)), el('td', {}, s.status === 'active' ? t('app.active') : t('app.ended')), el('td', {}, s.reason ?? ''), el('td', {}, fmtHm(s.created_at)), el('td', {}, fmtHm(s.ended_at))))),
            )
          : null,
      );
    }),
  );
}
async function rotateAsk(a, cur) {
  const kindSel = el(
    'select',
    { id: 'rotate-kind' },
    ...[
      ['오류', t('app.rot_error')],
      ['모델 변경', t('app.rot_model')],
      ['설정 변경', t('app.rot_config')],
      ['포화', t('app.rot_full')],
      ['기타', t('app.rot_other')],
    ].map(([v, label]) => el('option', { value: v }, label)),
  );
  const memo = el('input', { id: 'rotate-memo', placeholder: t('app.memo_optional'), maxlength: '300' });
  // 이어받기(마스터 #283 C): 맥락이 무거워 바꾸는 것이면 최근 글 원문 + 사서 요약을 들고 간다. 오류·모델 변경이면 빈 손이 낫다
  const carry = el('input', { type: 'checkbox', id: 'rotate-carry', checked: true });
  kindSel.value = '포화';
  kindSel.addEventListener('change', () => (carry.checked = kindSel.value === '포화' || kindSel.value === '기타'));
  const n = S.detail?.rotate_policy?.carry_messages ?? 12;
  const extra = el(
    'div',
    {},
    cur ? el('p', { class: 'small' }, t('app.ctx_now'), sizeLine(cur, S.detail?.rotate_policy)) : null,
    el('div', { class: 'row wrap' }, el('label', { class: 'small' }, t('app.rotate_reason'), kindSel), memo),
    el('label', { class: 'small' }, carry, t('app.carry_label', { n })),
  );
  const ok = await ask({
    title: t('app.rotate_title', { name: a.name }),
    text: cur ? t('app.rotate_text_cur', { g: cur.generation, next: cur.generation + 1 }) : t('app.rotate_text_new'),
    ok: t('app.rotate_session'),
    extra,
  });
  if (!ok) return;
  const reason = memo.value.trim() ? `${kindSel.value}: ${memo.value.trim()}` : kindSel.value;
  await api('POST', `/api/threads/${S.cur}/sessions/rotate`, { agent_id: a.participant_id, reason, carry: carry.checked }).catch((e) => notify(t('app.rotate_failed'), e.message));
  await Promise.all([loadDetail(), loadRuns()]);
}

// ───── 참여자 · 연결 ─────
async function loadAgents() {
  try {
    const r = await api('GET', '/api/agents');
    S.agents = new Map(r.agents.map((a) => [a.id, a]));
  } catch {}
  if (S.auxOpen && S.tab === 'people') renderPeopleTab();
}
function agentConn(id) {
  const a = S.agents.get(id);
  if (!a) return { cls: '', text: t('app.conn_unknown') };
  if (a.state === 'no_credential') return { cls: 'off', text: t('app.conn_no_token') };
  if (a.state === 'revoked') return { cls: 'off', text: `${t('app.conn_revoked')}${a.last_seen_at ? t('app.last_seen_suffix', { when: rel(a.last_seen_at) }) : ''}` };
  if (a.state === 'never') return { cls: '', text: t('app.conn_never') };
  const age = Date.now() - a.last_seen_at;
  return { cls: age < 60_000 ? 'on' : 'stale', text: t('app.last_seen', { when: age < 60_000 ? t('app.secs_ago', { n: Math.max(1, Math.floor(age / 1000)) }) : rel(a.last_seen_at) }) };
}
function renderPeopleTab() {
  $('sync-info').replaceChildren(
    el('div', {}, t('app.realtime'), el('b', {}, S.wsOpen ? t('app.ws_connected') : t('app.ws_reconnecting'))),
    el('div', { class: 'muted' }, t('app.last_sync', { time: S.lastSync ? fmtTime(S.lastSync) : t('app.none_yet') })),
  );
  const d = S.detail;
  if (!d) return $('people').replaceChildren();
  $('people').replaceChildren(
    ...d.members.map((m) => {
      const c = m.kind === 'agent' ? agentConn(m.participant_id) : { cls: 'on', text: m.participant_id === S.me?.id ? t('app.this_screen') : '' };
      return el(
        'li',
        {},
        el('span', { class: `dot ${c.cls}`, 'aria-hidden': 'true' }),
        el('span', { class: 'who' }, el('b', {}, m.name), ' ', el('span', { class: 'faint' }, m.kind === 'agent' ? t('app.agent') : t('app.master')), el('div', { class: 'muted' }, c.text)),
        el('span', { class: 'faint' }, [m.can_read ? t('app.perm_read') : '', m.can_post ? t('app.perm_post') : '', m.can_invoke ? t('app.perm_invoke') : ''].filter(Boolean).join('·')),
      );
    }),
  );
}
setInterval(() => {
  if (S.auxOpen && S.tab === 'people' && !$('app-view').hidden) loadAgents();
}, 15000);

// ───── 스레드 생성 2단계 ─────
async function openFork(seq, opts = {}) {
  if (!S.detail) return;
  // 후보는 대화 전체 — 화면에 안 불러온 옛 글까지(«분기 시점까지 전부»가 옛 글을 빠뜨리지 않게 · 마스터 #1732). 옛 글이 없으면 기다리지 않는다
  const th = S.cur;
  const older = S.hasOlder ? await olderHistory().catch(() => null) : [];
  if (th !== S.cur) return;
  if (older === null) {
    notify(t('app.new_thread'), t('app.load_failed'));
    return;
  }
  const cands = [...S.context, ...older, ...S.messages].sort((a, b) => a.seq - b.seq);
  if (!cands.length) {
    notify(t('app.new_thread'), t('app.fork_no_messages'));
    return;
  }
  S.fork = {
    source: S.cur,
    sourceTitle: S.detail.thread.title,
    cands,
    point: seq ?? cands[cands.length - 1].seq,
    preset: 'upto',
    picked: null,
    key: null,
    sig: null,
    busy: false,
    back: document.activeElement,
  };
  $('fork-title').value = opts.title ?? '';
  $('fork-error').hidden = true;
  $('fork-modal').hidden = false;
  forkStep(1);
}
function forkStep(n) {
  const f = S.fork;
  $('fork-stepno').textContent = `${n} / 2`;
  $('fork-step1').hidden = n !== 1;
  $('fork-step2').hidden = n !== 2;
  if (n === 1) {
    $('fork-parent').textContent = t('app.parent_label', { name: S.detail.thread.kind === 'room' ? t('app.main_room') : pathOf(S.detail.thread) });
    $('fork-points').replaceChildren(
      ...f.cands.map((m) => {
        const r = el('input', { type: 'radio', name: 'fork-point', value: String(m.seq), checked: m.seq === f.point, 'aria-label': t('app.set_branch_point_aria', { seq: m.seq }) });
        r.addEventListener('change', () => {
          f.point = m.seq;
          f.picked = null;
          for (const p of $('fork-points').querySelectorAll('.pick')) p.classList.toggle('sel', p.dataset.seq === String(m.seq));
          syncForkNext();
        });
        return el('label', { class: `pick${m.seq === f.point ? ' sel' : ''}`, 'data-seq': String(m.seq) }, r, pickBody(m), el('span', { class: 'tag' }, t('app.set_branch_point')));
      }),
    );
    const sel = $('fork-points').querySelector('.pick.sel');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
    syncForkNext();
    $('fork-title').focus();
  } else renderForkStep2();
}
function pickBody(m) {
  return el(
    'span',
    { class: 'pm' },
    el('span', { class: 'ph' }, el('b', {}, pname(m.author_id)), el('span', {}, `#${m.seq}`), el('span', {}, fmtTime(m.created_at)), S.context.some((c) => c.seq === m.seq) ? el('span', {}, t('app.inherited_ctx')) : null),
    el('span', { class: 'pb' }, m.body),
  );
}
function syncForkNext() {
  $('fork-next').disabled = !$('fork-title').value.trim() || !S.fork?.point;
}
$('fork-title').addEventListener('input', syncForkNext);
$('fork-title').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !$('fork-next').disabled) forkStep(2);
});
$('fork-next').addEventListener('click', () => forkStep(2));
$('fork-back').addEventListener('click', () => forkStep(1));
function closeFork() {
  $('fork-modal').hidden = true;
  // 새 주제 창을 취소하면 맡길 글은 지금 대화의 글쓰기 칸으로
  const pc = S.pendingCompose;
  S.pendingCompose = null;
  const back = S.fork?.back;
  S.fork = null;
  if (pc) fillCompose(pc.text, pc.to);
  else if (back && back.focus) back.focus();
}
$('fork-cancel').addEventListener('click', closeFork);
$('fork-x').addEventListener('click', closeFork);
for (const r of document.querySelectorAll('input[name=fork-preset]'))
  r.addEventListener('change', () => {
    S.fork.preset = r.value;
    if (r.value !== 'pick') S.fork.picked = null;
    renderForkStep2();
  });
$('fork-recent-n').addEventListener('input', () => {
  S.fork.preset = 'recent';
  S.fork.picked = null;
  renderForkStep2();
});
function forkRange() {
  const f = S.fork;
  const upto = f.cands.filter((m) => m.seq <= f.point);
  if (f.preset === 'pick' && f.picked) return new Set([...f.picked, f.point]);
  if (f.preset === 'recent') {
    const n = Math.max(1, Math.floor(Number($('fork-recent-n').value) || 1));
    return new Set(upto.slice(-n).map((m) => m.seq));
  }
  return new Set(upto.map((m) => m.seq));
}
function renderForkStep2() {
  const f = S.fork;
  for (const r of document.querySelectorAll('input[name=fork-preset]')) r.checked = r.value === f.preset;
  const pm = f.cands.find((m) => m.seq === f.point);
  const dr = S.detail.thread.default_recipient;
  const agents = S.detail.members.filter((m) => m.kind === 'agent');
  const drSel = el(
    'select',
    { id: 'fork-dr', 'aria-label': t('app.default_recipient') },
    el('option', { value: '' }, t('app.same_as_parent', { x: dr ? pname(dr) : t('app.none') })),
    ...agents.map((a) => el('option', { value: a.participant_id, selected: f.dr === a.participant_id }, a.name)),
  );
  drSel.addEventListener('change', () => (f.dr = drSel.value || null));
  const kv = (k, ...v) => [el('dt', {}, k), el('dd', {}, ...v)];
  $('fork-summary').replaceChildren(
    ...kv(t('app.title'), $('fork-title').value.trim()),
    ...kv(t('app.parent'), S.detail.thread.kind === 'room' ? t('app.main_room') : pathOf(S.detail.thread)),
    ...kv(t('app.branch_point_msg'), `#${pm.seq} · ${fmtTime(pm.created_at)} · ${pname(pm.author_id)}`),
    ...kv(t('app.participating_agents'), t('app.same_as_parent', { x: agents.map((a) => a.name).join(', ') || t('app.none') })),
    ...kv(t('app.default_recipient'), drSel),
  );
  const inc = forkRange();
  const upto = f.cands.filter((m) => m.seq <= f.point);
  $('fork-count').replaceChildren(t('app.fork_count_pre'), el('b', {}, String(inc.size)), t('app.fork_count_post'));
  $('fork-include').replaceChildren(
    ...upto.map((m) => {
      const isPoint = m.seq === f.point;
      const cb = el('input', { type: 'checkbox', value: String(m.seq), checked: inc.has(m.seq), disabled: isPoint, 'aria-label': t('app.include_aria', { seq: m.seq }) });
      cb.addEventListener('change', () => {
        const cur = forkRange();
        if (cb.checked) cur.add(m.seq);
        else cur.delete(m.seq);
        f.preset = 'pick';
        f.picked = cur;
        renderForkStep2();
      });
      return el('label', { class: `pick${inc.has(m.seq) ? ' sel' : ''}` }, cb, pickBody(m), isPoint ? el('span', { class: 'tag' }, t('app.branch_point')) : null);
    }),
  );
  $('fork-go').disabled = inc.size === 0 || f.busy;
}
const FORK_ERR = {
  bad_fork_point: t('app.forkerr_bad_fork_point'),
  bad_include: t('app.forkerr_bad_include'),
  no_thread: t('app.forkerr_no_thread'),
  client_key_reused: t('app.forkerr_client_key_reused'),
  bad_recipient: t('app.forkerr_bad_recipient'),
};
$('fork-go').addEventListener('click', submitFork);
async function submitFork() {
  const f = S.fork;
  if (!f || f.busy) return;
  const include = [...forkRange()].sort((a, b) => a - b);
  const body = { from_seq: f.point, title: $('fork-title').value.trim(), include, default_recipient: f.dr || undefined };
  const sig = JSON.stringify([f.source, body]);
  // 같은 내용의 재시도는 같은 요청 식별자로 — 서버가 스레드를 하나만 만든다
  if (sig !== f.sig) {
    f.sig = sig;
    f.key = newKey();
  }
  f.busy = true;
  $('fork-go').disabled = true;
  $('fork-error').hidden = true;
  try {
    const r = await api('POST', `/api/threads/${f.source}/fork`, { ...body, client_key: f.key });
    f.busy = false;
    const pc = S.pendingCompose;
    S.pendingCompose = null;
    closeFork();
    await loadThreads();
    if (pc) {
      history.replaceState(null, '', `${location.pathname}#${r.thread.id}`);
      lastHash = location.hash;
      await route();
      fillCompose(pc.text, pc.to);
    } else location.hash = r.thread.id;
  } catch (err) {
    f.busy = false;
    if (err.code === 'client_key_reused') f.sig = null;
    const msg = err.status ? FORK_ERR[err.code] ?? `${err.message}` : t('app.fork_no_response');
    const box = $('fork-error');
    box.hidden = false;
    box.replaceChildren(
      el('b', {}, t('app.fork_failed')),
      el('div', {}, msg),
      el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => forkStep(1) }, t('app.back')), el('button', { type: 'button', id: 'fork-retry', class: 'primary', onclick: submitFork }, t('app.retry_again'))),
    );
    $('fork-go').disabled = false;
  }
}
$('fork-btn').addEventListener('click', () => openFork());

// ───── 보내기: 전송 중 · 완료 · 실패 · 미확인 ─────
function newKey() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
async function send(item) {
  item.state = 'sending';
  item.error = null;
  renderOutbox();
  try {
    // 첨부를 먼저 올린다(다시 시도하면 못 올린 것만) — 메시지는 다 올라간 뒤에 묶어서 한 번에 쓴다
    const files = item.files ?? [];
    item.uploads ??= [];
    for (let i = 0; i < files.length; i++) {
      if (item.uploads[i]) continue;
      item.upNote = t('app.uploading', { i: i + 1, n: files.length });
      renderOutbox();
      try {
        const u = await api('POST', `/api/uploads?name=${encodeURIComponent(files[i].name)}`, undefined, files[i]);
        item.uploads[i] = u.upload.id;
      } catch (e) {
        if (e.status) {
          e.message = t('app.att_error', { name: files[i].name, msg: e.status === 413 ? t('app.over_20mb') : e.message });
          e.att = true; // 첨부 오류 표시(실패 칸에 그대로 보인다)
        }
        throw e;
      }
    }
    item.upNote = null;
    if (files.length) item.payload.attachments = item.uploads;
    const r = await api('POST', `/api/threads/${item.thread}/messages`, item.payload);
    item.seq = r.message.seq;
    item.target = r.target;
    if (item.payload.recipients.length && !r.invoke_paused) markAwait(r.message.thread_id ?? item.thread, r.message.seq);
    S.sentKeys.add(item.payload.client_key);
    item.state = 'stored'; // 저장 확인. 목록에서 그 seq 를 받으면 «전송 완료»로 바뀌고 사라진다
    announce(t('app.sent_to', { title: r.target?.title ?? '' }));
    if (r.invoke_paused && item.payload.recipients.length) notify(t('app.saved_only'), t('app.saved_only_text'));
  } catch (err) {
    if (!err.status || err.status >= 500 || err.status === 408) {
      // 응답을 못 받았다 — 저장됐는지 모른다. 같은 client_key 로 다시 물어 확인한다
      item.state = 'unknown';
      item.error = err.status ? t('app.server_error', { status: err.status }) : t('app.no_response');
      announce(t('app.send_unknown'));
    } else {
      item.state = 'failed';
      item.error = (err.att ? err.message : SEND_ERR[err.code]) ?? err.message;
      item.retryable = err.status === 429;
      announce(t('app.send_failed_msg', { error: item.error }));
    }
  }
  renderOutbox();
  if (item.thread === S.cur) await fetchNew().catch(() => {});
  loadRuns().catch(() => {});
}
/** 목록에 실제로 들어온 것은 내보낸 칸에서 걷는다 */
function settleOutbox() {
  const before = S.outbox.length;
  S.outbox = S.outbox.filter((x) => !(x.state === 'stored' && x.thread === S.cur && S.seen.has(x.seq)));
  if (S.outbox.length !== before) {
    // 걷힌 것은 메시지 행에 «✓ 전송 완료»로 보인다 — 행을 다시 그린다
    for (const m of S.messages) if (S.sentKeys.has(m.client_key)) {
      const old = $(`m${m.seq}`);
      if (old && !old.querySelector('.sendst')) old.replaceWith(msgEl(m, false));
    }
  }
  renderOutbox();
}
function renderOutbox() {
  const items = S.outbox.filter((x) => x.thread === S.cur);
  $('pending').replaceChildren(
    ...items.map((x) => {
      let st;
      if (x.state === 'sending') st = el('span', { class: 'sendst wait' }, x.upNote ? `${x.upNote}…` : t('app.sending'));
      else if (x.state === 'stored') st = el('span', { class: 'sendst wait' }, t('app.stored_wait'));
      else if (x.state === 'unknown')
        st = el(
          'div',
          { class: 'local-state unknown' },
          el('b', { class: 'sendst unknown' }, t('app.send_unknown')),
          t('app.unknown_explain', { error: x.error }),
          el('button', { type: 'button', class: 'retry', onclick: () => send(x) }, t('app.check_again')),
          el('button', { type: 'button', onclick: () => reconnectNow() }, t('app.reconnect_recover')),
          el('button', { type: 'button', onclick: () => dropItem(x) }, t('app.discard')),
        );
      else
        st = el(
          'div',
          { class: 'local-state failed' },
          el('b', { class: 'sendst failed' }, t('app.send_failed')),
          x.error,
          x.retryable ? el('button', { type: 'button', class: 'retry', onclick: () => send(x) }, t('app.retry')) : el('span', { class: 'faint' }, t('app.same_result')),
          el('button', { type: 'button', onclick: () => editItem(x) }, t('app.edit')),
          el('button', { type: 'button', onclick: () => dropItem(x) }, t('app.discard')),
        );
      return el(
        'article',
        { class: 'msg mine local', 'data-key': x.payload.client_key },
        el('span', { class: 'avatar', 'aria-hidden': 'true' }, S.me ? initials(S.me.id) : t('app.me')),
        el(
          'div',
          { class: 'main' },
          el('div', { class: 'head' }, el('b', {}, S.me?.name ?? t('app.me')), el('span', { class: 'badge' }, KIND[x.payload.source_kind]), x.payload.recipients.length ? el('span', {}, `→ ${x.payload.recipients.map(pname).join(', ')}`) : null, x.state === 'sending' || x.state === 'stored' ? st : null),
          el('div', { class: 'body' }, x.payload.body),
          x.files?.length ? el('div', { class: 'small faint' }, `📎 ${x.files.map((f) => f.name).join(', ')}`) : null,
          x.state === 'unknown' || x.state === 'failed' ? st : null,
        ),
      );
    }),
  );
  if (items.length) syncEmpty();
}
function dropItem(x) {
  S.outbox = S.outbox.filter((y) => y !== x);
  renderOutbox();
}
function editItem(x) {
  dropItem(x);
  $('body').value = x.payload.body;
  for (const x2 of S.attach) if (x2.url) URL.revokeObjectURL(x2.url);
  S.attach = [];
  addFiles(x.files ?? []);
  $('body').focus();
}
$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('send-btn').disabled) return;
  const body = $('body').value;
  if ((!body.trim() && !S.attach.length) || !S.cur) return;
  const recipients = selectedRecipients();
  // 받는 쪽을 안 고른 채 보내면 막는다(마스터 #271) — 에이전트를 고르거나 «메모»로 «아무에게도 안 보냄»을 밝힌다
  if (!recipients.length && !memoChosen() && $('recipients').querySelector('input[data-agent]')) {
    const note = $('rcpt-note');
    if (note) {
      note.textContent = t('app.no_recipient_warn');
      note.classList.add('rcpt-warn');
    }
    $('recipients').querySelector('input[data-memo]')?.focus();
    return;
  }
  const payload = {
    client_key: newKey(),
    body,
    source_kind: $('source-kind').value,
    input_mode: 'text',
    recipients,
    reply_to_seq: S.replyTo ?? undefined,
    call_budget: recipients.length ? Number($('budget').value) : undefined,
  };
  const files = S.attach.map((x) => x.file);
  for (const x of S.attach) if (x.url) URL.revokeObjectURL(x.url);
  S.attach = [];
  renderAttach();
  // 대상은 지금 화면의 대화 — 요청 URL 에 박혀 서버가 그 대화에만 저장한다
  const item = { thread: S.cur, payload, files, state: 'sending' };
  S.outbox.push(item);
  $('body').value = '';
  renderTagPick();
  S.prefillTo = null;
  // 메모는 한 번만 — 보낸 뒤 수신 대상을 직전 대화 상대로 되돌린다(마스터 #1535). 사람에게 보낸 것은 그대로 둔다
  if (memoChosen()) {
    S.rcptPick = null;
    renderRecipients();
  } else if (recipients.length) S.rcptPick = { thread: S.cur, to: recipients, memo: false };
  syncMore();
  clearReply();
  $('empty-thread').hidden = true;
  scrollBottom();
  await send(item);
});
// Enter·Ctrl+Enter = 보내기 · Shift+Enter = 줄바꿈(마스터 #271). 한글 조합 중의 Enter 는 글자 확정이라 보내지 않는다
// 터치 키보드(마우스 없는 폰·태블릿)는 Enter = 줄바꿈 · 보내기는 «보내기» 단추로만(마스터 #1618) — 화면 키보드에는 Shift+Enter 가 없다.
// 키보드의 Enter 키 모양도 맞춘다(enterkeyhint: 터치 «↵ 줄바꿈» · 그 밖 «전송»). 붙인 실물 키보드의 Ctrl+Enter 는 그대로 보낸다
// 폴드·S펜 폰처럼 «hover: hover»를 내는 폰도 있어(마스터 #2096) 모바일 브라우저 표지도 터치로 본다
const mobileUA = () => navigator.userAgentData?.mobile === true || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? '');
const touchKeys = () => (typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches) || mobileUA();
// 커서가 첫 줄 태그 줄(«#A #B ␣»만의 줄) 끝에 있나 — 태그만으로는 보낼 글이 아니니 Enter 는 줄바꿈(마스터 #2096)
function onHeadTagLineEnd(ta) {
  const pos = ta.selectionStart;
  if (pos !== ta.selectionEnd) return false;
  const v = ta.value;
  const nl = v.indexOf('\n', pos);
  if (v.slice(pos, nl < 0 ? v.length : nl).trim() !== '') return false;
  const h = headTagLine(v);
  if (h.idx < 0) return false;
  const lineStart = h.lines.slice(0, h.idx).reduce((n, l) => n + l.length + 1, 0);
  return pos >= lineStart && pos <= lineStart + h.lines[h.idx].length;
}
function syncEnterMode() {
  const b = $('body');
  const touch = touchKeys();
  b.setAttribute('enterkeyhint', touch ? 'enter' : 'send');
  const key = touch ? 'html.composer.placeholderTouch' : 'html.composer.placeholder';
  b.setAttribute('data-i18n-attr', `placeholder:${key}`);
  b.placeholder = t(key);
}
syncEnterMode();
window.__syncEnterMode = syncEnterMode; // 시험용
if (typeof matchMedia === 'function') matchMedia('(hover: none) and (pointer: coarse)').addEventListener?.('change', syncEnterMode);
$('body').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing || e.keyCode === 229) return;
  if (touchKeys() && !e.ctrlKey && !e.metaKey) return; // 줄바꿈은 브라우저 기본 동작
  if (!e.ctrlKey && !e.metaKey && onHeadTagLineEnd(e.target)) return; // 태그 줄 끝의 Enter 는 줄바꿈
  e.preventDefault();
  $('composer').requestSubmit();
});

// ───── 상단 띠: 재접속 중 / 대량 메시지 복구 중 / 전체 재조회 필요 / 복구 완료 ─────
let bannerTimer = null;
function setBanner(kind, text, pct, action) {
  clearTimeout(bannerTimer);
  const b = $('banner');
  if (!kind) {
    b.hidden = true;
    return;
  }
  b.hidden = false;
  b.className = `banner ${kind === 'done' ? 'ok' : kind === 'full' ? 'bad' : 'warn'}`;
  b.dataset.state = kind;
  b.replaceChildren(el('b', {}, { reconnect: t('app.banner_reconnect'), bulk: t('app.banner_bulk'), full: t('app.banner_full'), done: t('app.banner_done') }[kind]), el('span', {}, text ?? ''), action ?? null);
  if (pct != null) {
    const bar = el('span');
    bar.style.width = `${Math.round(pct)}%`;
    b.append(el('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': String(Math.round(pct)), 'aria-valuemin': '0', 'aria-valuemax': '100' }, bar));
  }
  if (kind === 'done') bannerTimer = setTimeout(() => setBanner(null), 4000);
}
/** 다시 붙은 뒤 복구: 기준점(지금 서버의 마지막 seq)까지 커서로 묶음 조회, 끝나면 순서·중복을 검사한다 */
async function recover() {
  await loadThreads().catch(() => {});
  queueLive();
  refreshRunsPage();
  refreshAdminPage(null);
  onDelegationNotice(); // 끊긴 동안 놓친 위임 알림
  if (!S.cur) return;
  const th = S.cur;
  let baseline = null;
  try {
    const d = await api('GET', `/api/threads/${th}`);
    if (th !== S.cur) return;
    baseline = d.thread.last_seq ?? 0;
    S.detail = d;
    renderHead();
    renderRecipients();
  } catch {
    return;
  }
  const show = S.everConnected;
  if (S.cursor > baseline) {
    // 서버가 우리 커서보다 뒤에 있다(DB 를 백업으로 되돌린 경우 등) — 커서가 무효. 처음부터 다시 읽는다
    setBanner('full', t('app.server_shorter'));
    await reloadMessages();
    setBanner('done', t('app.reloaded_n', { n: S.messages.length }));
    return;
  }
  const start = S.cursor;
  let bulk = false;
  const added = await fetchNew((n, cursor, more) => {
    if (more && !bulk && show) bulk = true;
    if (bulk) setBanner('bulk', t('app.received_n', { n }), baseline > start ? ((cursor - start) / (baseline - start)) * 100 : 100);
  }).catch(() => null);
  if (added === null) return;
  // 복구 검증: seq 오름차순 · 중복 없음 — 어긋나면 전체 재조회
  const ok = S.messages.every((m, i) => i === 0 || S.messages[i - 1].seq < m.seq) && new Set(S.messages.map((m) => m.seq)).size === S.messages.length;
  if (!ok) {
    setBanner('full', t('app.list_mismatch'));
    await reloadMessages();
  }
  await Promise.all([loadRuns(), loadContext()]).catch(() => {});
  if (show) setBanner('done', added ? t('app.missing_received', { n: added }) : t('app.no_missing'));
  // 응답을 못 받은 전송은 같은 요청 식별자로 다시 확인한다
  for (const x of S.outbox.filter((x) => x.state === 'unknown')) send(x);
}

// ───── WebSocket: 알림만. 끊기면 물러서며 다시 붙고, 붙으면 커서 이후를 다시 읽는다 ─────
function setConn(on, text) {
  const c = $('conn');
  c.className = `conn ${on ? 'on' : 'off'}`;
  c.textContent = text;
}
let pingTimer = null;
let retryTimer = null;
function connectWs() {
  if (S.ws && (S.ws.readyState === WebSocket.OPEN || S.ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(retryTimer);
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${BS_BASE}/ws`);
  S.ws = ws;
  setConn(false, t('app.connecting'));
  ws.onopen = () => {
    S.wsBackoff = 1000;
    S.wsOpen = true;
    setConn(true, t('app.connected'));
    clearInterval(pingTimer);
    pingTimer = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"t":"ping"}'), 25000);
  };
  ws.onmessage = (ev) => {
    let n;
    try {
      n = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (n.t === 'hello') {
      recover().finally(() => (S.everConnected = true));
    } else if (n.t === 'msg' && n.thread_id === S.cur) {
      if (S.seen.has(n.seq)) reloadMessages();
      else fetchNew();
      if (S.mode === 'tag' && S.tagCur) showTag(S.tagCur).catch(() => {});
      tagsSoon();
      loadThreads().catch(() => {});
      loadRuns().catch(() => {}); // 새 글이 전달(전달 대기)을 만들었을 수 있다
      refreshRunsPage();
    } else if (n.t === 'msg') {
      loadThreads().catch(() => {});
      tagsSoon();
      refreshRunsPage();
      if (S.mode === 'tag' && S.tagCur) showTag(S.tagCur).catch(() => {});
    } else if (n.t === 'tag') {
      loadTags()
        .then(() => S.mode === 'tag' && S.tagCur && showTag(S.tagCur))
        .catch(() => {});
    } else if (n.t === 'delivery' || n.t === 'run') {
      if (n.thread_id === S.cur) runsSoon();
      queueLive();
      refreshRunsPage();
    } else if (n.t === 'thread') {
      if (room() && n.thread_id === room().id) S.roomDirty = true;
      loadThreads().catch(() => {});
      refreshAdminPage(n.thread_id);
      if (n.thread_id === S.cur) {
        loadDetail().catch(() => {});
        loadRuns().catch(() => {}); // 전달 대기를 거뒀을 수 있다
      }
      refreshRunsPage();
    } else if (n.t === 'modules') {
      onModulesNotice();
    } else if (n.t === 'delegation') {
      onDelegationNotice();
    } else if (n.t === 'question') {
      onQuestionNotice(n);
    }
    modCall('onNotice', n); // 모듈 알림(대면 'face' 등) — 모든 알림이 간다
  };
  ws.onclose = () => {
    clearInterval(pingTimer);
    S.wsOpen = false;
    if ($('app-view').hidden) return;
    const secs = Math.round(S.wsBackoff / 1000);
    setConn(false, t('app.disconnected_retry', { n: secs }));
    if (S.cur) setBanner('reconnect', t('app.ws_lost_banner', { n: secs }), null, el('button', { type: 'button', onclick: reconnectNow }, t('app.reconnect_now')));
    retryTimer = setTimeout(retryConnect, S.wsBackoff);
    S.wsBackoff = Math.min(S.wsBackoff * 2, 30000);
  };
}
async function retryConnect() {
  // 세션이 끊겼는지 REST 로 확인(401 이면 로그인 화면)
  try {
    const me = await api('GET', '/api/me');
    noteServerVersion(me); // 배포로 서버가 바뀌었으면 «새로 고침 필요»(마스터 #2269)
    connectWs();
  } catch (e) {
    if (e.status === 401 || $('app-view').hidden) return;
    retryTimer = setTimeout(retryConnect, S.wsBackoff);
    S.wsBackoff = Math.min(S.wsBackoff * 2, 30000);
  }
}
function reconnectNow() {
  S.wsBackoff = 1000;
  if (S.ws && S.ws.readyState === WebSocket.OPEN) return recover();
  retryConnect();
}
/** 첨부가 붙는 등 기존 메시지가 바뀌면 통째로 다시 */
async function reloadMessages() {
  S.messages = [];
  S.seen = new Set();
  S.cursor = 0;
  S.hasOlder = false;
  S.olderLoading = null;
  runLineSig = new WeakMap();
  $('messages').replaceChildren();
  await fetchNew();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('app-view').hidden) {
    connectWs();
    recover();
    if (clearSeenAwait()) renderList();
  }
});
window.addEventListener('online', () => reconnectNow());

// ───── 키보드: Alt+1~9 수신 대상 켜고 끄기(칩 순서) · Alt+0 전체 · Esc 닫기 → 닫을 게 없으면 현재 실행 취소 ─────
// 2026-10-12 마스터 #70: 목록·메시지·작성란 이동 단축키를 걷고 수신 대상 고르기로. 숫자는 e.code 로 본다(Mac 의 Option+숫자는 다른 글자를 낸다)
document.addEventListener('keydown', (e) => {
  const digit = /^Digit([0-9])$/.exec(e.code ?? '')?.[1] ?? (/^[0-9]$/.test(e.key) ? e.key : null);
  if (e.altKey && !e.ctrlKey && !e.metaKey && digit !== null) {
    const box = $('recipients');
    const input = digit === '0' ? box.querySelector('input[data-all]') : box.querySelectorAll('input[data-agent]')[Number(digit) - 1];
    if (!input || $('app-view').hidden || !$('confirm').hidden) return;
    e.preventDefault();
    input.checked = !input.checked;
    onChip(input);
  } else if (e.key === 'Escape') {
    if (e.isComposing) return;
    if (!$('confirm').hidden) confirmResolve && confirmResolve(false);
    else if (!$('fork-modal').hidden) closeFork();
    else if (document.body.classList.contains('show-sidebar')) setDrawer(false);
    else if (S.auxOpen && auxOverlays()) setAux(false);
    else if (S.mode === 'audit' && S.auOpen) closeAuditDetail();
    // 보낸 글 취소(마스터 #475) — 닫을 게 없고 이 대화에 안 나간 전달이나 대기·실행 중인 실행이 있을 때만 · 확인 창(Enter 확인 · Esc 그만)
    else if (S.mode === 'convo' && S.cur && !$('app-view').hidden && (S.runs.some(activeRun) || S.deliveries.some((x) => x.status === 'pending' || x.status === 'leased'))) {
      e.preventDefault();
      cancelCurrentAsk();
    }
  }
});
// 좁은 화면 아래 시트가 작성란을 가리지 않게: 작성란 높이를 CSS 변수로
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => document.documentElement.style.setProperty('--composer-h', `${$('composer').offsetHeight}px`)).observe($('composer'));
}
if (typeof matchMedia === 'function') {
  const onMq = () => {
    syncSendable();
    syncBackdrop();
    if (S.mode === 'runs' && S.runsPane === 'list') renderRunsTable();
    if (S.mode === 'audit') renderAuditTable();
    if (S.mode === 'members') renderMembers();
    if (S.mode === 'agents') renderConnections();
    if (S.mode === 'modules') renderModules();
    if (S.mode === 'convo') {
      renderRunLines();
      if (S.auxOpen && S.tab === 'runs') renderRunsTab();
    }
  };
  for (const q of ['(max-width: 760px)', '(max-width: 999px)', '(max-width: 1279px)']) {
    const mq = matchMedia(q);
    if (mq.addEventListener) mq.addEventListener('change', onMq);
  }
}

/** 켠 선택 모듈(docs/MODULES.md)을 화면에 — 꺼진 모듈의 자리는 안 그린다(선점 메뉴·탭 = delegations) */
function applyModules(list) {
  S.modules = new Set(list ?? []);
  const dlgOn = S.modules.has('delegations');
  document.querySelector('.menu-item[data-menu="claims"]').hidden = !dlgOn;
  $('tabbtn-claims').hidden = !dlgOn;
  // 모듈 관리는 마스터만(서버도 403)
  document.querySelector('.menu-item[data-menu="modules"]').hidden = !S.me?.is_master;
}
/** 모듈 설치/제거 알림(마스터 #2098) — /api/me 를 다시 받아 단추를 다시 그린다 · 대화는 다시 연다(대면·합치기 단추) */
let modulesTimer = null;
function onModulesNotice() {
  clearTimeout(modulesTimer);
  modulesTimer = setTimeout(async () => {
    let me;
    try {
      me = await api('GET', '/api/me');
    } catch {
      return;
    }
    const before = [...(S.modules ?? [])].join(',');
    const uiBefore = window.bsModules.mounted().join(',');
    applyModules(me.modules);
    if (!S.modules.has('delegations') && S.tab === 'claims') setAux(S.auxOpen, 'runs');
    if (S.mode === 'modules') loadModules();
    await syncModuleUi(); // 화면 조각을 붙이거나 뗀다 — 새로 고치지 않는다(관리 화면이 먼저 S.modules 를 갈았어도 조각은 여기서 맞춘다)
    if ([...S.modules].join(',') === before && window.bsModules.mounted().join(',') === uiBefore) return;
    if (S.mode === 'convo' && S.cur) loadDetail().catch(() => {});
    if (S.tab === 'claims' && S.auxOpen && S.modules.has('delegations')) onDelegationNotice();
  }, 150);
}

// ───── 모듈 화면 손잡이(v0.54.0 · 마스터 #2098 · docs/MODULES.md «모듈 만드는 법») ─────
// 설치된 모듈의 화면 조각은 서버가 GET /modules/ 로 낸다({id, version, scripts, styles, html, i18n}). 여기서
//   ① 사전을 더하고(I18N.add — core 키는 안 덮음) ② html 의 <template data-slot="이름"> 을 index.html 의 .mod-slot[data-slot=이름] 에 붙이고
//   ③ css 를 <link> 로 붙이고 ④ 스크립트를 한 번 읽는다 — 스크립트는 window.bsModules.register({ id, setup(core) }) 를 부른다.
// setup(core) 는 모듈마다 한 번 불리고 손잡이(hooks)를 돌려준다. 제거되면 unmount → 조각·css 를 떼고, 다시 설치되면 다시 붙이고 mount(스크립트는 다시 안 읽음).
// 손잡이: mount() · unmount() · onThreadOpen(id) · onDetail(detail) · onMessages() · onNotice(n) · recipients(detail) → 노드 배열이면 받는 이 칸을 쥠.
const MOD_UI = new Map(); // id → { id, version, def, hooks, parts: [[slot, Node[]]], links: Node[], mounted }
window.bsModules = {
  /** 모듈 스크립트가 부른다 — { id, setup(core) → hooks } */
  register(def) {
    const m = def && MOD_UI.get(def.id);
    if (m && !m.def) m.def = def;
  },
  /** 지금 붙어 있는 모듈 화면 id(시험·디버그용) */
  mounted: () => [...MOD_UI.values()].filter((m) => m.mounted).map((m) => m.id),
};
/** 모듈이 쓰는 core 손잡이 — 이 목록 밖의 core 전역에 기대지 않는다(모듈 스크립트는 따로 읽힌다) */
function modCore() {
  return { S, $, el, t, api, ask, notify, announce, pname, fillBody, isPlain, fmtHm, ensureSeq, loadOlder, loadDetail, renderRecipients };
}
const modHooks = () => [...MOD_UI.values()].filter((m) => m.mounted && m.hooks).map((m) => m.hooks);
/** 붙은 모듈 모두에 알린다 — 한 모듈의 오류가 core 를 멈추지 않게 */
function modCall(name, ...args) {
  for (const h of modHooks())
    try {
      h[name]?.(...args);
    } catch (e) {
      console.error(`module hook ${name}`, e);
    }
}
/** 처음으로 값을 돌려준 모듈의 값(없으면 null) */
function modFirst(name, ...args) {
  for (const h of modHooks()) {
    let r = null;
    try {
      r = h[name]?.(...args);
    } catch (e) {
      console.error(`module hook ${name}`, e);
    }
    if (r) return r;
  }
  return null;
}
/** 스크립트 읽기 — 브라우저는 <script src>(CSP script-src 'self') · jsdom 시험은 window.BS_LOAD_SCRIPT 로 바꿔 낀다 */
function modLoadScript(src) {
  if (window.BS_LOAD_SCRIPT) return window.BS_LOAD_SCRIPT(src);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = res;
    s.onerror = () => rej(new Error(`module script ${src}`));
    document.head.append(s);
  });
}
async function modMount(man) {
  let m = MOD_UI.get(man.id);
  if (!m) {
    m = { id: man.id, version: man.version, def: null, hooks: null, parts: [], links: [], mounted: false };
    MOD_UI.set(man.id, m);
    I18N.add(man.i18n);
    const tpl = document.createElement('template');
    tpl.innerHTML = man.html || ''; // 서버가 이 저장소의 모듈 폴더에서 낸 조각(바깥 코드 아님)
    for (const part of tpl.content.querySelectorAll('template[data-slot]')) {
      const frag = part.content.cloneNode(true);
      I18N.apply(frag);
      m.parts.push([part.dataset.slot, [...frag.childNodes]]);
    }
    m.links = (man.styles ?? []).map((href) => el('link', { rel: 'stylesheet', href: BS_BASE + href, 'data-module': man.id }));
  }
  if (m.mounted) return;
  for (const [slot, nodes] of m.parts) document.querySelector(`.mod-slot[data-slot="${slot}"]`)?.append(...nodes);
  document.head.append(...m.links);
  if (!m.def) for (const src of man.scripts ?? []) await modLoadScript(BS_BASE + src);
  if (!m.def) throw new Error(`module ${man.id}: bsModules.register 가 불리지 않음`);
  m.hooks ??= m.def.setup?.(modCore()) ?? {};
  m.mounted = true;
  m.hooks.mount?.();
}
function modUnmount(m) {
  try {
    m.hooks?.unmount?.();
  } catch (e) {
    console.error('module unmount', e);
  }
  for (const [, nodes] of m.parts) for (const n of nodes) n.remove();
  for (const l of m.links) l.remove();
  m.mounted = false;
}
/** 설치 집합과 화면 조각을 맞춘다 — 부팅 때 · 모듈 알림 때. 한 번에 하나씩(겹쳐 부르면 줄 세움) · 목록을 못 받으면 지금 것을 그대로 둔다 */
let modSyncing = Promise.resolve();
function syncModuleUi() {
  return (modSyncing = modSyncing.then(syncModuleUiNow, syncModuleUiNow));
}
async function syncModuleUiNow() {
  let list;
  try {
    list = (await api('GET', '/modules/')).modules ?? [];
  } catch {
    return;
  }
  const want = new Set(list.map((x) => x.id));
  for (const m of MOD_UI.values()) if (m.mounted && !want.has(m.id)) modUnmount(m);
  for (const man of list)
    try {
      await modMount(man);
    } catch (e) {
      console.error(e);
    }
}

// ───── 시작 ─────
initQuestions(); // 질문함 화면 단추(public/questions.js)
// 앞단 로그인(계정별 인스턴스 · 마스터 #2900): 서버가 <meta name="bs-proxy-auth"> 를 넣었으면 로그인 화면 전에 한 번 앞단 신원으로 세션을 청한다.
// 쪽을 연 뒤 한 번만 — 로그아웃하면 로그인 화면에 머문다(다시 열면 다시 청한다)
let proxyTried = !document.querySelector('meta[name="bs-proxy-auth"]');
async function boot() {
  let me;
  try {
    me = await api('GET', '/api/me');
  } catch (e) {
    if (e.status === 401 && !proxyTried) {
      proxyTried = true;
      try {
        await api('POST', '/api/auth/proxy');
        return boot();
      } catch {}
    }
    return showLogin();
  }
  S.me = me.participant;
  noteServerVersion(me);
  S.onCallOnly = new Set(me.on_call_only ?? []);
  applyModules(me.modules);
  await syncModuleUi(); // 설치된 모듈의 화면 조각(머리 단추·패널) — 첫 대화를 열기 전에
  const dlgOn = S.modules.has('delegations');
  $('me').textContent = S.me.name;
  $('logout-btn').hidden = false;
  $('top-aux-btn').hidden = false;
  $('login-view').hidden = true;
  $('app-view').hidden = false;
  const ps = (await api('GET', '/api/participants')).participants;
  S.participants = new Map(ps.map((p) => [p.id, p]));
  S.tab = ['runs', 'sessions', 'people', ...(dlgOn ? ['claims'] : [])].includes(store('bs.aux-tab')) ? store('bs.aux-tab') : 'runs';
  setAux(!auxOverlays() && store('bs.aux-open') === '1', S.tab);
  await loadThreads();
  loadTags().catch(() => {});
  loadQBadge();
  queueLive();
  loadAgents();
  connectWs();
  // 주소로 글 미리 채우기(Orbit LAUNCH · 마스터 #252~#266): ?thread=…&to=a,b&compose=… — 채우기만 하고 보내지는 않는다
  const pre = new URLSearchParams(location.search);
  if (pre.get('thread') && !location.hash && threadById(pre.get('thread'))) history.replaceState(null, '', `${location.pathname}${location.search}#${pre.get('thread')}`);
  await route();
  applyPrefill(pre);
}
function applyPrefill(q) {
  const text = q.get('compose');
  if (text == null) return;
  history.replaceState(null, '', location.pathname + location.hash);
  const to = (q.get('to') || '').split(',').filter(Boolean);
  // ?new=제목 — 열린 대화(보통 메인 채팅방)에서 새 주제 만들기 창을 제목을 채워 연다. 만들면 새 스레드 글쓰기 칸을 채운다(#287·#291)
  const title = q.get('new');
  if (title != null && S.mode === 'convo' && S.detail) {
    S.pendingCompose = { text, to };
    openFork(undefined, { title: title.slice(0, 200) }); // 옛 글을 받느라 늦게 열릴 수 있어 제목은 창이 열릴 때 넣는다
    return;
  }
  fillCompose(text, to);
}
function fillCompose(text, to) {
  const body = $('body');
  if (!body || S.mode !== 'convo') return;
  body.value = text.slice(0, 32000);
  body.dispatchEvent(new Event('input', { bubbles: true }));
  S.prefillTo = to.length ? { thread: S.cur, to } : null;
  applyPrefillTo();
  syncChips();
  body.focus();
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register(`${BS_BASE}/sw.js`, { scope: `${BS_BASE}/` }).catch(() => {});
}
initRuns();
initAdmin();
// ───── 화면 언어 고르기(마스터 #821·#823) — 메뉴 맨 아래(로그아웃 위). 고르면 이 기기에 저장 · 마스터면 서버 언어도(에이전트 규약이 따른다) · 다시 읽는다 ─────
function mountLangSelect() {
  const menu = $('menu');
  if (!menu || $('lang-select') || !(I18N.langs?.length > 1)) return;
  const sel = el('select', { id: 'lang-select', 'aria-label': t('app.language'), title: t('app.language') }, ...I18N.langs.map((l) => el('option', { value: l.code, selected: l.code === I18N.lang }, l.name)));
  sel.addEventListener('change', async () => {
    const code = sel.value;
    I18N.save(code);
    if (S.me?.is_master) await api('PUT', '/api/settings/lang', { lang: code }).catch(() => {});
    location.reload();
  });
  const box = el('label', { class: 'menu-lang' }, el('span', { class: 'mi-label' }, t('app.language')), sel);
  // 사이드바 맨 아래(#1740 · Claude 의 계정 자리처럼) — 없으면 옛 자리(메뉴 끝 로그아웃 위)
  const foot = $('nav-foot');
  if (foot) foot.append(box);
  else menu.insertBefore(box, menu.querySelector('.menu-logout'));
}
mountLangSelect();
// ───── 서버 판 표시(마스터 #2269 «화면에 판 표시가 없어 실제 쓰는 쪽에 적용됐는지 모르겠다») — 사이드바 맨 아래 언어 줄 밑 ─────
// 화면 판 = 이 화면을 연 뒤 처음 받은 /api/me 의 server_version(서비스 워커가 네트워크 우선이라 그때 받은 셸이 그 서버 것).
// 다시 연결 때 받은 판이 다르면(새 판 배포 뒤 새로 안 고침) 점 + «새로 고침 필요» — 누르면 새로 고친다. 화면 캐시 = 서비스 워커 캐시 이름의 vNN
function mountVersionBadge() {
  const foot = $('nav-foot');
  if (!foot || $('ver-badge')) return;
  const b = el('button', { type: 'button', id: 'ver-badge', class: 'ver-badge', hidden: true, 'aria-expanded': 'false' }, el('span', { class: 'ver-dot', 'aria-hidden': 'true', hidden: true }), el('span', { class: 'ver-txt' }), el('span', { class: 'ver-more' }));
  b.addEventListener('click', () => {
    if (S.verStale) return location.reload();
    const open = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', String(open));
    renderVersionBadge();
  });
  foot.append(b);
  if (self.caches?.keys)
    caches
      .keys()
      .then((ks) => {
        const m = ks.map((k) => /^brainstorm-shell-(v\d+)(@.*)?$/.exec(k)).find((x) => x && (x[2] || '') === (BS_BASE ? `@${BS_BASE}` : '')); // 제 인스턴스 캐시만(#2900)
        S.swVer = m ? m[1] : null;
        renderVersionBadge();
      })
      .catch(() => {});
}
function noteServerVersion(me) {
  const v = me?.server_version;
  if (!v) return;
  if (!S.clientVer) S.clientVer = v;
  S.serverVer = v;
  S.serverCommit = me.server_commit ?? null;
  S.verStale = S.clientVer !== v;
  renderVersionBadge();
}
function renderVersionBadge() {
  const b = $('ver-badge');
  if (!b || !S.serverVer) return;
  const srv = `v${S.serverVer}${S.serverCommit ? ` (${S.serverCommit})` : ''}`;
  const sw = S.swVer ?? t('app.ver_sw_none');
  const detail = S.verStale ? t('app.ver_stale_title', { client: `v${S.clientVer}`, server: srv, sw }) : t('app.ver_title', { server: srv, sw });
  b.hidden = false;
  b.classList.toggle('stale', !!S.verStale);
  b.title = detail;
  b.setAttribute('aria-label', detail);
  b.querySelector('.ver-dot').hidden = !S.verStale;
  b.querySelector('.ver-txt').textContent = S.verStale ? `v${S.clientVer} · ${t('app.ver_reload')}` : `v${S.serverVer}`;
  const more = b.querySelector('.ver-more');
  more.textContent = !S.verStale && b.getAttribute('aria-expanded') === 'true' ? `${t('app.ver_server')} ${srv} · ${t('app.ver_sw')} ${sw}` : '';
  more.hidden = !more.textContent;
}
window.__noteServerVersion = noteServerVersion; // 시험용
mountVersionBadge();
boot();

// ───── 좁은 화면(디자인 #782 · ≤760): ⋯ 시트 · 길게 눌러 글 동작 · 상단 점 · 짧은 자리표시 ─────
// 머리 동작은 원래 버튼을 그대로 두고(넓은 화면·키보드 단축키가 쓴다) 시트가 그 버튼을 대신 누른다 — 숨김·이름은 열 때마다 원래 버튼에서 읽는다
const SHEET_IDS = ['t-merge', 't-md', 't-copy', 't-audit', 'fork-btn', 'aux-btn'];
const SHEET_TIDY = ['st-rename', 'st-pin', 'st-archive', 'st-unarchive', 'st-hide', 'st-unhide', 'st-trash', 'st-restore', 'st-purge'];
function setSheet(open) {
  const sh = $('t-sheet');
  if (open) {
    const item = (o) => {
      if (!o || o.hidden || o.disabled) return null;
      const b = el('button', { type: 'button', role: 'menuitem', class: o.classList.contains('danger') ? 'danger' : '' }, o.textContent.trim());
      b.addEventListener('click', () => {
        setSheet(false);
        o.click();
      });
      return b;
    };
    // 모듈 머리 단추(.mod-slot convo-head)가 앞 — 그 다음 core 단추
    const main = [...document.querySelectorAll('.mod-slot[data-slot="convo-head"] > button'), ...SHEET_IDS.map($)].map(item).filter(Boolean);
    const tidy = $('t-menu').hidden ? [] : SHEET_TIDY.map($).map(item).filter(Boolean); // 채팅방엔 «정리» 없음
    sh.replaceChildren(...main, ...(tidy.length ? [el('div', { class: 'sheet-sec', 'aria-hidden': 'true' }, t('app.tidy')), ...tidy] : []));
  }
  sh.hidden = !open;
  $('t-more-btn').setAttribute('aria-expanded', String(open));
  if (open) sh.querySelector('button')?.focus();
}
$('t-more-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  setSheet($('t-sheet').hidden);
});
document.addEventListener('click', (e) => {
  if (!$('t-sheet').hidden && !e.target.closest('#t-sheet')) setSheet(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('t-sheet').hidden) {
    setSheet(false);
    $('t-more-btn').focus();
  }
});

// 글 동작(답장·복사·분기 …): 좁은 화면에선 숨겨 두고 글을 길게 누르면 그 글에만 보인다 — 다른 곳을 누르면 걷힌다

// 상단 보조 패널 아이콘의 금색 점 = 응답 대기 띠가 떠 있을 때
new MutationObserver(() => {
  $('top-aux-dot').hidden = $('wait-banner').hidden;
}).observe($('wait-banner'), { attributes: true, attributeFilter: ['hidden'] });

// 작성란 자리표시: 좁은 화면은 한 줄 칸이라 짧게
{
  const long = $('body').placeholder;
  const mq = typeof matchMedia === 'function' ? matchMedia('(max-width: 760px)') : { matches: false, addEventListener() {} };
  // 키 낮은 창(마스터 #2139 · style.css 같은 조건)도 머리 동작을 ⋯ 시트로 접는다 — 두 조건 다 벗어나면 시트를 닫는다
  const short = typeof matchMedia === 'function' ? matchMedia(COMPACT_MQ) : { matches: false, addEventListener() {} };
  const apply = () => {
    $('body').placeholder = mq.matches ? t('app.msg_input') : long;
    if (!mq.matches && !short.matches) setSheet(false);
  };
  mq.addEventListener('change', apply);
  short.addEventListener('change', apply);
  apply();
}

// ───── 대화 목록의 «실행 중» 점(디자인 #782): 대기·실행 중인 실행이 있는 대화에 에이전트 이름 ─────
// 실행 목록 API(마스터 전용) 를 «지금부터»로 물어 진행 중인 것만 받는다 · 실행 알림마다 0.3초 모아 한 번 · 못 읽으면(마스터 아님 등) 점 없이 둔다
let liveTimer = 0;
let liveSig = '';
function queueLive() {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => loadLive().catch(() => {}), 300);
}
async function loadLive() {
  if (!S.me || $('app-view').hidden) return;
  const r = await api('GET', `/api/runs?since=${Date.now() + 3600000}&limit=100`);
  const m = new Map();
  for (const x of r.runs ?? []) {
    if (x.state !== 'queued' && x.state !== 'running') continue;
    const names = m.get(x.thread_id) ?? [];
    const n = pname(x.agent_id);
    if (!names.includes(n)) names.push(n);
    m.set(x.thread_id, names);
  }
  const sig = JSON.stringify([...m].sort());
  if (sig === liveSig) return;
  liveSig = sig;
  S.live = m;
  renderList();
}

// ───── # 태그 자동완성(마스터 #1523 «클로드 코드의 슬래시 명령처럼»): 글쓰기 칸에서 # 을 치면 등록된 태그를 찾아 고른다 ─────
// 등록된(보관 아닌) 태그만 · 앞머리 맞춤 먼저, 그다음 포함 맞춤 · 같은 무리 안에서는 최근 부른 순 · ↑↓ 고르기 · Enter/Tab 넣기 · Esc 닫기.
// «#숫자»는 글 번호라 안 띄운다. 마스터는 맞는 태그가 없으면 그 자리에서 새 태그로 만들 수 있다.
function tagSuggest(ta) {
  if (!ta) return;
  const box = el('div', { class: 'tag-suggest', role: 'listbox', 'aria-label': t('app.tag_suggest_label'), hidden: true });
  document.body.append(box);
  let st = null; // { start, end, q, opts:[{tag}|{create}], i }
  const close = () => {
    st = null;
    box.hidden = true;
    ta.removeAttribute('aria-activedescendant');
  };
  const query = () => {
    const pos = ta.selectionStart;
    if (pos !== ta.selectionEnd) return null;
    const m = ta.value.slice(0, pos).match(/(?:^|[^\p{L}\p{N}_/&])#([\p{L}\p{N}_-]{0,40})$/u);
    if (!m || (m[1] && /^\p{N}+$/u.test(m[1]))) return null;
    return { start: pos - m[1].length - 1, end: pos, q: m[1] };
  };
  const recent = (a, b) => (b.last_called_at ?? 0) - (a.last_called_at ?? 0) || a.name.localeCompare(b.name);
  const paint = () => {
    box.replaceChildren(
      ...st.opts.map((o, i) => {
        const sel = i === st.i;
        const row = o.tag
          ? el('div', { class: `opt${sel ? ' sel' : ''}`, role: 'option', id: `tgs-${i}`, 'aria-selected': String(sel) }, el('span', {}, `#${o.tag.name}`), el('span', { class: `faint tg-kind${o.tag.kind === 'meta' ? ' meta' : ''}` }, t(o.tag.kind === 'meta' ? 'app.tag_kind_meta' : 'app.tag_kind_topic')))
          : o.create
            ? el('div', { class: `opt${sel ? ' sel' : ''}`, role: 'option', id: `tgs-${i}`, 'aria-selected': String(sel) }, el('span', {}, t('app.tag_suggest_create', { name: o.create })))
            : el('div', { class: 'opt empty faint' }, o.empty);
        if (o.tag || o.create) {
          row.addEventListener('mousedown', (e) => e.preventDefault()); // 칸의 포커스를 지킨다
          row.addEventListener('click', () => pick(i));
        }
        return row;
      }),
    );
    if (st.opts[st.i]?.tag || st.opts[st.i]?.create) ta.setAttribute('aria-activedescendant', `tgs-${st.i}`);
    const r = ta.getBoundingClientRect();
    const z = uiZoom();
    box.style.left = `${Math.round(r.left / z)}px`;
    box.style.bottom = `${Math.round((window.innerHeight - r.top) / z + 4)}px`;
    box.style.width = `${Math.round(Math.min(Math.max(r.width / z, 220), 340))}px`;
    box.hidden = false;
  };
  const refresh = () => {
    const q = query();
    if (!q) return close();
    const ql = q.q.toLowerCase();
    const live = (S.tags ?? []).filter((x) => !x.archived_at && !x.hidden_at && !x.deleted_at);
    const pref = live.filter((x) => x.name.toLowerCase().startsWith(ql)).sort(recent);
    const sub = live.filter((x) => !pref.includes(x) && x.name.toLowerCase().includes(ql)).sort(recent);
    const opts = [...pref, ...sub].slice(0, 8).map((tag) => ({ tag }));
    if (S.me?.is_master && q.q && !live.some((x) => x.name === q.q) && !(S.tags ?? []).some((x) => x.name === q.q)) opts.push({ create: q.q });
    if (!opts.length) opts.push({ empty: q.q ? t('app.tag_suggest_none', { name: q.q }) : t('app.tag_suggest_empty') });
    const keep = st && st.start === q.start ? Math.min(st.i, opts.length - 1) : 0;
    st = { ...q, opts, i: keep };
    paint();
  };
  // nl: 터치 키보드의 Enter 로 고르면 태그를 넣고 줄도 바꾼다(마스터 #2096 — 화면 키보드엔 «넣기»와 «줄바꿈»을 가를 키가 없다)
  const insert = (name, nl = false) => {
    const v = ta.value;
    const after = v.slice(st.end);
    const add = nl ? `#${name}${after.startsWith('\n') ? '' : '\n'}` : `#${name}${/^\s/.test(after) ? '' : ' '}`;
    ta.value = v.slice(0, st.start) + add + after;
    const c = st.start + add.length;
    ta.setSelectionRange(c, c);
    close();
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
  };
  async function pick(i, nl = false) {
    const o = st?.opts[i];
    if (!o) return;
    if (o.tag) return insert(o.tag.name, nl);
    if (!o.create) return;
    const keepSt = st;
    try {
      await api('POST', '/api/tags', { name: o.create });
      await loadTags();
      st = keepSt;
      insert(o.create, nl);
    } catch (e) {
      notify(t('app.failed_title'), e.message);
    }
  }
  // 캡처 단계에 건다 — 같은 칸의 «Enter = 보내기» 듣개보다 먼저 받아야 목록이 열린 동안 Enter 가 글을 안 보낸다
  ta.addEventListener(
    'keydown',
    (e) => {
      if (!st || box.hidden || e.isComposing || e.keyCode === 229) return;
      const pickable = st.opts.some((o) => o.tag || o.create);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!pickable) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const n = st.opts.length;
        st.i = (st.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        paint();
      } else if ((e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) || e.key === 'Tab') {
        if (!pickable) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        pick(st.i, e.key === 'Enter' && touchKeys());
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      }
    },
    true,
  );
  ta.addEventListener('input', refresh);
  ta.addEventListener('click', refresh);
  ta.addEventListener('keyup', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) refresh();
  });
  ta.addEventListener('blur', () => setTimeout(close, 120));
  window.addEventListener('resize', () => st && paint());
}
tagSuggest($('body'));
tagSuggest($('tg-body'));

// ───── 태그 고르개(마스터 #1529 «수신 대상 위에 태그 리스트 · 바로 선택»): 등록된 태그를 칩으로 늘어놓고 누르면 글 첫 줄 태그 줄에 넣고 뺀다 ─────
// 주 태그는 사용자 글의 첫 줄 «#A #B»만의 줄이다(src/tags.ts · ≤2). 칩은 그 줄을 읽어 켜짐을 보이고, 누르면 그 줄만 고친다 — 본문은 안 건드린다.
const TAG_LINE_RE = /^\s*(?:#[\p{L}\p{N}_-]{1,40}\s*)+$/u;
function headTagLine(v) {
  const lines = v.split('\n');
  const idx = lines.findIndex((l) => l.trim() !== '');
  const names = idx >= 0 && TAG_LINE_RE.test(lines[idx]) ? [...lines[idx].matchAll(/#([\p{L}\p{N}_-]{1,40})/gu)].map((m) => m[1]) : null;
  return { lines, idx: names ? idx : -1, names: names ?? [] };
}
// 개수 제한 없음(v0.34.0 · 마스터 #1674) — 누른 순서가 곧 메인·서브·참조 순서
function toggleHeadTag(v, name) {
  const h = headTagLine(v);
  let names = h.names;
  if (names.includes(name)) names = names.filter((n) => n !== name);
  else names = [...names, name];
  const line = names.map((n) => `#${n}`).join(' ');
  const lines = [...h.lines];
  if (h.idx >= 0) {
    if (line) lines[h.idx] = line;
    else lines.splice(h.idx, 1);
  } else if (line) lines.unshift(line);
  return lines.join('\n').replace(/^\n+/, '');
}
function renderTagPick() {
  const box = $('tag-pick');
  if (!box) return;
  const live = (S.tags ?? []).filter((x) => !x.archived_at && !x.hidden_at && !x.deleted_at).sort((a, b) => (b.last_called_at ?? 0) - (a.last_called_at ?? 0) || a.name.localeCompare(b.name));
  box.hidden = !live.length;
  if (!live.length) return box.replaceChildren();
  const on = new Set(headTagLine($('body').value).names);
  // 고정 태그(#1937): 맨 앞에 잠긴 칩 — 뺄 수 없다(서버가 모든 글의 첫 자리에 넣는다)
  const pin = pinnedTag();
  const lock = pin
    ? el('button', { type: 'button', class: 'chip tag-pick-chip on locked', disabled: true, 'aria-pressed': 'true', 'data-tag': pin.name, title: t('app.tag_pinned_lock') }, `🔒 #${pin.name}`)
    : null;
  // 두 줄(마스터 #2029): 위 줄 주제 태그 · 아래 줄 메타 태그 — 줄마다 가로로 민다
  const chip = (tg) => {
    const b = el('button', { type: 'button', class: `chip tag-pick-chip${on.has(tg.name) ? ' on' : ''}${tg.kind === 'meta' ? ' meta' : ''}`, 'aria-pressed': String(on.has(tg.name)), 'data-tag': tg.name, title: tagRecipientLine(tg) }, `#${tg.name}`);
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      const ta = $('body');
      ta.value = toggleHeadTag(ta.value, tg.name);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    });
    return b;
  };
  const rest = live.filter((tg) => tg.id !== pin?.id);
  const topics = rest.filter((tg) => tg.kind !== 'meta');
  const metas = rest.filter((tg) => tg.kind === 'meta');
  const row = (kind, lead, tags) => el('div', { class: `tag-pick-row ${kind}`, 'data-kind': kind }, el('span', { class: 'lbl' }, t(`app.tag_kind_${kind}`)), ...lead, ...tags.map(chip));
  box.replaceChildren(
    ...(topics.length || lock ? [row('topic', lock ? [lock] : [], topics)] : []),
    ...(metas.length ? [row('meta', [], metas)] : []),
  );
}
$('body').addEventListener('input', renderTagPick);

// ───── 첫 줄은 태그만(마스터 #1531): 첫 줄이 등록 태그로 시작했고 «#A ␣» 뒤에 글자를 치면 그 앞에 # 을 붙여 다음 태그로 만든다 ─────
// 까닭: «#A 글…»이 되면 첫 줄이 태그 줄이 아니게 돼(src/tags.ts) 칩을 더 누를 때 #A 가 둘째 줄로 밀려 인라인이 됐다.
// 첫 줄에 태그가 없으면 아무것도 안 한다. 본문은 Shift+Enter 로 줄을 바꿔 쓴다. 한글 조합은 조합이 시작될 때 # 을 먼저 넣는다.
function headTagLead(v, pos) {
  const nl = v.indexOf('\n');
  const end = nl < 0 ? v.length : nl;
  if (pos > end || v.slice(pos, end).trim() !== '') return false;
  const m = v.slice(0, pos).match(/^\s*((?:#[\p{L}\p{N}_-]{1,40}\s+)+)$/u);
  if (!m) return false;
  // 숨긴 태그도 인식된다(마이그레이션 21) — 휴지통 태그만 뺀다
  const known = new Set((S.tags ?? []).filter((x) => !x.archived_at && !x.deleted_at).map((x) => x.name));
  // «#1537 #A ␣»처럼 글 번호를 같이 적은 줄도 태그 줄이다(마스터 #1539 · 서버도 #숫자는 건너뛰고 줄은 태그 줄로 본다) — 글 번호는 빼고 나머지가 모두 등록 태그이고 하나 이상일 때만
  const names = [...m[1].matchAll(/#([\p{L}\p{N}_-]{1,40})/gu)].map((x) => x[1]).filter((n) => !/^\p{N}+$/u.test(n));
  return names.length > 0 && names.every((n) => known.has(n));
}
function forceHeadTags(ta) {
  const at = () => (ta.selectionStart === ta.selectionEnd ? ta.selectionStart : -1);
  const put = (pos, txt) => {
    ta.setRangeText(txt, pos, pos, 'end');
  };
  ta.addEventListener('beforeinput', (e) => {
    if (e.inputType !== 'insertText' || !e.data || /^[\s#]/.test(e.data) || !e.cancelable) return;
    const pos = at();
    if (pos < 0 || !headTagLead(ta.value, pos)) return;
    e.preventDefault();
    put(pos, `#${e.data}`);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  ta.addEventListener('compositionstart', () => {
    const pos = at();
    if (pos >= 0 && headTagLead(ta.value, pos)) put(pos, '#');
  });
  // 받침: beforeinput 을 못 막은 경우(옛 브라우저 등) — 방금 친 한 글자가 «#A ␣» 바로 뒤면 그 앞에 # 을 끼운다
  ta.addEventListener('input', (e) => {
    if (e.isComposing || (e.inputType && e.inputType !== 'insertText')) return;
    const pos = at();
    if (pos < 1 || /[\s#]/.test(ta.value[pos - 1])) return;
    if (!headTagLead(ta.value.slice(0, pos - 1) + ta.value.slice(pos), pos - 1)) return;
    put(pos - 1, '#');
    ta.setSelectionRange(pos + 1, pos + 1);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
forceHeadTags($('body'));

