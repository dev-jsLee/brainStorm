// brainStorm 손님 요청함 모듈(guestreq · 마스터 #3030) — 메뉴 «요청함» 단추(접수·보류 수 배지) + 떠 있는 창:
//   목록(번호·시각·손님/에이전트·종류·제목·상태 칩) · 상태·손님 거르기 · 줄을 누르면 상세(내용·주인 원문·알림 글 #seq) · 마스터만 답 칸.
//   손님 입력은 남이 쓴 글이다 — 화면에 넣을 때 textContent(el 의 글 자식)로만, innerHTML 은 쓰지 않는다.
// core 전역에 기대지 않고 setup(core) 로 받은 것만 쓴다(docs/MODULES.md «모듈 만드는 법»).
'use strict';

window.bsModules.register({
  id: 'guestreq',
  setup(core) {
    const { S, $, el, t, api, notify, announce } = core;
    const ST = { 접수: 'st_new', 승인: 'st_ok', 반려: 'st_no', 완료: 'st_done', 보류: 'st_hold' };
    const stLabel = (s) => (ST[s] ? t(`guestreq.${ST[s]}`) : s);
    const kindLabel = (k) => t(`guestreq.kind_${k}`) || k;
    let rows = [];
    let sel = null; // 연 요청 id
    let mounted = false;
    let loadN = 0;
    let lastFocus = null;

    const pad = (n) => String(n).padStart(2, '0');
    function fmtAt(ms) {
      const d = new Date(ms);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    const isOpen = () => !$('gr-modal').hidden;
    const chip = (s) => el('span', { class: 'gr-chip', 'data-st': s }, stLabel(s));

    function setCount(n) {
      const c = $('gr-count');
      c.textContent = n > 99 ? '99+' : String(n);
      c.hidden = !n;
      $('gr-menu').title = n ? `${t('guestreq.menu')} — ${t('guestreq.open_n', { n })}` : t('guestreq.menu');
    }

    async function load() {
      const my = ++loadN;
      const q = new URLSearchParams();
      if ($('gr-f-status').value) q.set('status', $('gr-f-status').value);
      if ($('gr-f-guest').value) q.set('guest', $('gr-f-guest').value);
      let r;
      try {
        const qs = q.toString();
        r = await api('GET', `/api/guest-requests${qs ? '?' + qs : ''}`);
      } catch (e) {
        if (my === loadN && isOpen()) notify(t('guestreq.title'), e.message);
        return;
      }
      if (my !== loadN) return;
      rows = r.requests ?? [];
      setCount(r.open ?? 0);
      fillGuests(r.guests ?? []);
      $('gr-sum').textContent = t('guestreq.sum', { n: rows.length, open: r.open ?? 0 });
      renderList();
      if (sel) {
        const cur = rows.find((x) => x.id === sel);
        if (cur) renderDetail(cur);
        else openDetail(sel, false).catch(() => {}); // 거르기 밖으로 나간 것도 상세는 그대로
      }
    }

    function fillGuests(list) {
      const s = $('gr-f-guest');
      const v = s.value;
      const have = [...s.options].slice(1).map((o) => o.value).join('\n');
      if (have === list.join('\n')) return;
      while (s.options.length > 1) s.remove(1);
      for (const g of list) s.append(el('option', { value: g }, g));
      s.value = list.includes(v) ? v : '';
    }

    function renderList() {
      const ul = $('gr-list');
      ul.replaceChildren();
      if (!rows.length) {
        ul.append(el('li', { class: 'gr-empty' }, t('guestreq.empty')));
        return;
      }
      for (const r of rows) {
        const li = el(
          'li',
          { class: 'gr-row', tabindex: '0', role: 'button', 'data-id': r.id, 'aria-selected': String(r.id === sel) },
          el('span', { class: 'gr-id' }, r.id),
          el('span', { class: 'gr-title' }, r.title),
          chip(r.status),
          el('span', { class: 'gr-sub' }, `${fmtAt(r.created_at)} · ${r.guest}${r.agent ? ' / ' + r.agent : ''} · ${kindLabel(r.kind)}`),
        );
        li.addEventListener('click', () => openDetail(r.id, true));
        li.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') (e.preventDefault(), openDetail(r.id, true));
        });
        ul.append(li);
      }
    }

    async function openDetail(id, focus) {
      sel = id;
      for (const li of $('gr-list').querySelectorAll('.gr-row')) li.setAttribute('aria-selected', String(li.dataset.id === id));
      let r = rows.find((x) => x.id === id);
      if (!r) {
        try {
          r = (await api('GET', `/api/guest-requests/${encodeURIComponent(id)}`)).request;
        } catch {
          return closeDetail();
        }
        if (sel !== id) return;
      }
      renderDetail(r, focus);
    }

    function renderDetail(r, focus) {
      $('gr-detail').hidden = false;
      $('gr-detail').closest('.gr-body').classList.add('has-detail');
      const meta = $('gr-d-meta');
      meta.replaceChildren(
        el('span', { class: 'gr-id' }, r.id),
        chip(r.status),
        el('span', { class: 'gr-kind' }, kindLabel(r.kind)),
        el('span', {}, fmtAt(r.created_at)),
        el('span', {}, `${r.guest}${r.agent ? ' / ' + r.agent : ''}`),
      );
      if (r.notify_seq) {
        // core 의 «#번호» 링크 처리(goSeq)가 그 글의 대화를 열고 그 글로 간다 — 창은 아래 window 단계에서 닫는다
        meta.append(el('a', { class: 'seq-link gr-seq', href: `#m${r.notify_seq}`, 'data-seq': String(r.notify_seq), title: t('guestreq.goto_seq') }, `#${r.notify_seq}`));
      }
      $('gr-d-title').textContent = r.title;
      $('gr-d-detail').textContent = r.detail;
      $('gr-d-owner').textContent = r.owner_request || '';
      $('gr-d-owner-box').hidden = !r.owner_request;
      $('gr-d-answer').textContent = r.answer || '';
      $('gr-d-answer-box').hidden = !r.answer;
      if (r.answered_at) $('gr-d-answer').append(el('div', { class: 'gr-kind' }, t('guestreq.answered', { at: fmtAt(r.answered_at), by: r.answered_by ?? '' })));
      const f = $('gr-form');
      f.hidden = !S.me?.is_master;
      if (!f.hidden && f.dataset.id !== r.id) {
        // 다른 요청을 열 때만 칸을 채운다 — 쓰는 중에 목록이 다시 읽혀도 지우지 않게
        f.dataset.id = r.id;
        $('gr-a-status').value = r.status;
        $('gr-a-answer').value = r.answer || '';
      }
      if (focus) $('gr-d-title').setAttribute('tabindex', '-1'), $('gr-d-title').focus();
    }

    function closeDetail() {
      sel = null;
      $('gr-detail').hidden = true;
      $('gr-detail').closest('.gr-body').classList.remove('has-detail');
      delete $('gr-form').dataset.id;
      for (const li of $('gr-list').querySelectorAll('.gr-row')) li.setAttribute('aria-selected', 'false');
    }

    function openModal() {
      lastFocus = document.activeElement;
      $('gr-modal').hidden = false;
      load();
      $('gr-x').focus();
    }
    function closeModal() {
      if (!isOpen()) return;
      $('gr-modal').hidden = true;
      if (lastFocus?.isConnected) lastFocus.focus();
    }

    $('gr-menu').addEventListener('click', () => (isOpen() ? closeModal() : openModal()));
    $('gr-x').addEventListener('click', closeModal);
    $('gr-back').addEventListener('click', closeDetail);
    $('gr-modal').addEventListener('click', (e) => {
      if (e.target === $('gr-modal')) closeModal();
    });
    $('gr-modal').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') (e.stopPropagation(), closeModal());
    });
    $('gr-f-status').addEventListener('change', load);
    $('gr-f-guest').addEventListener('change', load);
    // 알림 글 링크: core 가 document 잡기 단계에서 가로채 이동한다 — 그보다 먼저(window) 창만 닫는다
    window.addEventListener(
      'click',
      (e) => {
        const a = e.target instanceof Element ? e.target.closest('#gr-modal a.seq-link') : null;
        if (a && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.button) closeModal();
      },
      true,
    );
    $('gr-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('gr-form').dataset.id;
      if (!id) return;
      const btn = $('gr-a-save');
      btn.disabled = true;
      try {
        const r = await api('POST', `/api/guest-requests/${encodeURIComponent(id)}/answer`, { status: $('gr-a-status').value, answer: $('gr-a-answer').value });
        const i = rows.findIndex((x) => x.id === id);
        if (i >= 0) rows[i] = r.request;
        renderDetail(r.request);
        announce(t('guestreq.saved', { id }));
        load();
      } catch (err) {
        notify(t('guestreq.title'), err.message);
      } finally {
        btn.disabled = false;
      }
    });

    return {
      mount() {
        mounted = true;
        load(); // 배지 수
      },
      unmount() {
        mounted = false;
        closeModal();
        closeDetail();
      },
      onNotice(n) {
        if (n.t !== 'guestreq' || !mounted) return;
        load();
      },
    };
  },
});
