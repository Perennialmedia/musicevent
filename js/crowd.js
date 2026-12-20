// Guest page: search, request, vote, see what's playing.
import {
  CONFIG, isConfigured, createSupabase, showSetupNotice, createLive, groupRequests,
  guestId, normalizeTitle, el, artwork, eq, toast, debounce, setLiveIndicator, agencyCredit, publicUrl,
} from './common.js';
import { searchSongs } from './songsearch.js';

const $ = (id) => document.getElementById(id);
const QUEUE_PREVIEW = 25;

if (!isConfigured()) {
  showSetupNotice($('app'));
} else {
  start();
}

function start() {
  const sb = createSupabase();
  const me = guestId();
  const myVotes = new Map(); // request id -> true if I requested it, false if I voted
  const lastVotes = new Map(); // for the flash effect when a count changes
  let showAll = false;
  let search = { term: '', catalog: [], loading: false, error: false, controller: null };
  let busy = new Set(); // request keys / ids with a call in flight

  renderFooter();

  const live = createLive(sb, {
    withSetlist: true,
    onChange: render,
    onStatus: (s) => setLiveIndicator($('live'), s),
  });

  // Which songs has this phone already voted for?
  loadMyVotes();
  async function loadMyVotes() {
    const { data, error } = await sb.rpc('my_votes', { p_guest: me });
    if (error) { console.warn(error); return; }
    myVotes.clear();
    for (const v of data) myVotes.set(v.request_id, v.is_request);
    render(live.state);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadMyVotes(); });

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------
  async function requestSong({ title, artist = '', artwork: art = null, source = 'custom' }) {
    const key = normalizeTitle(title);
    if (busy.has(key)) return;
    busy.add(key); render(live.state);
    try {
      const { data, error } = await sb.rpc('request_song', {
        p_guest: me, p_title: title, p_artist: artist || null, p_artwork: art, p_source: source,
      });
      if (error) throw error;
      handleResult(data);
      if (data.result === 'added' || data.result === 'voted') {
        clearSearch();
        scrollToRequest(data.request && data.request.id);
      }
    } catch (err) {
      console.error(err);
      toast('Could not send that. Check your internet and try again.', { error: true });
    } finally {
      busy.delete(key); render(live.state);
    }
  }

  async function toggleVote(req) {
    if (busy.has(req.id)) return;
    const mine = myVotes.get(req.id);
    if (mine === true) { toast('This is your request. Ask friends to vote for it!'); return; }
    busy.add(req.id); render(live.state);
    try {
      const fn = mine === false ? 'unvote' : 'vote';
      const { data, error } = await sb.rpc(fn, { p_guest: me, p_request: req.id });
      if (error) throw error;
      if (data.result === 'unvoted') {
        myVotes.delete(req.id);
        live.upsertLocal(data.request);
      } else {
        handleResult(data);
      }
    } catch (err) {
      console.error(err);
      toast('Could not send your vote. Check your internet and try again.', { error: true });
    } finally {
      busy.delete(req.id); render(live.state);
    }
  }

  function handleResult(data) {
    const r = data.request;
    if (r) live.upsertLocal(r);
    switch (data.result) {
      case 'added': myVotes.set(r.id, true); toast('Requested! Share the link so friends can vote for it.'); break;
      case 'voted': myVotes.set(r.id, false); toast('Vote added. It’s moving up!'); break;
      case 'already_voted': if (!myVotes.has(r.id)) myVotes.set(r.id, false); toast('You already voted for this one.'); break;
      case 'playing': toast('That one is playing right now! 🎶'); break;
      case 'played': toast('Already played tonight. Pick another one?'); break;
      case 'skipped': toast('The singer can’t do this one tonight. Try another!'); break;
      case 'closed': toast('Requests are paused right now.'); live.refresh(); break;
      case 'limit': toast(`You’ve made ${data.limit} requests. Vote for other songs instead!`); break;
      default: toast('Something went wrong. Try again.', { error: true });
    }
  }

  function scrollToRequest(id) {
    if (!id) return;
    setTimeout(() => {
      const node = document.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (node) { node.scrollIntoView({ behavior: 'smooth', block: 'center' }); node.classList.add('flash'); }
    }, 350);
  }

  // ------------------------------------------------------------------
  // Search
  // ------------------------------------------------------------------
  const q = $('q');
  const runSearch = debounce(async (term) => {
    if (search.controller) search.controller.abort();
    if (term.length < 2) { search.catalog = []; search.loading = false; render(live.state); return; }
    const controller = new AbortController();
    search.controller = controller;
    search.loading = true; search.error = false; render(live.state);
    try {
      const results = await searchSongs(term, { signal: controller.signal });
      if (controller.signal.aborted) return;
      search.catalog = results;
    } catch (err) {
      if (err.name === 'AbortError') return;
      search.catalog = []; search.error = true;
    }
    search.loading = false;
    render(live.state);
  }, 400);

  q.addEventListener('input', () => {
    search.term = q.value.trim();
    $('clearQ').hidden = !q.value;
    runSearch(search.term);
    render(live.state);
  });
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') q.blur(); });
  $('clearQ').addEventListener('click', () => { clearSearch(); q.focus(); });

  function clearSearch() {
    q.value = ''; search.term = ''; search.catalog = []; search.loading = false;
    $('clearQ').hidden = true;
    if (search.controller) search.controller.abort();
    render(live.state);
  }

  $('setlistFilter').addEventListener('input', () => render(live.state));
  $('showAll').addEventListener('click', () => { showAll = !showAll; render(live.state); });

  // Share
  $('shareBtn').addEventListener('click', async () => {
    const url = publicUrl();
    const text = `Pick the next song at ${CONFIG.CLIENT.name}! Request or vote here:`;
    try {
      if (navigator.share) await navigator.share({ title: document.title, text, url });
      else { await navigator.clipboard.writeText(url); toast('Link copied!'); }
    } catch { /* cancelled */ }
  });

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------
  function render(state) {
    const s = state.settings || {};
    const g = groupRequests(state.requests);
    const byKey = new Map();
    for (const r of state.requests.values()) byKey.set(normalizeTitle(r.title), r);
    const open = state.loaded ? !!s.requests_open : true;

    // Header
    if (s.event_name) { $('eventName').textContent = s.event_name; document.title = `Request a song · ${s.event_name}`; }
    const artistLine = $('artistLine');
    artistLine.hidden = !s.artist_name;
    if (s.artist_name) artistLine.replaceChildren('Performing live: ', el('b', {}, s.artist_name));
    $('closedBanner').hidden = open;
    $('requestBox').style.opacity = open ? '' : '.55';
    q.disabled = !open;

    // Now playing
    const now = g.playing[0];
    const np = $('nowPlaying');
    np.hidden = !now;
    if (now) {
      np.replaceChildren(
        artwork(now.artwork_url),
        el('div', {},
          el('p', { class: 'label' }, eq(), 'Now playing'),
          el('div', { class: 't' }, now.title),
          now.artist ? el('div', { class: 'muted' }, now.artist) : null),
      );
    }

    // Search results
    renderResults(state, byKey, open);

    // Up next
    $('upNextSec').hidden = g.approved.length === 0;
    $('upNext').replaceChildren(...g.approved.map((r) => songRow(r, { open })));

    // Most requested
    const pending = showAll ? g.pending : g.pending.slice(0, QUEUE_PREVIEW);
    $('queue').replaceChildren(
      ...(pending.length
        ? pending.map((r, i) => songRow(r, { rank: i + 1, open }))
        : [el('li', { class: 'empty' }, !state.loaded ? 'Loading requests…' : state.requests.size ? 'Nothing waiting right now. Request a song above!' : 'No requests yet. Be the first! Search for a song above.')]),
    );
    $('showAll').hidden = g.pending.length <= QUEUE_PREVIEW;
    $('showAll').textContent = showAll ? 'Show fewer' : `Show all ${g.pending.length}`;

    // Setlist
    const sl = state.setlist || [];
    $('setlistSec').hidden = sl.length === 0;
    $('setlistSummary').textContent = `Songs ${s.artist_name || 'the singer'} knows (${sl.length})`;
    const f = normalizeTitle($('setlistFilter').value);
    const filtered = f ? sl.filter((x) => normalizeTitle(`${x.title} ${x.artist || ''}`).includes(f)) : sl;
    $('setlist').replaceChildren(...filtered.slice(0, 300).map((x) =>
      resultRow({ title: x.title, artist: x.artist, source: 'setlist', onSetlist: true }, byKey, open)));

    // Played
    $('playedSec').hidden = g.played.length === 0;
    $('playedSummary').textContent = `Played tonight (${g.played.length})`;
    $('played').replaceChildren(...g.played.map((r) => songRow(r, { played: true })));

    for (const r of state.requests.values()) lastVotes.set(r.id, r.votes);
  }

  function songRow(r, { rank, open = true, played = false } = {}) {
    const voted = myVotes.has(r.id);
    const mine = myVotes.get(r.id) === true;
    const changed = lastVotes.has(r.id) && lastVotes.get(r.id) !== r.votes;
    const li = el('li', { class: 'song' + (rank ? '' : ' no-rank') + (changed ? ' flash' : ''), dataset: { id: r.id } },
      rank ? el('span', { class: 'rank' + (rank <= 3 ? ' top' : '') }, rank) : null,
      artwork(r.artwork_url),
      el('div', { class: 'song-text' },
        el('div', { class: 'song-title' }, r.title),
        r.artist ? el('div', { class: 'song-artist' }, r.artist) : null,
        mine || r.on_setlist ? el('div', { class: 'song-meta' },
          mine ? el('span', { class: 'badge badge-mine' }, 'Your pick') : null,
          r.on_setlist ? el('span', { class: 'badge badge-setlist' }, 'On setlist') : null) : null),
      played
        ? el('span', { class: 'label' }, `${r.votes} ${r.votes === 1 ? 'vote' : 'votes'}`)
        : el('button', {
            class: 'vote', type: 'button',
            'aria-pressed': String(voted),
            'aria-label': `${voted ? 'Remove vote for' : 'Vote for'} ${r.title}, ${r.votes} votes`,
            disabled: !open || busy.has(r.id),
            onclick: () => toggleVote(r),
          }, el('span', { class: 'arrow' }, voted ? '✓' : '▲'), el('span', { class: 'count' }, r.votes)),
    );
    return li;
  }

  function renderResults(state, byKey, open) {
    const box = $('results');
    const term = search.term;
    if (!term) { box.replaceChildren(); return; }
    const t = normalizeTitle(term);
    const words = t.split(' ').filter(Boolean);
    const matches = (text) => { const n = normalizeTitle(text); return words.every((w) => n.includes(w)); };

    const shown = new Set();
    const groups = [];

    // 1. Songs the singer knows
    const setMatches = (state.setlist || []).filter((x) => matches(`${x.title} ${x.artist || ''}`)).slice(0, 6);
    if (setMatches.length) {
      groups.push(['The singer knows these', setMatches.map((x) => {
        shown.add(normalizeTitle(x.title));
        return resultRow({ title: x.title, artist: x.artist, source: 'setlist', onSetlist: true }, byKey, open);
      })]);
    }

    // 2. Already requested
    const reqMatches = [...state.requests.values()]
      .filter((r) => ['pending', 'approved', 'playing'].includes(r.status) && !shown.has(normalizeTitle(r.title)) && matches(`${r.title} ${r.artist || ''}`))
      .slice(0, 5);
    if (reqMatches.length) {
      groups.push(['Already requested: add your vote', reqMatches.map((r) => {
        shown.add(normalizeTitle(r.title));
        return resultRow({ title: r.title, artist: r.artist, artwork: r.artwork_url, source: r.source, onSetlist: r.on_setlist }, byKey, open);
      })]);
    }

    // 3. Everything else from the catalogue
    const cat = search.catalog.filter((x) => !shown.has(x.key));
    if (cat.length) {
      groups.push(['All songs', cat.map((x) => {
        shown.add(x.key);
        return resultRow({ title: x.title, artist: x.artist, artwork: x.artwork, source: 'catalog' }, byKey, open);
      })]);
    }

    const nodes = groups.map(([label, rows]) => el('div', {}, el('p', { class: 'label group-label' }, label), el('ul', { class: 'list' }, rows)));

    if (search.loading) nodes.push(el('p', { class: 'muted small', style: 'margin:0 4px' }, el('span', { class: 'spinner' }), '  Searching…'));
    else if (search.error) nodes.push(el('p', { class: 'muted small', style: 'margin:0 4px' }, 'Song search is not responding. You can still request it by name below.'));
    else if (term.length >= 2 && !groups.length) nodes.push(el('p', { class: 'muted small', style: 'margin:0 4px' }, 'No matches found.'));

    // 4. Request exactly what was typed
    if (term.length >= 2 && !shown.has(t)) {
      const key = normalizeTitle(term);
      nodes.push(el('div', { class: 'custom' },
        el('p', { class: 'small muted' }, 'Can’t find it? Send it exactly as typed:'),
        el('button', {
          class: 'btn btn-primary btn-block', type: 'button', disabled: !open || busy.has(key),
          onclick: () => requestSong({ title: term, source: 'custom' }),
        }, busy.has(key) ? 'Sending…' : `Request “${term}”`)));
    }
    box.replaceChildren(...nodes);
  }

  function resultRow(song, byKey, open) {
    const key = normalizeTitle(song.title);
    const existing = byKey.get(key);
    let label = 'Request';
    let disabled = !open || busy.has(key) || (existing && busy.has(existing.id));
    let cls = 'btn btn-sm result-action';
    let action = () => requestSong(song);

    if (existing) {
      const voted = myVotes.has(existing.id);
      if (existing.status === 'playing') { label = 'Playing now'; disabled = true; }
      else if (existing.status === 'played') { label = 'Played'; disabled = true; }
      else if (existing.status === 'skipped') { label = 'Not tonight'; disabled = true; }
      else if (voted) { label = myVotes.get(existing.id) ? 'Your pick' : 'Voted ✓'; disabled = true; cls += ' btn-tan'; }
      else { label = `+1 Vote (${existing.votes})`; action = () => toggleVote(existing); }
    }
    if (busy.has(key)) label = 'Sending…';

    return el('li', { class: 'song no-rank' },
      artwork(song.artwork || (existing && existing.artwork_url)),
      el('div', { class: 'song-text' },
        el('div', { class: 'song-title' }, song.title),
        song.artist ? el('div', { class: 'song-artist' }, song.artist) : null,
        song.onSetlist || (existing && existing.on_setlist) ? el('div', { class: 'song-meta' }, el('span', { class: 'badge badge-setlist' }, 'On setlist')) : null),
      el('button', { class: cls, type: 'button', disabled, onclick: action }, label),
    );
  }

  function renderFooter() {
    const C = CONFIG.CLIENT;
    $('footer').replaceChildren(
      agencyCredit(),
      el('div', { class: 'client-line' },
        el('span', {}, `Live at ${C.name}`),
        C.instagram ? el('a', { href: C.instagram, target: '_blank', rel: 'noopener' }, 'Follow on Instagram ↗') : null,
        C.website ? el('a', { href: C.website, target: '_blank', rel: 'noopener' }, 'Website ↗') : null),
    );
  }
}
