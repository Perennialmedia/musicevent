// Stage / TV screen: now playing, up next, top requests and a big QR code.
import {
  CONFIG, isConfigured, createSupabase, showSetupNotice, createLive, groupRequests,
  el, eq, setLiveIndicator, keepAwake, qrSvg, publicUrl, agencyCredit,
} from './common.js?v=11';

const $ = (id) => document.getElementById(id);

if (!isConfigured()) {
  showSetupNotice($('app'));
} else {
  const url = publicUrl();
  $('qr').replaceChildren(qrSvg(url));
  $('url').textContent = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
  $('venueName').textContent = CONFIG.CLIENT.name;
  const site = (CONFIG.AGENCY.website || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  $('foot').replaceChildren(
    agencyCredit({ compact: true }),
    el('span', {}, `A ${CONFIG.AGENCY.name} experience${site ? ` · ${site}` : ''}`),
  );
  $('fsBtn').addEventListener('click', () => document.documentElement.requestFullscreen && document.documentElement.requestFullscreen());
  keepAwake();

  createLive(createSupabase(), {
    onChange: render,
    onStatus: (s) => setLiveIndicator($('live'), s),
  });
}

function render(state) {
  const s = state.settings || {};
  const g = groupRequests(state.requests);
  $('eventName').textContent = s.event_name || 'Perennial Live Sessions';
  $('artist').textContent = s.artist_name ? `Live tonight: ${s.artist_name}` : '';

  const now = g.playing[0];
  const box = $('now');
  box.classList.toggle('idle', !now);
  box.replaceChildren(...[
    el('p', { class: 'label' }, now ? eq() : null, 'Now playing'),
    el('div', { class: 't' }, now ? now.title : 'Starting soon'),
    now && now.artist ? el('div', { class: 'a' }, now.artist) : null,
  ].filter(Boolean));

  $('upNext').replaceChildren(...rows(g.approved.slice(0, 3), 'Vote for your favourite and it could be next'));
  $('top').replaceChildren(...rows(g.pending.slice(0, 5), state.requests.size ? 'Scan the code to request the next one!' : 'No requests yet. Scan the code!'));
}

function rows(list, emptyText) {
  if (!list.length) return [el('li', { class: 'empty' }, emptyText)];
  return list.map((r, i) => el('li', {},
    el('span', { class: 'n' }, i + 1),
    el('div', { style: 'min-width:0' }, el('div', { class: 't' }, r.title), r.artist ? el('div', { class: 'a' }, r.artist) : null),
    el('div', { class: 'v' }, r.votes, el('small', {}, r.votes === 1 ? 'vote' : 'votes')),
  ));
}
