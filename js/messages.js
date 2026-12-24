// Organizer → manager messages.
// startInbox(): manager dashboard. New messages pop up with a chime until "Got it".
// startOutbox(): organizer page. Shows sent messages and whether the manager saw them.
import { el, toast } from './common.js?v=11';

const SYNC_MS = 8000;              // safety check in case a live message is missed
const POPUP_MAX_AGE_MS = 12 * 3600e3; // don't pop up messages older than 12 hours

const ts = (v) => (v ? Date.parse(String(v).replace(/(\.\d{3})\d+/, '$1')) || 0 : 0);
export const timeOf = (iso) => new Date(ts(iso)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const missingTable = (e) => e && (e.code === '42P01' || e.code === 'PGRST205' || /messages/i.test(e.message || '') && /exist|schema cache/i.test(e.message || ''));

// Shared: keep a live, sorted copy of recent messages
function messageFeed(sb, onChange) {
  const msgs = new Map();
  let disabled = false;
  let channel = null;

  async function load() {
    if (disabled) return;
    const { data, error } = await sb.from('messages').select('*').order('created_at', { ascending: false }).limit(50);
    if (error) {
      if (missingTable(error)) { disabled = true; onChange(msgs, { missing: true }); }
      return;
    }
    const ids = new Set(data.map((m) => m.id));
    for (const id of [...msgs.keys()]) if (!ids.has(id)) msgs.delete(id);
    for (const m of data) msgs.set(m.id, { ...(msgs.get(m.id) || {}), ...m });
    onChange(msgs, {});
  }

  channel = sb.channel('pm-msgs-' + Math.random().toString(36).slice(2, 8))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'messages' }, (p) => {
      if (p.eventType === 'DELETE') msgs.delete(p.old.id);
      else msgs.set(p.new.id, { ...(msgs.get(p.new.id) || {}), ...p.new });
      onChange(msgs, { live: p.eventType });
    })
    .subscribe((s) => { if (s === 'SUBSCRIBED') load(); });

  const timer = setInterval(() => { if (!document.hidden) load(); }, SYNC_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  load();

  return {
    msgs,
    load,
    stop() { clearInterval(timer); if (channel) sb.removeChannel(channel); },
    set(m) { msgs.set(m.id, { ...(msgs.get(m.id) || {}), ...m }); onChange(msgs, {}); },
  };
}

const sorted = (msgs) => [...msgs.values()].sort((a, b) => ts(b.created_at) - ts(a.created_at));

// ---------------------------------------------------------------------
// Sounds: a soft two-tone chime (three times for urgent)
// ---------------------------------------------------------------------
let audioCtx = null;
function chime(urgent) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const repeats = urgent ? 3 : 1;
    for (let r = 0; r < repeats; r++) {
      [[880, 0], [1320, 0.16]].forEach(([f, d]) => {
        const t = audioCtx.currentTime + r * 0.55 + d;
        const o = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(urgent ? 0.5 : 0.3, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
        o.connect(g).connect(audioCtx.destination);
        o.start(t); o.stop(t + 0.45);
      });
    }
    if (navigator.vibrate) navigator.vibrate(urgent ? [300, 120, 300, 120, 300] : [200]);
  } catch { /* sound not available */ }
}
// Browsers only allow sound after a tap/click on the page: unlock on the first one
function unlockAudio() {
  const go = () => {
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {}
    window.removeEventListener('pointerdown', go);
    window.removeEventListener('keydown', go);
  };
  window.addEventListener('pointerdown', go);
  window.addEventListener('keydown', go);
}

