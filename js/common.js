// Shared helpers for every page: Supabase client, live data, small DOM utilities.
import { CONFIG } from './config.js?v=12';

export { CONFIG };

// ---------------------------------------------------------------------
// Supabase
// ---------------------------------------------------------------------
export function isConfigured() {
  return /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(CONFIG.SUPABASE_URL) &&
    !CONFIG.SUPABASE_URL.includes('YOUR-PROJECT') &&
    CONFIG.SUPABASE_ANON_KEY && !CONFIG.SUPABASE_ANON_KEY.startsWith('YOUR-');
}

export function createSupabase({ persistSession = false } = {}) {
  if (!window.supabase || !window.supabase.createClient) {
    throw new Error('Supabase library did not load');
  }
  return window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY, {
    auth: {
      persistSession,
      autoRefreshToken: persistSession,
      detectSessionInUrl: false,
      storageKey: 'ichi-live-manager',
    },
    realtime: { params: { eventsPerSecond: 20 } },
  });
}

export function showSetupNotice(container) {
  container.replaceChildren(
    el('div', { class: 'card setup-note' },
      el('p', { class: 'label' }, 'Setup needed'),
      el('h1', { class: 'display', style: 'font-size:34px;margin:8px 0 12px' }, 'Connect Supabase'),
      el('p', {}, 'Open ', el('code', {}, 'js/config.js'), ' and paste your Supabase project URL and anon key. The steps are in README.md.'),
    ),
  );
}

// ---------------------------------------------------------------------
// Public link (QR code / share)
// ---------------------------------------------------------------------
export function publicUrl() {
  if (CONFIG.PUBLIC_URL) return CONFIG.PUBLIC_URL;
  return new URL('./', location.href).href;
}

// ---------------------------------------------------------------------
// Song titles. normalizeTitle() must match normalize_song() in schema.sql
// ---------------------------------------------------------------------
export function normalizeTitle(title) {
  const lower = String(title || '').toLowerCase();
  const key = lower
    .replace(/\s*[([][^)\]]*[)\]]/g, '')
    .replace(/[^a-z0-9\u00c0-\u024f\u0900-\u097f]+/g, ' ')
    .trim();
  return key || lower.trim();
}

// Make catalog titles tidier: 'Kesariya (From "Brahmastra")' -> 'Kesariya'
export function cleanTitle(title) {
  return String(title || '')
    .replace(/\s*[([](from|feat\.?|ft\.?|featuring)\b[^)\]]*[)\]]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------
// Guest identity: a random ID stored on this phone
// ---------------------------------------------------------------------
let memoryGuestId = null;
export function guestId() {
  const KEY = 'ichi-live-guest';
  try {
    let id = localStorage.getItem(KEY);
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
      id = uuid();
      localStorage.setItem(KEY, id);
    }
    return id;
  } catch {
    memoryGuestId = memoryGuestId || uuid();
    return memoryGuestId;
  }
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------------------------------------------------------------------
// Live data: loads everything once, then applies real-time changes.
// Every few seconds it also asks the server "what changed since my last
// check?" (only changed songs come back, so it is tiny). That repairs any
// live message that was missed or dropped, and it keeps phones up to date
// when live updates are unavailable. Deleting songs (or a reset) bumps
// event_settings.reset_at, which makes every phone reload everything.
// ---------------------------------------------------------------------
const SYNC_LIVE_MS = 12000;     // check for missed changes while live
const SYNC_OFFLINE_MS = 4000;   // check often when live updates are down
const FULL_RELOAD_MS = 300000;  // full reload every 5 minutes as a last safety net
const OVERLAP_MS = 15000;       // re-ask a little further back than the last change seen

// Server timestamps have microseconds; trim to milliseconds so every browser parses them
const ts = (v) => (v ? Date.parse(String(v).replace(/(\.\d{3})\d+/, '$1')) || 0 : 0);

