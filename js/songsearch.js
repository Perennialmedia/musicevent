// Song search using Apple's iTunes Search API.
// Free, no account or API key, works straight from the browser,
// and has strong Bollywood / Indian catalogue coverage with country=IN.
// Docs: https://performance-partners.apple.com/search-api
import { CONFIG, cleanTitle, normalizeTitle } from './common.js?v=11';

const ENDPOINT = 'https://itunes.apple.com/search';
const cache = new Map();

export async function searchSongs(term, { limit = 15, signal } = {}) {
  term = term.trim();
  if (term.length < 2) return [];
  const cacheKey = term.toLowerCase();
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const params = new URLSearchParams({
    term,
    media: 'music',
    entity: 'song',
    limit: String(limit),
    country: CONFIG.SEARCH_COUNTRY || 'IN',
  });
  const url = `${ENDPOINT}?${params}`;

  let data;
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    data = await res.json();
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    data = await jsonp(url, signal); // fallback for browsers that block the request
  }

  const seen = new Set();
  const results = [];
  for (const t of data.results || []) {
    if (!t.trackName) continue;
    const title = cleanTitle(t.trackName) || t.trackName;
    const key = normalizeTitle(title);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      title,
      artist: t.artistName || '',
      album: t.collectionName || '',
      artwork: t.artworkUrl100 ? t.artworkUrl100.replace('100x100bb', '200x200bb') : null,
      key,
    });
  }
  cache.set(cacheKey, results);
  return results;
}

function jsonp(url, signal) {
  return new Promise((resolve, reject) => {
    const cb = '__itunes_cb_' + Math.random().toString(36).slice(2);
    const script = document.createElement('script');
    const cleanup = () => { delete window[cb]; script.remove(); clearTimeout(timer); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Search timed out')); }, 8000);
    window[cb] = (data) => { cleanup(); resolve(data); };
    script.onerror = () => { cleanup(); reject(new Error('Search failed')); };
    if (signal) signal.addEventListener('abort', () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    script.src = url + '&callback=' + cb;
    document.head.append(script);
  });
}