// ---------------------------------------------------------------------
// Manager inbox
// ---------------------------------------------------------------------
export function startInbox(sb, ui) {
  // ui: { popup, meta, body, count, ok, button, list, listDialog, corner }
  // Urgent messages: big pop-up in the middle that must be acknowledged.
  // Normal messages: notification cards in the top-right corner.
  unlockAudio();
  const busy = new Set();
  const shown = new Set();   // messages already announced with a chime
  let current = null;
  let baseTitle = document.title;
  let blink = null;

  const unseen = () => sorted(feed.msgs)
    .filter((m) => !m.seen_at && Date.now() - ts(m.created_at) < POPUP_MAX_AGE_MS)
    .reverse(); // oldest first

  function render(msgs, info = {}) {
    if (info.missing) {
      ui.button.title = 'Run the updated supabase/schema.sql to turn on messages';
      ui.button.textContent = 'Messages (off)';
      return;
    }
    const waiting = unseen();
    ui.button.textContent = waiting.length ? `Messages (${waiting.length} new)` : 'Messages';
    ui.button.classList.toggle('btn-primary', waiting.length > 0);

    // New messages: chime once each
    let fresh = false, urgent = false;
    for (const m of waiting) if (!shown.has(m.id)) { shown.add(m.id); fresh = true; urgent = urgent || m.urgent; }
    if (fresh) chime(urgent);

    // Urgent: the big pop-up shows the oldest unseen urgent message
    const urgentWaiting = waiting.filter((m) => m.urgent);
    const next = urgentWaiting[0];
    if (next) {
      if (!current || current.id !== next.id || !ui.popup.open) showPopup(next, urgentWaiting.length);
      else ui.count.textContent = urgentWaiting.length > 1 ? `1 of ${urgentWaiting.length}` : '';
    } else if (ui.popup.open) {
      ui.popup.close(); current = null;
    }

    // Normal: corner notifications
    renderCorner(waiting.filter((m) => !m.urgent));
    titleBlink(waiting.length);
    if (ui.listDialog.open) renderList();
  }

  function showPopup(m, total) {
    current = m;
    ui.popup.classList.toggle('urgent', !!m.urgent);
    ui.meta.textContent = `${m.urgent ? 'URGENT · ' : ''}Message from ${m.sender || 'the organizer'} · ${timeOf(m.created_at)}`;
    ui.body.textContent = m.body;
    ui.count.textContent = total > 1 ? `1 of ${total}` : '';
    if (!ui.popup.open) ui.popup.showModal();
    ui.ok.focus();
  }

  function titleBlink(n) {
    clearInterval(blink);
    if (!n) { document.title = baseTitle; return; }
    let on = false;
    blink = setInterval(() => { on = !on; document.title = on ? `🔔 (${n}) New message` : baseTitle; }, 1000);
  }

  const MAX_CARDS = 3;
  function renderCorner(list) {
    const box = ui.corner;
    const visible = list.slice(0, MAX_CARDS);
    const keep = new Set(visible.map((m) => m.id));
    // remove cards that were acknowledged
    for (const card of [...box.querySelectorAll('.note')]) if (!keep.has(card.dataset.id)) card.remove();
    // add new cards (newest at the top)
    let added = false;
    for (const m of visible) {
      if (box.querySelector(`.note[data-id="${CSS.escape(m.id)}"]`)) continue;
      added = true;
      const btn = el('button', { class: 'btn btn-sm btn-paper', type: 'button', onclick: () => acknowledge(m, btn) }, 'Got it ✓');
      const card = el('div', { class: 'note', role: 'alert', dataset: { id: m.id } },
        el('div', { class: 'note-head' },
          el('img', { src: 'assets/pm-logo.svg', alt: '' }),
          el('span', { class: 'label' }, `${m.sender || 'Organizer'} · ${timeOf(m.created_at)}`)),
        el('p', { class: 'note-body' }, m.body),
        el('div', { class: 'note-foot' }, btn));
      box.prepend(card);
    }
    let more = box.querySelector('.note-more');
    const extra = list.length - visible.length;
    if (extra > 0) {
      if (!more) { more = el('button', { class: 'note-more', type: 'button', onclick: () => ui.button.click() }); box.append(more); }
      more.textContent = `+${extra} more message${extra === 1 ? '' : 's'}`;
    } else if (more) more.remove();
    box.hidden = !list.length;
    // Show above any open window, but only re-raise it when a new card arrives
    // (re-showing replays the slide-in animation)
    try {
      const open = box.matches(':popover-open');
      if (list.length && box.showPopover && (!open || added)) { if (open) box.hidePopover(); box.showPopover(); }
      else if (!list.length && open) box.hidePopover();
    } catch { /* popover not supported: the corner is a normal fixed element */ }
  }

  async function acknowledge(m, btn) {
    if (!m || busy.has(m.id)) return;
    busy.add(m.id);
    if (btn) btn.disabled = true;
    const seen = new Date().toISOString();
    const { error } = await sb.from('messages').update({ seen_at: seen }).eq('id', m.id);
    busy.delete(m.id);
    if (btn) btn.disabled = false;
    if (error) { toast('Could not mark it as seen. Check your internet.', { error: true }); return; }
    feed.set({ ...m, seen_at: seen });
  }
  ui.ok.addEventListener('click', async () => {
    if (!current) return;
    ui.ok.disabled = true;
    await acknowledge(current);
    ui.ok.disabled = false;
  });
  ui.popup.addEventListener('cancel', (e) => e.preventDefault()); // must tap "Got it"

  function renderList() {
    const all = sorted(feed.msgs);
    ui.list.replaceChildren(...(all.length
      ? all.map((m) => el('li', { class: 'msg-row' + (m.urgent ? ' urgent' : '') },
          el('div', { class: 'msg-row-head' },
            el('span', { class: 'label' }, `${m.sender || 'Organizer'} · ${timeOf(m.created_at)}`),
            m.urgent ? el('span', { class: 'badge badge-ask' }, 'Urgent') : null,
            m.seen_at ? el('span', { class: 'badge' }, `Seen ${timeOf(m.seen_at)}`) : el('span', { class: 'badge badge-mine' }, 'New')),
          el('p', { class: 'msg-row-body' }, m.body)))
      : [el('li', { class: 'empty' }, 'No messages yet. Messages from the organizer appear here.')]));
  }
  ui.button.addEventListener('click', () => { renderList(); ui.listDialog.showModal(); });

  const feed = messageFeed(sb, render);
  return {
    stop() { feed.stop(); clearInterval(blink); document.title = baseTitle; if (ui.popup.open) ui.popup.close(); ui.corner.replaceChildren(); ui.corner.hidden = true; },
    setTitle(t) { baseTitle = t; },
  };
}

