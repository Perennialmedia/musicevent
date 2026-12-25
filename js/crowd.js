// Guest page: search, request, vote, see what's playing.
import {
  CONFIG, isConfigured, createSupabase, showSetupNotice, createLive, groupRequests,
  guestId, normalizeTitle, el, artwork, eq, toast, debounce, setLiveIndicator, publicUrl,
} from './common.js?v=13';
import { searchSongs } from './songsearch.js?v=13';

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
  const search = { term: '', catalog: [], loading: false, error: false, controller: null };
  const busy = new Set(); // request keys / ids with a call in flight
  let cooldownUntil = 0; // time (ms) when this phone may add another new song
  let cooldownTimer = null;
  let listFlags = '';

  renderFooter();
  $('venueName').textContent = CONFIG.CLIENT.name;

  const live = createLive(sb, {
    withSetlist: true,
    onChange: render,
    onStatus: (s) => setLiveIndicator($('live'), s),
  });

  // Which songs has this phone already voted for, and may it request now?
  loadMine();
  async function loadMine() {
    const [votes, status] = await Promise.all([
      sb.rpc('my_votes', { p_guest: me }),
      sb.rpc('guest_status', { p_guest: me }),
    ]);
    if (!votes.error) {
      myVotes.clear();
      for (const v of votes.data) myVotes.set(v.request_id, v.is_request);
    }
    if (!status.error && status.data) startCooldown(status.data.wait || 0);
    render(live.state);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadMine(); });

  // ------------------------------------------------------------------
  // One new request per guest every N seconds
  // ------------------------------------------------------------------
  const secondsLeft = () => Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
  const coolingDown = () => secondsLeft() > 0;

  function startCooldown(seconds) {
    cooldownUntil = seconds > 0 ? Date.now() + seconds * 1000 : 0;
    clearInterval(cooldownTimer);
    if (seconds > 0) {
      cooldownTimer = setInterval(() => {
        if (!coolingDown()) { clearInterval(cooldownTimer); cooldownTimer = null; }
        render(live.state);
      }, 1000);
    }
  }

  const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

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
        closeSongList();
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
      case 'added':
        myVotes.set(r.id, true);
        startCooldown(data.wait || 0);
        toast('Requested! Share the link so friends can vote for it.');
        break;
      case 'voted': myVotes.set(r.id, false); toast('Vote added. It’s moving up!'); break;
      case 'already_voted': if (!myVotes.has(r.id)) myVotes.set(r.id, false); toast('You already voted for this one.'); break;
      case 'playing': toast('That one is playing right now! 🎶'); break;
      case 'played': toast('Already played tonight. Pick another one?'); break;
      case 'skipped': toast('The singer can’t do this one tonight. Try another!'); break;
      case 'closed': toast('Requests are paused right now.'); live.refresh(); break;
      case 'cooldown':
        startCooldown(data.wait || 0);
        toast(`You can request a new song in ${fmt(data.wait || 0)}. Voting is always open!`);
        break;
      case 'not_on_list': toast('Tonight, please pick a song from the song list.'); live.refresh(); break;
      case 'limit': toast(`You’ve made ${data.limit} requests. Vote for other songs instead!`); break;
      default: toast('Something went wrong. Try again.', { error: true });
    }
  }

  function scrollToRequest(id) {
    if (!id) return;
    setTimeout(() => {
      const node = document.querySelector(`.content [data-id="${CSS.escape(id)}"]`);
      if (node) { node.scrollIntoView({ behavior: 'smooth', block: 'center' }); node.classList.add('flash'); }
    }, 350);
  }

  // ------------------------------------------------------------------
  // Search
  // ------------------------------------------------------------------
  const q = $('q');
  const setlistOnly = () => !!(live.state.settings && live.state.settings.setlist_only);

  const runSearch = debounce(async (term) => {
    if (search.controller) search.controller.abort();
    // Song list matches show from 2 letters; Apple is only asked from 3 letters, after typing pauses
    if (term.length < 3 || setlistOnly()) { search.catalog = []; search.loading = false; render(live.state); return; }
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
  }, 650);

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

  // Song list pop-up
  const dialog = $('songListDialog');
  $('browseBtn').addEventListener('click', () => {
    $('setlistFilter').value = '';
    dialog.showModal();
    render(live.state);
  });
  $('closeSongList').addEventListener('click', closeSongList);
  dialog.addEventListener('click', (e) => { if (e.target === dialog) closeSongList(); });
  function closeSongList() { if (dialog.open) dialog.close(); }
  $('setlistFilter').addEventListener('input', () => render(live.state));
  $('showAll').addEventListener('click', () => { showAll = !showAll; render(live.state); });

  // Share
  $('shareBtn').addEventListener('click', async () => {
    const url = publicUrl();
    const text = `${CONFIG.AGENCY.name} live music at ${CONFIG.CLIENT.name}: pick the next song! Request or vote here:`;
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
    const onlyList = !!s.setlist_only;
    const sl = state.setlist || [];

    // The manager changed who can see the song list: reload it
    const flags = `${s.show_setlist}|${s.setlist_only}`;
    if (state.loaded && listFlags && flags !== listFlags) live.refresh();
    if (state.loaded) listFlags = flags;

    // Header
    if (s.event_name) { $('eventName').textContent = s.event_name; document.title = `Request a song · ${s.event_name}`; }
    const artistLine = $('artistLine');
    artistLine.hidden = !s.artist_name;
    if (s.artist_name) artistLine.replaceChildren('Performing live: ', el('b', {}, s.artist_name));
    $('closedBanner').hidden = open;
    $('requestBox').style.opacity = open ? '' : '.55';
    q.disabled = !open;
    q.placeholder = onlyList ? 'Search the song list…' : 'Song or artist…';
    $('requestHelp').textContent = onlyList
      ? 'Pick a song from tonight’s song list. If someone already asked for it, your request counts as a vote.'
      : 'Search for a song. If someone already asked for it, your request counts as a vote. The most-voted songs go to the singer first.';

    // Cooldown note
    const left = secondsLeft();
    const cd = $('cooldown');
    cd.hidden = !(left > 0 && open);
    if (left > 0) cd.replaceChildren(el('span', {}, 'Next new request in ', el('b', {}, fmt(left)), '. Voting is always open.'));

    // Song list button + pop-up
    $('browseBtn').hidden = sl.length === 0;
    $('browseBtn').textContent = `Browse the song list (${sl.length})`;
    $('songListTitle').textContent = `Song list (${sl.length})`;
    $('songListSub').textContent = s.artist_name ? `Songs ${s.artist_name} can play` : 'Songs the singer can play';
    if (dialog.open) {
      const f = normalizeTitle($('setlistFilter').value);
      const filtered = f ? sl.filter((x) => normalizeTitle(`${x.title} ${x.artist || ''}`).includes(f)) : sl;
      $('setlist').replaceChildren(...(filtered.length
        ? filtered.slice(0, 500).map((x) => resultRow({ title: x.title, artist: x.artist, source: 'setlist', onSetlist: true }, byKey, open))
        : [el('li', { class: 'empty' }, 'No songs match.')]));
    }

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
    renderResults(state, byKey, open, onlyList);

    // Up next
    $('upNextSec').hidden = g.approved.length === 0;
    $('upNext').replaceChildren(...g.approved.map((r) => songRow(r, { open })));

    // Most requested
    const pending = showAll ? g.pending : g.pending.slice(0, QUEUE_PREVIEW);
    $('queue').replaceChildren(
      ...(pending.length
        ? pending.map((r, i) => songRow(r, { rank: i + 1, open }))
        : [el('li', { class: 'empty' }, !state.loaded ? 'Loading requests…' : state.requests.size ? 'Nothing waiting right now. Request a song!' : 'No requests yet. Be the first to request a song!')]),
    );
    $('showAll').hidden = g.pending.length <= QUEUE_PREVIEW;
    $('showAll').textContent = showAll ? 'Show fewer' : `Show all ${g.pending.length}`;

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
    return el('li', { class: 'song' + (rank ? '' : ' no-rank') + (changed ? ' flash' : ''), dataset: { id: r.id } },
      rank ? el('span', { class: 'rank' + (rank <= 3 ? ' top' : '') }, rank) : null,
      artwork(r.artwork_url),
      el('div', { class: 'song-text' },
        el('div', { class: 'song-title' }, r.title),
        r.artist ? el('div', { class: 'song-artist' }, r.artist) : null,
        mine || r.on_setlist ? el('div', { class: 'song-meta' },
          mine ? el('span', { class: 'badge badge-mine' }, 'Your pick') : null,
          r.on_setlist ? el('span', { class: 'badge badge-setlist' }, 'On song list') : null) : null),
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
  }

  function renderResults(state, byKey, open, onlyList) {
    const box = $('results');
    const term = search.term;
    if (!term) { box.replaceChildren(); return; }
    const t = normalizeTitle(term);
    const words = t.split(' ').filter(Boolean);
    const matches = (text) => { const n = normalizeTitle(text); return words.every((w) => n.includes(w)); };

    const shown = new Set();
    const groups = [];

    // 1. Songs on the song list
    const setMatches = (state.setlist || []).filter((x) => matches(`${x.title} ${x.artist || ''}`)).slice(0, onlyList ? 30 : 6);
    if (setMatches.length) {
      groups.push([onlyList ? 'From the song list' : 'On the song list', setMatches.map((x) => {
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

    // 3. Everything else from the catalogue (not when only the song list is allowed)
    if (!onlyList) {
      const cat = search.catalog.filter((x) => !shown.has(x.key));
      if (cat.length) {
        groups.push(['All songs', cat.map((x) => {
          shown.add(x.key);
          return resultRow({ title: x.title, artist: x.artist, artwork: x.artwork, source: 'catalog' }, byKey, open);
        })]);
      }
    }

    const nodes = groups.map(([label, rows]) => el('div', {}, el('p', { class: 'label group-label' }, label), el('ul', { class: 'list' }, rows)));
    const note = (text) => el('p', { class: 'muted small', style: 'margin:0 4px' }, text);

    if (onlyList) {
      if (!groups.length) nodes.push(note('That song isn’t on tonight’s song list. Tap “Browse the song list” to see everything the singer can play.'));
    } else if (search.loading) nodes.push(el('p', { class: 'muted small', style: 'margin:0 4px' }, el('span', { class: 'spinner' }), '  Searching…'));
    else if (search.error) nodes.push(note('Song search is not responding. You can still request it by name below.'));
    else if (term.length >= 2 && !groups.length) nodes.push(note('No matches found.'));

    // 4. Request exactly what was typed
    if (!onlyList && term.length >= 2 && !shown.has(t)) {
      const key = normalizeTitle(term);
      const wait = coolingDown();
      nodes.push(el('div', { class: 'custom' },
        el('p', { class: 'small muted' }, 'Can’t find it? Send it exactly as typed:'),
        el('button', {
          class: 'btn btn-primary btn-block', type: 'button', disabled: !open || busy.has(key) || wait,
          onclick: () => requestSong({ title: term, source: 'custom' }),
        }, busy.has(key) ? 'Sending…' : wait ? `Next request in ${fmt(secondsLeft())}` : `Request “${term}”`)));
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
      else if (voted) { label = myVotes.get(existing.id) ? 'Your pick' : 'Voted ✓'; disabled = true; cls += ' btn-paper'; }
      else { label = `+1 Vote (${existing.votes})`; action = () => toggleVote(existing); }
    } else if (coolingDown()) {
      label = `Wait ${fmt(secondsLeft())}`;
      disabled = true;
    }
    if (busy.has(key)) label = 'Sending…';

    return el('li', { class: 'song no-rank' },
      artwork(song.artwork || (existing && existing.artwork_url)),
      el('div', { class: 'song-text' },
        el('div', { class: 'song-title' }, song.title),
        song.artist ? el('div', { class: 'song-artist' }, song.artist) : null,
        song.onSetlist || (existing && existing.on_setlist) ? el('div', { class: 'song-meta' }, el('span', { class: 'badge badge-setlist' }, 'On song list')) : null),
      el('button', { class: cls, type: 'button', disabled, onclick: action }, label),
    );
  }

  function renderFooter() {
    const A = CONFIG.AGENCY;
    const C = CONFIG.CLIENT;
    $('footer').replaceChildren(
      el('section', { class: 'about card' },
        el('p', { class: 'label' }, 'A Perennial Media experience'),
        el('div', { class: 'credit', style: 'margin:12px 0 12px' },
          el('img', { src: 'assets/pm-logo.svg', alt: '', width: 57, height: 40 }),
          el('div', { class: 'who' }, A.name)),
        el('p', { style: 'margin:0 0 6px' }, 'This live song-request experience was designed, built and produced by Perennial Media.'),
        el('p', { class: 'muted small', style: 'margin:0 0 16px' }, A.services.join(' · ')),
        el('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center' },
          el('span', { class: 'small', style: 'flex:1 1 220px' }, A.contactText),
          A.website ? el('a', { class: 'btn btn-sm btn-primary', href: A.website, target: '_blank', rel: 'noopener' }, 'Work with us ↗') : null,
          A.instagram ? el('a', { class: 'btn btn-sm', href: A.instagram, target: '_blank', rel: 'noopener' }, 'Instagram ↗') : null),
      ),
      el('section', { class: 'host card' },
        el('img', { src: 'assets/ichi-mark.png', alt: '', width: 40, height: 47 }),
        el('div', {},
          el('p', { class: 'label' }, 'Tonight’s venue'),
          el('p', {}, el('b', {}, C.name),
            C.instagram ? [' · ', el('a', { href: C.instagram, target: '_blank', rel: 'noopener' }, 'Instagram ↗')] : null))),
      el('p', { class: 'fineprint' }, `© ${new Date().getFullYear()} ${A.name}`),
    );
  }
}