export function createLive(sb, { withSetlist = false, onChange, onStatus } = {}) {
  const state = { requests: new Map(), settings: null, setlist: [], live: false, loaded: false };
  let channel = null;
  let syncTimer = null;
  let renderQueued = false;
  let loading = null;
  let syncing = null;
  let stopped = false;
  let cursor = 0;        // newest updated_at seen (ms)
  let resetAt = null;    // event_settings.reset_at at the last full load
  let deltaSupported = true;

  const emit = () => {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; onChange && onChange(state); });
  };
  const setLive = (v) => {
    if (state.live === v) return;
    state.live = v;
    onStatus && onStatus(v ? 'live' : 'offline');
    scheduleSync();
  };

  // Keep the newer copy of a song (live messages and checks can arrive in any order)
  function mergeRow(row) {
    const old = state.requests.get(row.id);
    if (old && ts(old.updated_at) > ts(row.updated_at)) return false;
    state.requests.set(row.id, { ...(old || {}), ...row });
    cursor = Math.max(cursor, ts(row.updated_at));
    return true;
  }

  function applySettings(next) {
    if (!next) return;
    state.settings = { ...(state.settings || {}), ...next };
    // Songs were deleted somewhere (or the event was reset): reload everything
    if (resetAt !== null && next.reset_at && next.reset_at !== resetAt) refresh();
  }

  async function refresh() {
    if (loading) return loading;
    loading = (async () => {
      try {
        const queries = [
          sb.from('requests').select('*').order('votes', { ascending: false }).order('created_at').limit(2000),
          sb.from('event_settings').select('*').eq('id', 1).maybeSingle(),
        ];
        if (withSetlist) queries.push(sb.from('setlist').select('*').order('title').limit(5000));
        const [r, s, l] = await Promise.all(queries);
        if (r.error) throw r.error;
        if (s.error) throw s.error;
        state.requests = new Map(r.data.map((x) => [x.id, x]));
        cursor = r.data.reduce((m, x) => Math.max(m, ts(x.updated_at)), 0);
        state.settings = s.data;
        resetAt = (s.data && s.data.reset_at) || '';
        if (l) { if (l.error) throw l.error; state.setlist = l.data; }
        state.loaded = true;
        emit();
        return true;
      } catch (err) {
        console.warn('Refresh failed', err);
        if (!state.loaded) onStatus && onStatus('offline');
        return false;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  // Fetch only what changed since the last check
  async function sync() {
    if (!state.loaded || !deltaSupported || !cursor) return refresh();
    if (syncing || loading) return syncing || loading;
    syncing = (async () => {
      try {
        const since = new Date(cursor - OVERLAP_MS).toISOString();
        const [r, s] = await Promise.all([
          sb.from('requests').select('*').gte('updated_at', since).limit(2000),
          sb.from('event_settings').select('*').eq('id', 1).maybeSingle(),
        ]);
        if (r.error) {
          if (r.error.code === '42703') { deltaSupported = false; return refresh(); } // database not upgraded yet
          throw r.error;
        }
        if (s.error) throw s.error;
        let changed = false;
        for (const row of r.data) changed = mergeRow(row) || changed;
        const before = JSON.stringify(state.settings);
        applySettings(s.data);
        if (changed || before !== JSON.stringify(state.settings)) emit();
        return true;
      } catch (err) {
        console.warn('Sync failed', err);
        return false;
      } finally {
        syncing = null;
      }
    })();
    return syncing;
  }

  function subscribe() {
    const old = channel;
    channel = null;
    if (old) sb.removeChannel(old);
    const ch = sb.channel('pm-live-' + Math.random().toString(36).slice(2, 8));
    channel = ch;
    ch
      .on('postgres_changes', { event: '*', schema: 'public', table: 'requests' }, (p) => {
        if (p.eventType === 'DELETE') { state.requests.delete(p.old.id); emit(); return; }
        if (mergeRow(p.new)) emit();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'event_settings' }, (p) => {
        if (p.new && p.new.id === 1) { applySettings(p.new); emit(); }
      });
    if (withSetlist) {
      ch.on('postgres_changes', { event: '*', schema: 'public', table: 'setlist' }, () => {
        // Song list changes are rare; reload it in full
        sb.from('setlist').select('*').order('title').limit(5000).then(({ data }) => {
          if (data) { state.setlist = data; emit(); }
        });
      });
    }
    ch.subscribe((status) => {
      if (stopped || ch !== channel) return; // ignore events from replaced channels
      if (status === 'SUBSCRIBED') {
        setLive(true);
        sync(); // catch up on anything missed while disconnected
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        setLive(false); // the library retries on its own
      } else if (status === 'CLOSED') {
        setLive(false);
        setTimeout(() => { if (!stopped) subscribe(); }, 3000);
      }
    });
  }

  function scheduleSync() {
    clearInterval(syncTimer);
    syncTimer = setInterval(() => { if (!document.hidden) sync(); }, state.live ? SYNC_LIVE_MS : SYNC_OFFLINE_MS);
  }
  const fullTimer = setInterval(() => { if (!document.hidden) refresh(); }, FULL_RELOAD_MS);

  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
  window.addEventListener('online', () => sync());

  refresh();
  subscribe();
  scheduleSync();

  return {
    state,
    refresh,
    sync,
    // Merge a row returned by an RPC so the screen updates before the live event arrives
    upsertLocal(row) {
      if (!row || !row.id) return;
      if (row.updated_at) { if (mergeRow(row)) emit(); return; }
      state.requests.set(row.id, { ...(state.requests.get(row.id) || {}), ...row });
      emit();
    },
    removeLocal(id) { state.requests.delete(id); emit(); },
    stop() { stopped = true; clearInterval(syncTimer); clearInterval(fullTimer); if (channel) sb.removeChannel(channel); },
  };
}

// ---------------------------------------------------------------------
// Sorting
// ---------------------------------------------------------------------
export const byVotes = (a, b) => (b.votes - a.votes) || (new Date(a.created_at) - new Date(b.created_at));
export const byRecent = (a, b) => new Date(b.status_changed_at) - new Date(a.status_changed_at);

export function groupRequests(requests) {
  const g = { playing: [], approved: [], pending: [], played: [], skipped: [] };
  for (const r of requests.values()) (g[r.status] || g.pending).push(r);
  g.playing.sort(byRecent);
  g.approved.sort(byVotes);
  g.pending.sort(byVotes);
  g.played.sort(byRecent);
  g.skipped.sort(byRecent);
  return g;
}

// ---------------------------------------------------------------------
// DOM helpers (all text goes through textContent, never innerHTML)
// ---------------------------------------------------------------------
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function noteIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('fill', 'currentColor');
  p.setAttribute('d', 'M9 18.5a3.5 3.5 0 1 1-2-3.16V5.5l12-2.5v12.5a3.5 3.5 0 1 1-2-3.16V6.46l-8 1.67v10.37Z');
  svg.append(p);
  return svg;
}

export function artwork(url, alt = '') {
  if (url) {
    const img = el('img', { class: 'art', src: url, alt, loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(el('div', { class: 'art' }, noteIcon())), { once: true });
    return img;
  }
  return el('div', { class: 'art' }, noteIcon());
}

export function eq() {
  return el('span', { class: 'eq', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'), el('i'));
}

export function setLiveIndicator(node, state) {
  node.dataset.state = state;
  node.querySelector('.txt').textContent = state === 'live' ? 'Live' : state === 'offline' ? 'Reconnecting…' : 'Connecting…';
}

export function toast(message, { error = false, ms = 3200 } = {}) {
  // Show above an open pop-up (dialogs sit on top of everything else)
  const host = document.querySelector('dialog[open]') || document.body;
  let box = [...host.children].find((c) => c.classList && c.classList.contains('toasts'));
  if (!box) {
    box = el('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    host.append(box);
  }
  const t = el('div', { class: 'toast' + (error ? ' error' : '') }, message);
  box.append(t);
  setTimeout(() => t.remove(), ms);
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function timeAgo(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  return Math.floor(s / 3600) + ' h ago';
}

// Keep the screen awake (stage screen / dashboard)
export async function keepAwake() {
  let lock = null;
  const request = async () => {
    try { if ('wakeLock' in navigator && !document.hidden) lock = await navigator.wakeLock.request('screen'); } catch { /* not supported */ }
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) request(); });
  await request();
  return () => lock && lock.release();
}

// ---------------------------------------------------------------------
// QR code (vendor/qrcode.js) → SVG element, dark modules on a light card
// ---------------------------------------------------------------------
export function qrSvg(text, { dark = '#14171B', light = '#ECE7E0', margin = 2 } = {}) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const size = n + margin * 2;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) d += `M${c + margin} ${r + margin}h1v1h-1z`;
    }
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code: ' + text);
  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', size); bg.setAttribute('height', size); bg.setAttribute('fill', light);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d); path.setAttribute('fill', dark);
  svg.append(bg, path);
  return svg;
}

// Agency credit block, reused on several pages
export function agencyCredit({ compact = false } = {}) {
  const A = CONFIG.AGENCY;
  const logo = el('img', { src: 'assets/pm-logo.svg', alt: '', width: 48, height: 34 });
  if (compact) {
    return el('div', { class: 'credit' }, logo,
      el('div', {}, el('p', { class: 'label' }, 'Presented by'), el('div', { class: 'who' }, A.name)));
  }
  return el('div', { class: 'agency card' },
    el('p', { class: 'label' }, 'Tonight\u2019s experience is crafted by'),
    el('div', { class: 'credit', style: 'margin:10px 0 12px' }, logo, el('div', { class: 'who' }, A.name)),
    el('p', { class: 'muted small', style: A.website || A.instagram ? 'margin:0 0 14px' : 'margin:0' }, A.services.join(' · ')),
    A.website || A.instagram
      ? el('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center' },
          el('span', { class: 'small', style: 'flex:1 1 220px' }, A.contactText),
          A.website ? el('a', { class: 'btn btn-sm', href: A.website, target: '_blank', rel: 'noopener' }, 'Work with us \u2197') : null,
          A.instagram ? el('a', { class: 'btn btn-sm btn-ghost', href: A.instagram, target: '_blank', rel: 'noopener' }, 'Instagram \u2197') : null)
      : null,
  );
}