// ---------------------------------------------------------------------
// Organizer outbox
// ---------------------------------------------------------------------
export function startOutbox(sb, { list, onMissing }) {
  function render(msgs, info = {}) {
    if (info.missing) { onMissing && onMissing(); return; }
    const all = sorted(msgs);
    list.replaceChildren(...(all.length
      ? all.map((m) => el('li', { class: 'msg-row' + (m.urgent ? ' urgent' : '') },
          el('div', { class: 'msg-row-head' },
            el('span', { class: 'label' }, `${m.sender || 'Organizer'} · ${timeOf(m.created_at)}`),
            m.urgent ? el('span', { class: 'badge badge-ask' }, 'Urgent') : null,
            m.seen_at
              ? el('span', { class: 'badge seen' }, `Seen ✓ ${timeOf(m.seen_at)}`)
              : el('span', { class: 'badge waiting' }, 'Waiting for manager…')),
          el('p', { class: 'msg-row-body' }, m.body)))
      : [el('li', { class: 'empty' }, 'Nothing sent yet.')]));
  }
  const feed = messageFeed(sb, render);

  return {
    async send({ body, sender, urgent }) {
      const { data, error } = await sb.from('messages').insert({ body, sender: sender || null, urgent: !!urgent }).select().single();
      if (error) throw error;
      feed.set(data);
      return data;
    },
    async clear() {
      const { error } = await sb.from('messages').delete().gte('created_at', '1970-01-01T00:00:00Z');
      if (error) throw error;
      await feed.load();
    },
    stop() { feed.stop(); },
  };
}
