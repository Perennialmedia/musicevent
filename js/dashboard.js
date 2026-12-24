// Manager dashboard: see ranked requests, decide what the singer plays next.
import {
  CONFIG, isConfigured, createSupabase, showSetupNotice, createLive, groupRequests,
  el, eq, toast, debounce, setLiveIndicator, timeAgo, keepAwake, normalizeTitle, artwork,
} from './common.js?v=12';
import { searchSongs } from './songsearch.js?v=12';
import { startInbox } from './messages.js?v=12';

const $ = (id) => document.getElementById(id);

if (!isConfigured()) {
  showSetupNotice($('app'));
} else {
  start();
}

function start() {
  const sb = createSupabase({ persistSession: true });
  let live = null;
  let inbox = null;
  let filter = 'all';
  const lastVotes = new Map();
  const busy = new Set();

  // ------------------------------------------------------------------
  // Sign in
  // ------------------------------------------------------------------
  async function boot() {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) return showLogin();
    const { data: ok, error } = await sb.rpc('am_i_manager');
    if (error || !ok) {
      if (!error) await sb.auth.signOut();
      showLogin(error ? 'Could not check your access. Check your internet and try again.' : 'This login is not set up as the manager yet. Run the last step of supabase/schema.sql (see README).');
      return;
    }
    showDashboard();
  }

  function showLogin(message = '') {
    if (live) { live.stop(); live = null; }
    if (inbox) { inbox.stop(); inbox = null; }
    $('dashView').hidden = true;
    $('loginView').hidden = false;
    $('loginMsg').textContent = message;
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginBtn').disabled = true;
    $('loginMsg').textContent = '';
    const { error } = await sb.auth.signInWithPassword({ email: CONFIG.MANAGER_EMAIL, password: $('password').value });
    $('loginBtn').disabled = false;
    if (error) {
      console.warn('Sign-in error', error);
      $('loginMsg').textContent = /invalid/i.test(error.message || '')
        ? `Wrong password, or no manager account with the email ${CONFIG.MANAGER_EMAIL} in Supabase.`
        : /confirm/i.test(error.message || '')
          ? 'The manager account is not confirmed yet. In Supabase → Authentication → Users, confirm it.'
          : (error.message || 'Could not sign in. Try again.');
      $('password').select();
      return;
    }
    boot();
  });

  $('showPw').addEventListener('click', () => {
    const pw = $('password');
    pw.type = pw.type === 'password' ? 'text' : 'password';
    $('showPw').textContent = pw.type === 'password' ? 'Show' : 'Hide';
    pw.focus();
  });

  $('signOut').addEventListener('click', async () => { await sb.auth.signOut(); showLogin(); });

  // ------------------------------------------------------------------
  // Dashboard
  // ------------------------------------------------------------------
  function showDashboard() {
    $('loginView').hidden = true;
    $('dashView').hidden = false;
    $('venueName').textContent = CONFIG.CLIENT.name;
    keepAwake();
    inbox = startInbox(sb, {
      popup: $('msgPop'), meta: $('msgMeta'), body: $('msgBody'), count: $('msgCount'), ok: $('msgOk'),
      button: $('inboxBtn'), list: $('inboxList'), listDialog: $('inboxDialog'), corner: $('msgCorner'),
    });
    live = createLive(sb, {
      withSetlist: true,
      onChange: (s) => { render(s); refreshStatsSoon(); },
      onStatus: (s) => setLiveIndicator($('live'), s),
    });
    refreshStats();
  }

  async function refreshStats() {
    const { data } = await sb.rpc('event_stats');
    if (!data) return;
    $('stats').replaceChildren(
      stat(data.songs, 'Songs'), stat(data.votes, 'Votes'), stat(data.guests, 'Guests'),
    );
  }
  const refreshStatsSoon = debounce(refreshStats, 700);
  setInterval(() => { if (live && !document.hidden) refreshStats(); }, 30000);
  const stat = (n, label) => el('div', { class: 'stat' }, el('b', {}, n), el('span', {}, label));

  // Status changes
  async function setStatus(r, status, okMsg) {
    if (busy.has(r.id)) return;
    busy.add(r.id); render(live.state);
    const { error } = await sb.rpc('set_request_status', { p_request: r.id, p_status: status });
    busy.delete(r.id);
    if (error) { toast(error.message, { error: true }); render(live.state); return; }
    if (status === 'playing') {
      for (const x of live.state.requests.values()) if (x.status === 'playing' && x.id !== r.id) live.upsertLocal({ ...x, status: 'played' });
    }
    live.upsertLocal({ ...r, status, status_changed_at: new Date().toISOString() });
    if (okMsg) toast(okMsg);
  }

  async function approve(r) {
    await setStatus(r, 'approved', `“${r.title}” added to Up next`);
    // The singer confirmed they know it: remember it on the setlist too
    if (!r.on_setlist) {
      await sb.from('setlist').upsert({ title: r.title, artist: r.artist || null }, { onConflict: 'song_key', ignoreDuplicates: true });
    }
  }

  async function removeRequest(r) {
    if (!confirm(`Delete “${r.title}” and its votes?`)) return;
    const { error } = await sb.from('requests').delete().eq('id', r.id);
    if (error) return toast(error.message, { error: true });
    live.removeLocal(r.id);
  }

  // Open / close requests
  $('openToggle').addEventListener('change', async (e) => {
    const open = e.target.checked;
    const { error } = await sb.from('event_settings').update({ requests_open: open, updated_at: new Date().toISOString() }).eq('id', 1);
    if (error) { toast(error.message, { error: true }); e.target.checked = !open; return; }
    toast(open ? 'Requests are open' : 'Requests are paused');
    live.state.settings = { ...live.state.settings, requests_open: open };
    render(live.state);
  });

  // Filters
  $('filters').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    filter = b.dataset.f;
    for (const c of $('filters').children) c.setAttribute('aria-pressed', String(c === b));
    render(live.state);
  });

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------
  function render(state) {
    if (!state.loaded) return;
    const s = state.settings || {};
    const g = groupRequests(state.requests);

    $('eventName').textContent = s.event_name || 'Perennial Live Sessions';
    $('songListBtn').textContent = `Song list (${(state.setlist || []).length})`;
    $('openToggle').checked = !!s.requests_open;
    $('openLabel').textContent = s.requests_open ? 'Requests on' : 'Requests off';
    $('openLabel').title = s.requests_open ? 'Requests are open' : 'Requests are paused';

    // Now playing
    const now = g.playing[0];
    const box = $('now');
    box.classList.toggle('idle', !now);
    if (now) {
      box.replaceChildren(...[
        el('p', { class: 'label' }, eq(), 'Now playing'),
        el('div', { class: 't' }, now.title),
        now.artist ? el('div', { class: 'a' }, now.artist) : null,
        el('div', { class: 'actions' },
          el('button', { class: 'btn btn-primary', type: 'button', disabled: busy.has(now.id), onclick: () => setStatus(now, 'played', 'Marked as played') }, '✓ Done, mark played'),
          g.approved[0] ? el('button', { class: 'btn', type: 'button', onclick: () => setStatus(g.approved[0], 'playing') }, `▶ Next: ${g.approved[0].title}`) : null,
          el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setStatus(now, 'approved') }, 'Back to Up next')),
      ].filter(Boolean));
    } else {
      box.replaceChildren(
        el('p', { class: 'label' }, 'Now playing'),
        el('div', { class: 't', style: 'color:var(--fog)' }, 'Nothing yet'),
        el('div', { class: 'actions' },
          g.approved[0]
            ? el('button', { class: 'btn btn-primary', type: 'button', onclick: () => setStatus(g.approved[0], 'playing') }, `▶ Play “${g.approved[0].title}”`)
            : el('p', { class: 'muted small', style: 'margin:0' }, 'Pick a song from Requests, press “Singer knows it”, then play it from Up next.')),
      );
    }

    // Up next
    $('upNext').replaceChildren(...(g.approved.length
      ? g.approved.map((r) => row(r, [
          btn('▶ Play now', () => setStatus(r, 'playing'), r, 'btn-ok'),
          btn('Back', () => setStatus(r, 'pending'), r),
          btn('Skip', () => setStatus(r, 'skipped'), r, 'btn-danger'),
        ]))
      : [el('li', { class: 'empty' }, 'Nothing confirmed yet.')]));

    // Requests
    let pending = g.pending;
    if (filter === 'setlist') pending = pending.filter((r) => r.on_setlist);
    if (filter === 'ask') pending = pending.filter((r) => !r.on_setlist);
    $('pending').replaceChildren(...(pending.length
      ? pending.map((r) => row(r, [
          btn('✓ Singer knows it', () => approve(r), r, 'btn-ok'),
          btn('▶ Play now', () => setStatus(r, 'playing'), r),
          btn('Skip', () => setStatus(r, 'skipped'), r, 'btn-danger'),
        ], { showAge: true }))
      : [el('li', { class: 'empty' }, g.pending.length ? 'No requests match this filter.' : `No requests yet. When guests request songs, they appear here. (Your song list${(state.setlist || []).length ? ` has ${(state.setlist || []).length} song${(state.setlist || []).length === 1 ? '' : 's'}` : ' is empty'}: open it with the “Song list” button.)`)]));

    // Played / skipped
    $('playedSummary').textContent = `Played (${g.played.length})`;
    $('played').replaceChildren(...g.played.map((r) => row(r, [
      btn('Play again', () => setStatus(r, 'playing'), r),
    ], { when: true })));
    $('skippedSummary').textContent = `Skipped (${g.skipped.length})`;
    $('skipped').replaceChildren(...g.skipped.map((r) => row(r, [
      btn('Restore', () => setStatus(r, 'pending'), r),
      btn('Delete', () => removeRequest(r), r, 'btn-danger'),
    ])));

    if ($('songListDialog').open) renderSetlist(state);
    for (const r of state.requests.values()) lastVotes.set(r.id, r.votes);
  }

  function row(r, actions, { showAge = false, when = false } = {}) {
    const changed = lastVotes.has(r.id) && lastVotes.get(r.id) !== r.votes;
    return el('li', { class: 'row' + (changed ? ' flash' : '') },
      el('div', { class: 'votes' }, el('b', {}, r.votes), el('span', {}, r.votes === 1 ? 'vote' : 'votes')),
      el('div', {},
        el('div', { class: 'title' }, r.title),
        r.artist ? el('div', { class: 'artist' }, r.artist) : null,
        el('div', { class: 'meta' },
          r.on_setlist
            ? el('span', { class: 'badge badge-setlist' }, 'On song list')
            : r.source === 'manager' ? null
            : el('span', { class: 'badge badge-ask', title: 'Not on the setlist: check the singer knows it' }, 'Ask the singer'),
          r.source === 'manager' ? el('span', { class: 'badge' }, 'Added by you') : null,
          showAge ? el('span', { class: 'small muted' }, timeAgo(r.created_at)) : null,
          when ? el('span', { class: 'small muted' }, timeAgo(r.status_changed_at)) : null)),
      el('div', { class: 'acts' }, actions),
    );
  }

  function btn(text, onclick, r, extra = '') {
    return el('button', { class: `btn btn-sm ${extra}`, type: 'button', disabled: busy.has(r.id), onclick }, text);
  }

  // ------------------------------------------------------------------
  // Settings drawer
  // ------------------------------------------------------------------
  function openDrawer() {
    const s = live.state.settings || {};
    $('sEvent').value = s.event_name || '';
    $('sArtist').value = s.artist_name || '';
    $('sMax').value = s.max_requests_per_guest ?? 0;
    $('sCooldown').value = s.request_cooldown_seconds ?? 60;
    $('drawer').hidden = false; $('drawerBg').hidden = false;
  }
  function closeDrawer() { $('drawer').hidden = true; $('drawerBg').hidden = true; }
  $('settingsBtn').addEventListener('click', openDrawer);
  $('closeDrawer').addEventListener('click', closeDrawer);
  $('drawerBg').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const patch = {
      event_name: $('sEvent').value.trim() || 'Perennial Live Sessions',
      artist_name: $('sArtist').value.trim(),
      max_requests_per_guest: Math.min(100, Math.max(0, parseInt($('sMax').value, 10) || 0)),
      request_cooldown_seconds: Math.min(3600, Math.max(0, parseInt($('sCooldown').value, 10) || 0)),
      updated_at: new Date().toISOString(),
    };
    const { error } = await sb.from('event_settings').update(patch).eq('id', 1);
    if (error) return toast(error.message, { error: true });
    live.state.settings = { ...live.state.settings, ...patch };
    render(live.state);
    toast('Settings saved');
  });

  $('addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('addTitle').value.trim();
    const artist = $('addArtist').value.trim();
    if (!title) return;
    const { data, error } = await sb.from('requests')
      .insert({ title, artist: artist || null, source: 'manager', status: 'approved' })
      .select().single();
    if (error) {
      return toast(error.code === '23505' ? 'That song is already on the list.' : error.message, { error: true });
    }
    live.upsertLocal(data);
    $('addTitle').value = ''; $('addArtist').value = '';
    toast(`“${title}” added to Up next`);
  });

  $('setlistForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const rows = parseSetlist($('setlistText').value);
    if (!rows.length) return;
    const { error } = await sb.from('setlist').upsert(rows, { onConflict: 'song_key', ignoreDuplicates: true });
    if (error) return toast(error.message, { error: true });
    $('setlistText').value = '';
    toast(`${rows.length} song${rows.length === 1 ? '' : 's'} added to the song list`);
    live.refresh();
  });

  $('setlistFilter').addEventListener('input', () => renderSetlist(live.state));

  // ------------------------------------------------------------------
  // Song list pop-up
  // ------------------------------------------------------------------
  const slDialog = $('songListDialog');
  let slSearch = { term: '', results: [], loading: false, controller: null };

  $('songListBtn').addEventListener('click', () => {
    closeDrawer();
    slDialog.showModal();
    renderSetlist(live.state);
    $('slSearch').focus();
  });
  $('closeSongList').addEventListener('click', () => slDialog.close());
  slDialog.addEventListener('click', (e) => { if (e.target === slDialog) slDialog.close(); });

  async function saveSettings(patch, okMsg) {
    const { error } = await sb.from('event_settings').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', 1);
    if (error) { toast(error.message, { error: true }); renderSetlist(live.state); return false; }
    live.state.settings = { ...live.state.settings, ...patch };
    renderSetlist(live.state);
    if (okMsg) toast(okMsg);
    return true;
  }
  $('slShow').addEventListener('change', (e) => saveSettings({ show_setlist: e.target.checked },
    e.target.checked ? 'Guests can now browse the song list' : 'Song list hidden from guests'));
  $('slOnly').addEventListener('change', (e) => saveSettings(
    e.target.checked ? { setlist_only: true, show_setlist: true } : { setlist_only: false },
    e.target.checked ? 'Guests can now only request songs from the list' : 'Guests can request any song again'));

  async function addToSetlist(title, artist) {
    const { error } = await sb.from('setlist').upsert({ title, artist: artist || null }, { onConflict: 'song_key', ignoreDuplicates: true });
    if (error) { toast(error.message, { error: true }); return false; }
    toast(`“${title}” added to the song list`);
    const { data } = await sb.from('setlist').select('*').order('title').limit(5000);
    if (data) { live.state.setlist = data; render(live.state); renderSetlist(live.state); }
    return true;
  }

  const runSlSearch = debounce(async (term) => {
    if (slSearch.controller) slSearch.controller.abort();
    if (term.length < 2) { slSearch.results = []; slSearch.loading = false; renderSetlist(live.state); return; }
    const controller = new AbortController();
    slSearch.controller = controller;
    slSearch.loading = true; renderSetlist(live.state);
    try {
      const results = await searchSongs(term, { limit: 10, signal: controller.signal });
      if (controller.signal.aborted) return;
      slSearch.results = results;
    } catch (err) {
      if (err.name === 'AbortError') return;
      slSearch.results = [];
    }
    slSearch.loading = false;
    renderSetlist(live.state);
  }, 400);
  $('slSearch').addEventListener('input', (e) => { slSearch.term = e.target.value.trim(); runSlSearch(slSearch.term); });

  $('slManual').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('slTitle2').value.trim();
    if (!title) return;
    if (await addToSetlist(title, $('slArtist2').value.trim())) { $('slTitle2').value = ''; $('slArtist2').value = ''; }
  });

  function renderSetlist(state) {
    const all = state.setlist || [];
    const st = state.settings || {};
    $('slShow').checked = !!(st.show_setlist || st.setlist_only);
    $('slShow').disabled = !!st.setlist_only;
    $('slOnly').checked = !!st.setlist_only;
    $('slTitle').textContent = `Song list (${all.length})`;
    $('setlistCount').textContent = `(${all.length})`;

    // Search results to add
    const onList = new Set(all.map((x) => normalizeTitle(x.title)));
    $('slResults').replaceChildren(...(slSearch.loading
      ? [el('li', { class: 'muted small' }, el('span', { class: 'spinner' }), '  Searching…')]
      : slSearch.results.map((x) => el('li', { class: 'song no-rank' },
          artwork(x.artwork),
          el('div', { class: 'song-text' }, el('div', { class: 'song-title' }, x.title), el('div', { class: 'song-artist' }, x.artist)),
          onList.has(x.key)
            ? el('span', { class: 'badge badge-setlist' }, 'On the list')
            : el('button', { class: 'btn btn-sm btn-ok', type: 'button', onclick: () => addToSetlist(x.title, x.artist) }, '+ Add')))));

    const f = normalizeTitle($('setlistFilter').value);
    const items = f ? all.filter((x) => normalizeTitle(`${x.title} ${x.artist || ''}`).includes(f)) : all;
    $('setlistItems').replaceChildren(...(items.length
      ? items.map((x) => el('li', {},
          el('span', {}, el('b', {}, x.title), x.artist ? el('span', { class: 'muted' }, ` · ${x.artist}`) : null),
          el('button', {
            class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Remove ${x.title}`,
            onclick: async () => {
              const { error } = await sb.from('setlist').delete().eq('id', x.id);
              if (error) return toast(error.message, { error: true });
              state.setlist = state.setlist.filter((y) => y.id !== x.id);
              renderSetlist(state);
              render(state);
            },
          }, 'Remove')))
      : [el('li', { class: 'muted' }, all.length ? 'No matches.' : 'No songs yet. Search above to add songs, or paste a list.')]));
  }

  $('resetBtn').addEventListener('click', async () => {
    const answer = prompt('This deletes ALL requests and votes. Type RESET to confirm.');
    if (answer !== 'RESET') return;
    const { error } = await sb.rpc('reset_event');
    if (error) return toast(error.message, { error: true });
    toast('All requests cleared');
    live.refresh();
    refreshStats();
  });

  boot();
}

// "Title - Artist" per line (also accepts – — | as separators)
export function parseSetlist(text) {
  const seen = new Set();
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(\d+[.)]\s*|[-*•]\s+)/, '').trim();
    if (!line) continue;
    const m = line.match(/^(.*?)\s+[-–—|]\s+(.*)$/);
    const title = (m ? m[1] : line).trim().slice(0, 120);
    const artist = (m ? m[2] : '').trim().slice(0, 120) || null;
    const key = normalizeTitle(title);
    if (!title || seen.has(key)) continue;
    seen.add(key);
    out.push({ title, artist });
  }
  return out;
}
