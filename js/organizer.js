// Organizer console: send instructions that pop up on the manager dashboard.
import {
  CONFIG, isConfigured, createSupabase, showSetupNotice, createLive, groupRequests,
  el, toast, setLiveIndicator,
} from './common.js?v=12';
import { startOutbox } from './messages.js?v=12';

const $ = (id) => document.getElementById(id);

const QUICK = [
  'Play the top request next',
  'Take a 10-minute break',
  'Last song in 5 minutes',
  'Volume down a little, please',
  'Volume up a little, please',
  'Announce the café’s offer',
  'Thank the crowd and mention Perennial Media',
  'Ask the crowd to scan the QR code',
  'Pause requests for now',
];

if (!isConfigured()) showSetupNotice($('app'));
else start();

function start() {
  const sb = createSupabase({ persistSession: true });
  let live = null;
  let outbox = null;

  async function boot() {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) return showLogin();
    let { data: ok, error } = await sb.rpc('am_i_staff');
    if (error && error.code === 'PGRST202') ({ data: ok, error } = await sb.rpc('am_i_manager')); // database not upgraded yet
    if (error || !ok) {
      if (!error) await sb.auth.signOut();
      return showLogin(error ? 'Could not check your access. Check your internet and try again.' : 'This login is not set up as staff yet (see README).');
    }
    showMain();
  }

  function showLogin(message = '') {
    if (live) { live.stop(); live = null; }
    if (outbox) { outbox.stop(); outbox = null; }
    $('mainView').hidden = true;
    $('loginView').hidden = false;
    $('loginMsg').textContent = message;
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginBtn').disabled = true;
    const password = $('password').value;
    // The organizer's own password, or the manager's as a backup
    let { error } = await sb.auth.signInWithPassword({ email: CONFIG.ORGANIZER_EMAIL || CONFIG.MANAGER_EMAIL, password });
    if (error && CONFIG.ORGANIZER_EMAIL && /invalid/i.test(error.message || '')) {
      ({ error } = await sb.auth.signInWithPassword({ email: CONFIG.MANAGER_EMAIL, password }));
    }
    $('loginBtn').disabled = false;
    if (error) {
      $('loginMsg').textContent = /invalid/i.test(error.message || '') ? 'Wrong password. Try again.' : (error.message || 'Could not sign in.');
      $('password').select();
      return;
    }
    boot();
  });
  $('showPw').addEventListener('click', () => {
    const pw = $('password');
    pw.type = pw.type === 'password' ? 'text' : 'password';
    $('showPw').textContent = pw.type === 'password' ? 'Show' : 'Hide';
  });
  $('signOut').addEventListener('click', async () => { await sb.auth.signOut(); showLogin(); });

  function showMain() {
    $('loginView').hidden = true;
    $('mainView').hidden = false;
    $('venueName').textContent = CONFIG.CLIENT.name;

    outbox = startOutbox(sb, { list: $('sentList'), onMissing: () => { $('missingNote').hidden = false; $('sendBtn').disabled = true; } });
    live = createLive(sb, { onChange: renderSnapshot, onStatus: (s) => setLiveIndicator($('live'), s) });
  }

  // Compose
  const sender = $('sender');
  try { sender.value = localStorage.getItem('pm-organizer-name') || ''; } catch {}
  sender.addEventListener('change', () => { try { localStorage.setItem('pm-organizer-name', sender.value.trim()); } catch {} });

  $('chips').replaceChildren(...QUICK.map((text) => el('button', {
    class: 'chip', type: 'button',
    onclick: () => { $('body').value = text; updateCounter(); $('body').focus(); },
  }, text)));

  const updateCounter = () => { $('counter').textContent = `${$('body').value.length} / 500`; };
  $('body').addEventListener('input', updateCounter);

  $('sendForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = $('body').value.trim();
    if (!body || !outbox) return;
    $('sendBtn').disabled = true;
    try {
      await outbox.send({ body, sender: sender.value.trim(), urgent: $('urgent').checked });
      $('body').value = ''; $('urgent').checked = false; updateCounter();
      toast('Sent. It’s popping up on the manager’s screen now.');
    } catch (err) {
      console.error(err);
      toast('Could not send. Check your internet and try again.', { error: true });
    } finally {
      $('sendBtn').disabled = false;
    }
  });

  $('clearBtn').addEventListener('click', async () => {
    if (!outbox || !confirm('Delete all sent messages for everyone?')) return;
    try { await outbox.clear(); toast('Message history cleared'); } catch { toast('Could not clear. Try again.', { error: true }); }
  });

  // Live snapshot of the event
  function renderSnapshot(state) {
    const s = state.settings || {};
    const g = groupRequests(state.requests);
    $('eventName').textContent = s.event_name || 'Perennial Live Sessions';
    const pill = $('openPill');
    pill.textContent = s.requests_open ? '● Requests open' : '● Requests paused';
    pill.className = 'pill ' + (s.requests_open ? 'open' : 'closed');
    const now = g.playing[0];
    $('nowTitle').textContent = now ? now.title : 'Nothing yet';
    $('nowArtist').textContent = now && now.artist ? now.artist : '';
    const item = (r) => el('li', {}, r.title, el('span', {}, ` · ${r.votes} ${r.votes === 1 ? 'vote' : 'votes'}`));
    $('upNext').replaceChildren(...(g.approved.length ? g.approved.slice(0, 3).map(item) : [el('li', { class: 'muted', style: 'list-style:none;margin-left:-22px' }, 'Nothing confirmed yet')]));
    $('topList').replaceChildren(...(g.pending.length ? g.pending.slice(0, 5).map(item) : [el('li', { class: 'muted', style: 'list-style:none;margin-left:-22px' }, 'No requests yet')]));
  }

  boot();
}
