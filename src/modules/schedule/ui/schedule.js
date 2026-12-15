// brainStorm 스케쥴 모듈(schedule · 마스터 #3064·#3066) — 메뉴 «스케쥴» · 떠 있는 창:
//   목록(제목 · 스레드 · 에이전트 · 반복 · 다음 시각 · 마지막 결과 · 켜짐 토글) · 마스터만 만들기/고치기/지우기/지금 한 번 실행
//   회차 기록 펼치기(최근 20 · 글 링크). 마스터가 아니면 읽기 전용.
// core 전역에 기대지 않고 setup(core) 로 받은 것만 쓴다(docs/MODULES.md «모듈 만드는 법»).
'use strict';

window.bsModules.register({
  id: 'schedule',
  setup(core) {
    const { $, el, t, api, ask, notify, announce } = core;
    let data = null; // GET /api/schedules
    let mounted = false;
    let loadN = 0;
    let lastFocus = null;
    let editing = null; // 고치는 일정 id · 새로 만들기 = ''
    const runsOpen = new Map(); // 펼친 일정 id → 회차 목록(null = 받는 중)

    const pad = (n) => String(n).padStart(2, '0');
    const fmtAt = (ms) => {
      if (ms == null) return '—';
      const d = new Date(ms);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const isOpen = () => !$('sc-modal').hidden;
    const canWrite = () => !!data?.can_write;
    const dayName = (d) => t(`schedule.day.${d}`);
    const WHY = ['busy', 'missed', 'invoke_paused', 'agent_unavailable', 'bad_repeat']; // 그 밖의 사유(오류 코드)는 그대로

    function repeatText(r) {
      if (!r) return t('schedule.repeat_broken');
      if (r.kind === 'interval') return t('schedule.every_min', { n: r.minutes });
      if (r.kind === 'weekly') return t('schedule.weekly_at', { days: r.days.map(dayName).join('·'), time: r.time });
      return t(r.kind === 'daily' ? 'schedule.daily_at' : 'schedule.weekdays_at', { time: r.time });
    }
    function statusText(st, reason) {
      if (!st) return t('schedule.never');
      const s = t(`schedule.st.${st}`);
      return reason ? `${s} · ${WHY.includes(reason) ? t(`schedule.why.${reason}`) : reason}` : s;
    }

    async function load() {
      const my = ++loadN;
      let r;
      try {
        r = await api('GET', '/api/schedules');
      } catch (e) {
        if (my === loadN && isOpen()) notify(t('schedule.title'), e.message);
        return;
      }
      if (my !== loadN || !mounted) return;
      data = r;
      if (isOpen()) render();
    }

    async function loadRuns(id) {
      runsOpen.set(id, null);
      render();
      try {
        const r = await api('GET', `/api/schedules/${encodeURIComponent(id)}/runs?limit=20`);
        if (runsOpen.has(id)) runsOpen.set(id, r.runs);
      } catch (e) {
        runsOpen.delete(id);
        notify(t('schedule.title'), e.message);
      }
      if (isOpen()) render();
    }

    // ── 목록 ──
    function chip(cls, text) {
      return el('span', { class: `sc-chip ${cls}` }, text);
    }
    function runsList(list) {
      if (list === null) return el('p', { class: 'faint small sc-runs' }, t('schedule.loading'));
      if (!list.length) return el('p', { class: 'faint small sc-runs' }, t('schedule.no_runs'));
      return el(
        'ol',
        { class: 'sc-runs' },
        ...list.map((x) =>
          el(
            'li',
            { class: `sc-run st-${x.status}` },
            el('span', { class: 'sc-run-at' }, fmtAt(x.fired_at)),
            el('span', { class: 'sc-run-st' }, statusText(x.status, x.reason) + (x.missed ? ` (${t('schedule.missed_n', { n: x.missed })})` : '')),
            x.manual ? chip('man', t('schedule.manual')) : '',
            x.message_seq != null
              ? el('a', { class: 'seq-link', href: `#${x.thread_id}`, 'data-seq': String(x.message_seq), onclick: () => closeModal() }, `#${x.message_seq}`)
              : '',
          ),
        ),
      );
    }
    function render() {
      if (!data) return;
      const list = $('sc-list');
      list.replaceChildren();
      const on = data.schedules.filter((s) => s.enabled).length;
      $('sc-sum').textContent = t('schedule.sum', { n: data.schedules.length, on });
      $('sc-new').hidden = !canWrite() || editing !== null;
      $('sc-form').hidden = !canWrite() || editing === null;
      $('sc-status').textContent = canWrite() ? t('schedule.hint_master') : t('schedule.readonly');
      if (!data.schedules.length) {
        list.append(el('li', { class: 'sc-empty' }, t('schedule.empty')));
        return;
      }
      for (const s of data.schedules) {
        const tools = el('div', { class: 'sc-tools' });
        const toggle = el('input', { type: 'checkbox', class: 'sc-toggle', 'aria-label': t('schedule.toggle', { title: s.title }) });
        toggle.checked = s.enabled;
        toggle.disabled = !canWrite();
        toggle.addEventListener('change', () => setEnabled(s, toggle.checked, toggle));
        tools.append(el('label', { class: 'sc-check' }, toggle, ' ', t('schedule.enabled')));
        if (canWrite())
          tools.append(
            el('button', { type: 'button', class: 'small sc-run-now', onclick: () => runNow(s) }, t('schedule.run_now')),
            el('button', { type: 'button', class: 'small sc-edit', onclick: () => startEdit(s) }, t('schedule.edit')),
            el('button', { type: 'button', class: 'small danger sc-del', onclick: () => remove(s) }, t('schedule.delete')),
          );
        const open = runsOpen.has(s.id);
        tools.append(
          el(
            'button',
            { type: 'button', class: 'small sc-runs-btn', 'aria-expanded': String(open), onclick: () => (open ? (runsOpen.delete(s.id), render()) : loadRuns(s.id)) },
            open ? t('schedule.runs_hide') : t('schedule.runs_show'),
          ),
        );
        list.append(
          el(
            'li',
            { class: `sc-item${s.enabled ? '' : ' off'}`, 'data-id': s.id },
            el('div', { class: 'sc-head' }, el('strong', { class: 'sc-title' }, s.title), chip('id', s.id), s.enabled ? '' : chip('off', t('schedule.disabled'))),
            el(
              'div',
              { class: 'sc-meta' },
              el('span', {}, `${t('schedule.thread')}: ${s.thread_title ?? s.thread_id}`),
              el('span', {}, `${t('schedule.agent')}: ${s.agent_name ?? s.agent_id}`),
              el('span', {}, `${repeatText(s.repeat)}${s.tz !== 'Asia/Seoul' ? ` (${s.tz})` : ''}`),
            ),
            el(
              'div',
              { class: 'sc-meta' },
              el('span', {}, `${t('schedule.next')}: ${s.enabled ? fmtAt(s.next_at) : '—'}`),
              el('span', { class: `sc-last st-${s.last_status ?? 'none'}` }, `${t('schedule.last')}: ${s.last_at ? fmtAt(s.last_at) + ' · ' : ''}${statusText(s.last_status, s.last_reason)}`),
            ),
            el('div', { class: 'sc-body' }, s.body),
            tools,
            open ? runsList(runsOpen.get(s.id)) : '',
          ),
        );
      }
    }

    // ── 쓰기 ──
    async function setEnabled(s, on, box) {
      box.disabled = true;
      try {
        await api('PATCH', `/api/schedules/${encodeURIComponent(s.id)}`, { enabled: on });
        announce(on ? t('schedule.turned_on', { title: s.title }) : t('schedule.turned_off', { title: s.title }));
      } catch (e) {
        box.checked = !on;
        notify(t('schedule.title'), e.message);
      } finally {
        box.disabled = false;
      }
      load();
    }
    async function runNow(s) {
      const ok = await ask({ title: t('schedule.run_now_title', { title: s.title }), text: t('schedule.run_now_text', { agent: s.agent_name ?? s.agent_id }), ok: t('schedule.run_now') });
      if (!ok) return;
      try {
        const r = await api('POST', `/api/schedules/${encodeURIComponent(s.id)}/run`);
        announce(t('schedule.ran', { title: s.title, status: statusText(r.run.status, r.run.reason) }));
        if (runsOpen.has(s.id)) loadRuns(s.id);
      } catch (e) {
        notify(t('schedule.title'), e.message);
      }
      load();
    }
    async function remove(s) {
      const ok = await ask({ title: t('schedule.delete_title', { title: s.title }), text: t('schedule.delete_text'), ok: t('schedule.delete'), danger: true });
      if (!ok) return;
      try {
        await api('DELETE', `/api/schedules/${encodeURIComponent(s.id)}`);
        if (editing === s.id) closeForm();
        announce(t('schedule.deleted', { title: s.title }));
      } catch (e) {
        notify(t('schedule.title'), e.message);
      }
      load();
    }

    // ── 만들기/고치기 칸 ──
    function fillThreads(sel) {
      const ths = data?.choices?.threads ?? [];
      const box = $('sc-f-thread');
      box.replaceChildren(...ths.map((x) => el('option', { value: x.id }, x.title)));
      if (sel && !ths.some((x) => x.id === sel)) box.append(el('option', { value: sel }, sel));
      if (sel) box.value = sel;
    }
    function fillAgents(sel) {
      const th = (data?.choices?.threads ?? []).find((x) => x.id === $('sc-f-thread').value);
      const ags = th?.agents ?? [];
      const box = $('sc-f-agent');
      box.replaceChildren(...ags.map((a) => el('option', { value: a.id }, `${a.name} (${a.id})`)));
      if (!ags.length) box.append(el('option', { value: '' }, t('schedule.no_agents')));
      if (sel && ags.some((a) => a.id === sel)) box.value = sel;
    }
    function syncKind() {
      const k = $('sc-f-kind').value;
      $('sc-f-time-w').hidden = k === 'interval';
      $('sc-f-min-w').hidden = k !== 'interval';
      $('sc-f-days').hidden = k !== 'weekly';
    }
    function setDays(days) {
      for (const b of $('sc-f-days').querySelectorAll('input')) b.checked = days.includes(Number(b.value));
    }
    function openForm(s) {
      editing = s ? s.id : '';
      $('sc-form').reset();
      fillThreads(s?.thread_id);
      fillAgents(s?.agent_id);
      const r = s?.repeat ?? { kind: 'daily', time: '09:00' };
      $('sc-f-title').value = s?.title ?? '';
      $('sc-f-body').value = s?.body ?? '';
      $('sc-f-kind').value = r.kind;
      $('sc-f-time').value = r.time ?? '09:00';
      $('sc-f-min').value = String(r.minutes ?? 60);
      $('sc-f-tz').value = s?.tz ?? 'Asia/Seoul';
      setDays(r.days ?? [1, 2, 3, 4, 5]);
      $('sc-f-enabled').checked = s ? s.enabled : true;
      $('sc-f-save').textContent = s ? t('schedule.save') : t('schedule.create');
      syncKind();
      render();
      $('sc-f-title').focus();
    }
    function startEdit(s) {
      openForm(s);
    }
    function closeForm() {
      editing = null;
      $('sc-form').reset();
      render();
    }
    function repeatFromForm() {
      const k = $('sc-f-kind').value;
      if (k === 'interval') return { kind: k, minutes: Number($('sc-f-min').value) };
      const time = $('sc-f-time').value;
      if (k === 'weekly') return { kind: k, time, days: [...$('sc-f-days').querySelectorAll('input:checked')].map((b) => Number(b.value)) };
      return { kind: k, time };
    }

    // 요일 칸(일~토) — 조각 노드는 한 번만 만든다
    for (let d = 0; d < 7; d++)
      $('sc-f-days').append(el('label', { class: 'sc-check sc-day' }, el('input', { type: 'checkbox', value: String(d) }), ' ', dayName(d)));

    function openModal() {
      lastFocus = document.activeElement;
      $('sc-modal').hidden = false;
      render();
      load();
      $('sc-x').focus();
    }
    function closeModal() {
      if (!isOpen()) return;
      $('sc-modal').hidden = true;
      if (lastFocus?.isConnected) lastFocus.focus();
    }

    $('sc-menu').addEventListener('click', () => (isOpen() ? closeModal() : openModal()));
    $('sc-x').addEventListener('click', closeModal);
    $('sc-modal').addEventListener('click', (e) => {
      if (e.target === $('sc-modal')) closeModal();
    });
    $('sc-modal').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') (e.stopPropagation(), closeModal());
    });
    $('sc-new').addEventListener('click', () => openForm(null));
    $('sc-f-cancel').addEventListener('click', closeForm);
    $('sc-f-kind').addEventListener('change', syncKind);
    $('sc-f-thread').addEventListener('change', () => fillAgents(null));
    $('sc-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = {
        title: $('sc-f-title').value,
        body: $('sc-f-body').value,
        thread_id: $('sc-f-thread').value,
        agent_id: $('sc-f-agent').value,
        repeat: repeatFromForm(),
        tz: $('sc-f-tz').value.trim() || 'Asia/Seoul',
        enabled: $('sc-f-enabled').checked,
      };
      const btn = $('sc-f-save');
      btn.disabled = true;
      try {
        if (editing) await api('PATCH', `/api/schedules/${encodeURIComponent(editing)}`, body);
        else await api('POST', '/api/schedules', body);
        announce(editing ? t('schedule.saved') : t('schedule.created'));
        editing = null;
        await load();
      } catch (err) {
        notify(t('schedule.title'), err.message);
      } finally {
        btn.disabled = false;
      }
    });

    return {
      mount() {
        mounted = true; // 목록은 창을 열 때 받는다
      },
      unmount() {
        mounted = false;
        closeModal();
        editing = null;
        runsOpen.clear();
        data = null;
      },
      onNotice(n) {
        if (n.t !== 'schedules' || !mounted) return;
        if (isOpen()) {
          load();
          if (runsOpen.has(n.id) && runsOpen.get(n.id) !== null) loadRuns(n.id);
        } else data = null; // 닫혀 있으면 열 때 받는다
      },
    };
  },
});
