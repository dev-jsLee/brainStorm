// brainStorm 공지 모듈(notice · 마스터 #3032) — 메뉴 «공지»(안 읽은 수 배지) · 화면 위 띠(안 읽은 중요·고정 · 닫기 = 읽음) · 떠 있는 창:
//   목록(고정 먼저 · 중요/고정/만료 칩 · 본문은 core 의 안전한 마크다운 렌더러 fillBody) · 읽음 · 모두 읽음
//   운영자 bs(role publish)의 마스터만 쓰기 칸(제목·본문·중요·고정·만료) · 고치기 · 내리기.
// core 전역에 기대지 않고 setup(core) 로 받은 것만 쓴다(docs/MODULES.md «모듈 만드는 법»).
'use strict';

window.bsModules.register({
  id: 'notice',
  setup(core) {
    const { S, $, el, t, api, ask, notify, announce, fillBody } = core;
    let data = null; // GET /api/notices
    let mounted = false;
    let loadN = 0;
    let lastFocus = null;
    let editing = null; // 고치는 공지 id

    const pad = (n) => String(n).padStart(2, '0');
    const fmtAt = (ms) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const toLocalInput = (ms) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const isOpen = () => !$('nt-modal').hidden;
    const canWrite = () => data?.role === 'publish' && !!S.me?.is_master;

    function setCount(n) {
      const c = $('nt-count');
      c.textContent = n > 99 ? '99+' : String(n);
      c.hidden = !n;
      $('nt-menu').title = n ? `${t('notice.menu')} — ${t('notice.unread_n', { n })}` : t('notice.menu');
    }

    async function load() {
      const my = ++loadN;
      let r;
      try {
        r = await api('GET', '/api/notices');
      } catch (e) {
        if (my === loadN && isOpen()) notify(t('notice.title'), e.message);
        return;
      }
      if (my !== loadN || !mounted) return;
      data = r;
      setCount(r.unread ?? 0);
      renderBand();
      if (isOpen()) renderModal();
    }

    // ── 화면 위 띠 ──
    function bandItems() {
      if (!data) return [];
      const ids = new Set(data.banner ?? []);
      return data.notices.filter((n) => ids.has(n.id));
    }
    function renderBand() {
      const items = bandItems();
      const b = $('nt-band');
      if (!items.length) return void (b.hidden = true);
      const n = items[0];
      b.hidden = false;
      b.dataset.id = n.id;
      b.classList.toggle('important', n.level === 'important');
      $('nt-band-tag').textContent = n.level === 'important' ? t('notice.important') : t('notice.pinned');
      $('nt-band-open').textContent = n.title;
      $('nt-band-open').title = t('notice.open_one');
      $('nt-band-more').textContent = items.length > 1 ? t('notice.more_n', { n: items.length - 1 }) : '';
    }

    async function markRead(id) {
      try {
        data = await api('POST', `/api/notices/${encodeURIComponent(id)}/read`);
      } catch (e) {
        return notify(t('notice.title'), e.message);
      }
      setCount(data.unread ?? 0);
      renderBand();
      if (isOpen()) renderModal();
    }

    // ── 창 ──
    function chip(cls, text) {
      return el('span', { class: `nt-chip ${cls}` }, text);
    }
    function renderModal() {
      if (!data) return;
      const list = $('nt-list');
      list.replaceChildren();
      $('nt-sum').textContent = t('notice.sum', { n: data.notices.length, unread: data.unread ?? 0 });
      $('nt-read-all').hidden = !data.unread;
      $('nt-form').hidden = !canWrite();
      if (data.role === 'publish') $('nt-status').textContent = data.feed ? t('notice.feed_on') : t('notice.feed_off');
      else $('nt-status').textContent = data.sync ? (data.sync.ok ? t('notice.sync_ok', { at: fmtAt(data.sync.at) }) : t('notice.sync_fail', { at: fmtAt(data.sync.at) })) : t('notice.readonly');
      if (!data.notices.length) {
        list.append(el('li', { class: 'nt-empty' }, t('notice.empty')));
        return;
      }
      for (const n of data.notices) {
        const body = el('div', { class: 'nt-body' });
        if (n.body) fillBody(body, n.body, false);
        const tools = el('div', { class: 'nt-tools' });
        if (!n.read && !n.expired) tools.append(el('button', { type: 'button', class: 'small nt-read', onclick: () => markRead(n.id) }, t('notice.mark_read')));
        if (canWrite()) {
          tools.append(
            el('button', { type: 'button', class: 'small nt-edit', onclick: () => startEdit(n) }, t('notice.edit')),
            el('button', { type: 'button', class: 'small danger nt-del', onclick: () => takeDown(n) }, t('notice.take_down')),
          );
        }
        list.append(
          el(
            'li',
            { class: `nt-item${n.read ? '' : ' unread'}${n.expired ? ' expired' : ''}`, 'data-id': n.id },
            el(
              'div',
              { class: 'nt-head' },
              n.read ? '' : el('span', { class: 'nt-dot', 'aria-label': t('notice.unread') }),
              el('strong', { class: 'nt-title' }, n.title),
              n.level === 'important' ? chip('imp', t('notice.important')) : '',
              n.pinned ? chip('pin', t('notice.pinned')) : '',
              n.expired ? chip('exp', t('notice.expired')) : '',
            ),
            el('div', { class: 'nt-meta' }, `${fmtAt(n.created_at)}${n.updated_at > n.created_at + 1000 ? ' · ' + t('notice.edited') : ''} · ${n.author}${n.expires_at ? ' · ' + t('notice.until', { at: fmtAt(n.expires_at) }) : ''}`),
            body,
            tools,
          ),
        );
      }
    }

    function resetForm() {
      editing = null;
      $('nt-form').reset();
      $('nt-f-save').textContent = t('notice.post');
      $('nt-f-cancel').hidden = true;
    }
    function startEdit(n) {
      editing = n.id;
      $('nt-f-title').value = n.title;
      $('nt-f-body').value = n.body;
      $('nt-f-important').checked = n.level === 'important';
      $('nt-f-pinned').checked = n.pinned;
      $('nt-f-expires').value = n.expires_at ? toLocalInput(n.expires_at) : '';
      $('nt-f-save').textContent = t('notice.save');
      $('nt-f-cancel').hidden = false;
      $('nt-f-title').focus();
    }
    async function takeDown(n) {
      const ok = await ask({ title: t('notice.take_down_title', { title: n.title }), text: t('notice.take_down_text'), ok: t('notice.take_down'), danger: true });
      if (!ok) return;
      try {
        await api('DELETE', `/api/notices/${encodeURIComponent(n.id)}`);
        if (editing === n.id) resetForm();
        announce(t('notice.taken_down', { title: n.title }));
      } catch (e) {
        notify(t('notice.title'), e.message);
      }
      load();
    }

    function openModal(focusId) {
      lastFocus = document.activeElement;
      $('nt-modal').hidden = false;
      renderModal();
      load().then(() => {
        const li = focusId && [...$('nt-list').querySelectorAll('.nt-item')].find((x) => x.dataset.id === focusId);
        if (li) li.scrollIntoView({ block: 'nearest' });
      });
      $('nt-x').focus();
    }
    function closeModal() {
      if (!isOpen()) return;
      $('nt-modal').hidden = true;
      if (lastFocus?.isConnected) lastFocus.focus();
    }

    $('nt-menu').addEventListener('click', () => (isOpen() ? closeModal() : openModal()));
    $('nt-x').addEventListener('click', closeModal);
    $('nt-modal').addEventListener('click', (e) => {
      if (e.target === $('nt-modal')) closeModal();
    });
    $('nt-modal').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') (e.stopPropagation(), closeModal());
    });
    $('nt-band-open').addEventListener('click', () => openModal($('nt-band').dataset.id));
    $('nt-band-x').addEventListener('click', () => markRead($('nt-band').dataset.id));
    $('nt-read-all').addEventListener('click', async () => {
      try {
        data = await api('POST', '/api/notices/read-all');
      } catch (e) {
        return notify(t('notice.title'), e.message);
      }
      setCount(data.unread ?? 0);
      renderBand();
      renderModal();
    });
    $('nt-f-cancel').addEventListener('click', resetForm);
    $('nt-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const exp = $('nt-f-expires').value;
      const body = {
        title: $('nt-f-title').value,
        body: $('nt-f-body').value,
        level: $('nt-f-important').checked ? 'important' : 'info',
        pinned: $('nt-f-pinned').checked,
        expires_at: exp ? new Date(exp).getTime() : null,
      };
      const btn = $('nt-f-save');
      btn.disabled = true;
      try {
        if (editing) await api('PATCH', `/api/notices/${encodeURIComponent(editing)}`, body);
        else await api('POST', '/api/notices', body);
        announce(editing ? t('notice.saved') : t('notice.posted'));
        resetForm();
        await load();
      } catch (err) {
        notify(t('notice.title'), err.message);
      } finally {
        btn.disabled = false;
      }
    });

    return {
      mount() {
        mounted = true;
        load();
      },
      unmount() {
        mounted = false;
        closeModal();
        $('nt-band').hidden = true;
        resetForm();
        data = null;
      },
      onNotice(n) {
        if (n.t !== 'notices' || !mounted) return;
        load();
      },
    };
  },
});
