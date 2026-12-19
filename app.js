// Hitster Night: client. Track metadata is fetched only when "Rivela" is
// pressed and is written to the DOM only at that moment. Nothing is logged.
//
// Two backends: "server" (the Node server streams from Plex/MEGA/demo) and
// "phone" (static page, e.g. on GitHub Pages: the phone itself downloads and
// decrypts the songs from a MEGA folder). index.html picks one via
// <meta name="hitster-mode">.

import { createPhoneBackend, getLink, setLink, checkLink } from './lib/phone.js';

const SEGMENT = 30; // seconds of listening
const LS_GAME = 'hitster.game.v1';
const LS_SETTINGS = 'hitster.settings.v1';

const $ = (sel) => document.querySelector(sel);
const ui = {
  counter: $('#counter'),
  time: $('#time'),
  ring: $('#ring-fill'),
  hint: $('#hint'),
  listen: $('#listen'),
  reveal: $('#reveal'),
  deckEnd: $('#deck-end'),
  play: $('#btn-play'),
  replay: $('#btn-replay'),
  revealBtn: $('#btn-reveal'),
  next: $('#btn-next'),
  settingsBtn: $('#btn-settings'),
  settings: $('#settings'),
  form: $('#settings-form'),
  status: $('#status-box'),
  refresh: $('#btn-refresh'),
  reset: $('#btn-reset'),
  endReset: $('#btn-end-reset'),
  megaPanel: $('#mega-panel'),
  megaLink: $('#mega-link'),
  megaSave: $('#btn-mega-save'),
  megaMsg: $('#mega-msg'),
};

const PHONE = document.querySelector('meta[name="hitster-mode"]')?.content === 'phone';

const RING_LEN = 2 * Math.PI * 90;
ui.ring.style.strokeDasharray = `${RING_LEN}`;

// ---------- persistence ----------
function readJSON(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
let game = readJSON(LS_GAME, null); // { deck: [ids], pos, revealed, offset }
let settings = { startMode: 'intro', showCover: true, ...readJSON(LS_SETTINGS, {}) };
let libraryIds = null;

const saveGame = () => localStorage.setItem(LS_GAME, JSON.stringify(game));
const saveSettings = () => localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));

function shuffle(list) {
  const a = list.slice();
  const rnd = new Uint32Array(1);
  for (let i = a.length - 1; i > 0; i--) {
    crypto.getRandomValues(rnd);
    const j = rnd[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function newGame() {
  game = { deck: shuffle(libraryIds), pos: -1, revealed: false, offset: null };
  saveGame();
}

// Keeps the saved game in sync with the library: removed tracks disappear,
// new ones are shuffled into the part of the deck not yet played.
function reconcile() {
  if (!game || !Array.isArray(game.deck) || !game.deck.length) return newGame();
  const available = new Set(libraryIds);
  const known = new Set(game.deck);
  const current = game.deck[game.pos];
  const played = game.deck.slice(0, game.pos + 1).filter((id) => available.has(id));
  let rest = game.deck.slice(game.pos + 1).filter((id) => available.has(id));
  const added = libraryIds.filter((id) => !known.has(id));
  if (added.length) rest = shuffle(rest.concat(added));
  game.deck = played.concat(rest);
  game.pos = played.length - 1;
  if (game.pos >= 0 && game.deck[game.pos] !== current) {
    // the current track vanished: fall back to the previous one, already seen
    game.revealed = true;
    game.offset = null;
  }
  saveGame();
}

const currentId = () => (game && game.pos >= 0 ? game.deck[game.pos] : null);

// ---------- api ----------
async function api(url, options) {
  const res = await fetch(url, { cache: 'no-store', ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

const serverBackend = {
  mode: 'server',
  load: async () => (await api('/api/tracks')).ids,
  reveal: (id) => api(`/api/tracks/${encodeURIComponent(id)}/reveal`),
  readyAudio: (id) => `/api/stream/${encodeURIComponent(id)}`, // streamed, always "ready"
  loadAudio: null,
  prefetch() {},
  status: () => api('/api/status'),
  refresh: () => api('/api/refresh', { method: 'POST' }),
};
const backend = PHONE ? createPhoneBackend() : serverBackend;

// ---------- audio ----------
const audio = new Audio();
audio.preload = 'auto';
audio.setAttribute('playsinline', '');
audio.setAttribute('webkit-playsinline', '');

let loadedId = null; // track whose audio is in the element (null while unlocking/downloading)
let downloadToken = 0;
// wall: seconds actually heard (cross-check for the media clock, which iOS
// can report wrong right after a new source is loaded)
const seg = { start: 0, seeking: false, wall: 0, lastTs: 0 };
let phase = 'loading';
let rafId = 0;
let seekGuard = 0;

function computeOffset(duration) {
  if (!Number.isFinite(duration) || duration <= SEGMENT + 1) return 0;
  const maxStart = duration - SEGMENT;
  if (settings.startMode === 'start') return 0;
  const low = Math.min(20, maxStart);
  if (settings.startMode === 'intro') return low;
  const high = Math.max(low, Math.min(maxStart - 5, duration * 0.66));
  return Math.round(low + Math.random() * (high - low));
}

function setMediaSession() {
  if (!('mediaSession' in navigator)) return;
  // Generic labels so the lock screen / notification never shows the real track
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'Brano misterioso', artist: 'Hitster Night' });
}

// A short silent clip, played inside the tap while the song is still being
// downloaded: iOS then allows play() on this element once the song is ready.
let silentUrl = null;
function silentClip() {
  if (!silentUrl) {
    const n = 800; // 0.1 s at 8 kHz, 8-bit mono
    const v = new DataView(new ArrayBuffer(44 + n));
    const w = (o, str) => [...str].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF');
    v.setUint32(4, 36 + n, true);
    w(8, 'WAVEfmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true);
    v.setUint32(28, 8000, true);
    v.setUint16(32, 1, true);
    v.setUint16(34, 8, true);
    w(36, 'data');
    v.setUint32(40, n, true);
    new Uint8Array(v.buffer, 44).fill(128);
    silentUrl = URL.createObjectURL(new Blob([v.buffer], { type: 'audio/wav' }));
  }
  return silentUrl;
}

// Must run inside a tap handler (iOS/Safari autoplay rules).
function playSegment() {
  const id = currentId();
  if (!id) return;
  seg.seeking = true;
  setPhase('playing');
  setMediaSession();
  requestWakeLock();
  if (loadedId !== id) {
    const src = backend.readyAudio(id);
    if (!src) {
      downloadThenPlay(id);
      return;
    }
    audio.src = src;
    loadedId = id;
  }
  startPlayback();
  prefetchNext();
}

function startPlayback() {
  seg.seeking = true;
  seg.start = game.offset ?? 0;
  seg.wall = 0;
  seg.lastTs = 0;
  audio.muted = true; // silent until we are at the segment start
  if (audio.readyState >= 1) seekToSegment();
  clearTimeout(seekGuard);
  seekGuard = setTimeout(finishSeek, 5000); // never stay muted forever
  const p = audio.play();
  if (p) {
    p.catch((err) => {
      if (err.name === 'AbortError') return;
      setPhase('paused');
      ui.hint.textContent = 'Tocca Play per ascoltare';
    });
  }
}

// Phone mode: the song is not in memory yet. Unlock the element now (we are
// in the tap), download, then start the segment.
function downloadThenPlay(id) {
  loadedId = null;
  audio.muted = true;
  audio.src = silentClip();
  audio.play().catch(() => {});
  const token = ++downloadToken;
  ui.hint.textContent = 'Scarico il brano';
  backend
    .loadAudio(id, (p) => {
      if (token === downloadToken && phase === 'playing') ui.hint.textContent = `Scarico il brano ${Math.round(p * 100)}%`;
    })
    .then(
      (url) => {
        if (token !== downloadToken || currentId() !== id) return;
        audio.src = url;
        loadedId = id;
        seg.seeking = true;
        if (phase === 'playing') {
          ui.hint.textContent = HINTS.playing;
          startPlayback();
        }
        prefetchNext();
      },
      (err) => {
        if (token !== downloadToken || currentId() !== id) return;
        seg.seeking = false;
        audio.muted = false;
        setPhase('error');
        ui.hint.textContent = `Errore: ${err.message}`;
      },
    );
}

function prefetchNext() {
  if (game) backend.prefetch(game.deck[game.pos + 1]);
}

// A usable duration: Safari may report 0, NaN or Infinity before it knows it.
const knownDuration = () => (Number.isFinite(audio.duration) && audio.duration > 1 ? audio.duration : null);

function seekToSegment() {
  const d = knownDuration();
  if (game.offset == null) {
    if (!d && settings.startMode !== 'start') return; // wait for durationchange (or the 5 s guard)
    game.offset = computeOffset(d ?? 0);
    saveGame();
  }
  seg.start = d ? Math.min(game.offset, Math.max(0, d - 1)) : game.offset;
  if (Math.abs(audio.currentTime - seg.start) < 0.05) finishSeek();
  else audio.currentTime = seg.start;
}

function finishSeek() {
  clearTimeout(seekGuard);
  if (!seg.seeking) return;
  if (game.offset == null) {
    // duration never became known: play from where we are
    game.offset = 0;
    saveGame();
  }
  if (Math.abs(audio.currentTime - seg.start) > 0.5) seg.start = audio.currentTime;
  seg.seeking = false;
  seg.lastTs = 0;
  audio.muted = false;
}

// Events of the silent unlock clip (loadedId null) are ignored.
const live = () => loadedId !== null && loadedId === currentId();

audio.addEventListener('loadedmetadata', () => {
  if (seg.seeking && live()) seekToSegment();
});
audio.addEventListener('durationchange', () => {
  if (seg.seeking && live() && audio.readyState >= 1) seekToSegment();
});
audio.addEventListener('canplay', () => {
  // Safari sometimes drops a seek issued too early: retry once data is there
  if (seg.seeking && live() && Math.abs(audio.currentTime - seg.start) > 0.5) audio.currentTime = seg.start;
});
audio.addEventListener('seeked', () => {
  if (seg.seeking && live() && Math.abs(audio.currentTime - seg.start) < 0.5) finishSeek();
});
audio.addEventListener('ended', () => {
  if (phase === 'playing' && live()) endSegment();
});
audio.addEventListener('pause', () => {
  if (phase === 'playing' && live() && !audio.ended) setPhase('paused'); // e.g. paused from lock screen
});
audio.addEventListener('play', () => {
  if (phase === 'paused' && live()) setPhase('playing');
});
audio.addEventListener('waiting', () => {
  if (phase === 'playing' && live()) ui.hint.textContent = 'Caricamento';
});
audio.addEventListener('playing', () => {
  if (phase === 'playing' && live()) ui.hint.textContent = 'In ascolto';
});
// The element must be silent outside the "playing" phase. Safari can start a
// play() that was still pending when pause() was called: stop it again.
for (const type of ['playing', 'timeupdate']) {
  audio.addEventListener(type, () => {
    if (phase !== 'playing' && !audio.paused) audio.pause();
  });
}
audio.addEventListener('error', () => {
  if (!live()) return;
  finishSeek();
  setPhase('error');
});

function endSegment() {
  setPhase('done');
  audio.pause();
  renderTimer(SEGMENT);
}

function renderTimer(elapsed) {
  const remaining = Math.max(0, Math.ceil(SEGMENT - elapsed - 0.001));
  ui.time.textContent = `0:${String(remaining).padStart(2, '0')}`;
  ui.ring.style.strokeDashoffset = `${RING_LEN * Math.min(1, elapsed / SEGMENT)}`;
}

function tick(now) {
  if (phase !== 'playing') return;
  const running = !seg.seeking && live() && !audio.paused && audio.readyState >= 3;
  if (running && seg.lastTs) seg.wall += Math.min(now - seg.lastTs, 250) / 1000;
  seg.lastTs = running ? now : 0;
  // media clock, never ahead of the time really heard
  const media = audio.currentTime - seg.start;
  const elapsed = seg.seeking ? 0 : Math.min(Math.max(media, 0), seg.wall + 1, SEGMENT);
  renderTimer(elapsed);
  if (!seg.seeking && live() && elapsed >= SEGMENT - 0.05) {
    endSegment();
    return;
  }
  rafId = requestAnimationFrame(tick);
}

async function fadeOutAndPause() {
  if (audio.paused) return;
  const start = audio.volume;
  for (let i = 9; i >= 0; i--) {
    audio.volume = (start * i) / 10; // ignored on iOS, where volume is read-only
    await new Promise((r) => setTimeout(r, 45));
  }
  audio.pause();
  audio.volume = start;
}

// ---------- wake lock (keeps the screen on during the game) ----------
let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch {
    /* not supported or denied: no problem */
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && game?.pos >= 0) requestWakeLock();
});

// ---------- ui state ----------
const HINTS = {
  loading: 'Caricamento della libreria',
  idle: 'Premi "Inizia partita" per pescare il primo brano',
  ready: 'Premi Play per ascoltare il brano',
  playing: 'In ascolto',
  paused: 'In pausa',
  done: 'Tempo scaduto! Rivela o riascolta',
  error: 'Impossibile riprodurre questo brano. Passa al prossimo.',
  end: '',
};

function setPhase(next) {
  phase = next;
  document.body.dataset.phase = next;
  cancelAnimationFrame(rafId);
  if (next === 'playing') {
    seg.lastTs = 0;
    rafId = requestAnimationFrame(tick);
  }
  if (next in HINTS) ui.hint.textContent = HINTS[next];
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = next === 'playing' ? 'playing' : 'paused';
  }

  const hasTrack = Boolean(currentId());
  const inGame = hasTrack && !['loading', 'offline', 'end'].includes(next);
  ui.play.disabled = !inGame || next === 'error';
  ui.replay.disabled = !inGame || next === 'error';
  ui.revealBtn.disabled = !inGame || game.revealed;
  ui.play.setAttribute('aria-label', next === 'playing' ? 'Pausa' : 'Riproduci');

  ui.next.disabled = next === 'loading' || next === 'end';
  if (next === 'offline') ui.next.textContent = 'Riprova';
  else ui.next.textContent = game && game.pos >= 0 ? 'Prossimo brano' : 'Inizia partita';

  ui.deckEnd.hidden = next !== 'end';
  ui.listen.hidden = next === 'end' || (game?.revealed && hasTrack);
}

function updateCounter() {
  if (!game || !libraryIds) return;
  const total = game.deck.length;
  ui.counter.textContent = game.pos < 0 ? `${total} brani nel mazzo` : `Brano ${game.pos + 1} / ${total}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderReveal(info) {
  ui.reveal.replaceChildren();
  if (settings.showCover && info.cover) {
    const img = new Image();
    img.className = 'cover';
    img.alt = '';
    img.decoding = 'async';
    img.onerror = () => img.remove();
    img.src = info.cover;
    ui.reveal.append(img);
  }
  ui.reveal.append(
    el('div', 'artist', info.artist),
    el('div', 'year', info.year ?? 'n.d.'),
    el('div', 'title', info.title),
  );
  if (info.album) ui.reveal.append(el('div', 'album', info.album));
  ui.reveal.hidden = false;
  ui.listen.hidden = true;
}

function hideReveal() {
  ui.reveal.replaceChildren();
  ui.reveal.hidden = true;
  ui.listen.hidden = false;
}

function resetTimerUI() {
  renderTimer(0);
}

// ---------- actions ----------
async function onReveal() {
  const id = currentId();
  if (!id || game.revealed) return;
  ui.revealBtn.disabled = true;
  if (phase === 'playing') setPhase('done');
  try {
    const [info] = await Promise.all([backend.reveal(id, { withCover: settings.showCover }), fadeOutAndPause()]);
    if (currentId() !== id) return;
    game.revealed = true;
    saveGame();
    renderReveal(info);
    setPhase('done');
    ui.hint.textContent = '';
    prefetchNext();
  } catch (err) {
    ui.revealBtn.disabled = false;
    ui.hint.textContent = `Errore: ${err.message}`;
  }
}

function onNext() {
  if (phase === 'offline') {
    if (PHONE && !backend.hasLink()) openSettings();
    else init();
    return;
  }
  if (!game) return;
  if (game.pos + 1 >= game.deck.length) {
    downloadToken++;
    audio.pause();
    hideReveal();
    setPhase('end');
    return;
  }
  game.pos += 1;
  game.revealed = false;
  game.offset = null;
  saveGame();
  hideReveal();
  resetTimerUI();
  updateCounter();
  playSegment();
}

function onPlay() {
  if (phase === 'playing') {
    setPhase('paused');
    audio.pause();
    return;
  }
  if (phase === 'paused' && loadedId === currentId() && audio.src) {
    setPhase('playing');
    audio.play().catch(() => setPhase('paused'));
    return;
  }
  playSegment(); // ready, done, error: restart the 30 s segment
}

function onReplay() {
  if (!currentId()) return;
  resetTimerUI();
  playSegment();
}

function stopAudio() {
  downloadToken++;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  loadedId = null;
  seg.seeking = false;
}

function onReset() {
  if (!libraryIds) return;
  if (!confirm('Ricominciare la partita? Tutti i brani torneranno nel mazzo.')) return;
  stopAudio();
  newGame();
  prefetchNext();
  hideReveal();
  resetTimerUI();
  updateCounter();
  setPhase('idle');
  if (ui.settings.open) ui.settings.close();
}

ui.play.addEventListener('click', onPlay);
ui.replay.addEventListener('click', onReplay);
ui.revealBtn.addEventListener('click', onReveal);
ui.next.addEventListener('click', onNext);
ui.reset.addEventListener('click', onReset);
ui.endReset.addEventListener('click', onReset);

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', () => phase === 'paused' && onPlay());
    navigator.mediaSession.setActionHandler('pause', () => phase === 'playing' && onPlay());
  } catch {
    /* ignore */
  }
}

// ---------- settings ----------
function fillSettingsForm() {
  for (const radio of ui.form.elements.startMode) radio.checked = radio.value === settings.startMode;
  ui.form.elements.showCover.checked = settings.showCover;
}

ui.form.addEventListener('change', () => {
  settings.startMode = ui.form.elements.startMode.value || 'intro';
  settings.showCover = ui.form.elements.showCover.checked;
  saveSettings();
});

async function loadStatus() {
  ui.status.textContent = 'Verifica in corso';
  try {
    const s = await backend.status();
    ui.status.replaceChildren();
    const line = document.createElement('div');
    const dot = el('span', `dot ${s.ok ? 'ok' : 'ko'}`);
    const folder = s.folder || s.source?.folder;
    const labels = {
      mock: 'Modalità demo (brani di esempio)',
      plex: `Plex${s.source?.library ? `, libreria "${s.source.library}"` : ''}`,
      mega: `MEGA${folder ? `, cartella "${folder}"` : ''}`,
      phone: `MEGA dal telefono${folder ? `, cartella "${folder}"` : ''}`,
    };
    const label = labels[PHONE ? 'phone' : s.mode] || s.mode;
    line.append(dot, document.createTextNode(`${label}: ${s.ok ? 'connesso' : 'non collegato'}`));
    ui.status.append(line);
    if (s.ok || !PHONE) ui.status.append(el('div', 'muted', `${s.trackCount} brani disponibili`));
    const missing = PHONE ? s.missing : s.source?.missing;
    if (missing) {
      const where = PHONE ? 'file mancante o artista/titolo vuoti' : 'dettagli nel terminale del server';
      ui.status.append(el('div', 'err', `${missing} voci di ${(PHONE ? s.manifest : s.source?.manifest) || 'tracks.json'} ignorate (${where})`));
    }
    if (s.error) ui.status.append(el('div', 'err', s.error));
  } catch (err) {
    ui.status.replaceChildren(el('div', 'err', `Server non raggiungibile: ${err.message}`));
  }
}

function openSettings() {
  fillSettingsForm();
  if (PHONE) {
    ui.megaLink.value = getLink();
    ui.megaMsg.textContent = '';
  }
  if (!ui.settings.open) ui.settings.showModal();
  loadStatus();
}
ui.settingsBtn.addEventListener('click', openSettings);
ui.settings.addEventListener('click', (e) => {
  if (e.target === ui.settings) ui.settings.close(); // tap on the backdrop
});

async function reloadLibrary() {
  if (PHONE) {
    stopAudio();
    hideReveal();
  } else {
    await backend.refresh();
  }
  libraryIds = await backend.load();
  reconcile();
  updateCounter();
  resetTimerUI();
  if (['offline', 'loading', 'error', 'playing', 'paused'].includes(phase)) setPhase(game.pos < 0 ? 'idle' : 'ready');
  if (PHONE && game.revealed && currentId()) {
    renderReveal(await backend.reveal(currentId(), { withCover: settings.showCover }));
    setPhase('done');
  }
  prefetchNext();
}

ui.refresh.addEventListener('click', async () => {
  ui.refresh.disabled = true;
  try {
    await reloadLibrary();
  } catch {
    /* the status box shows the error */
  }
  await loadStatus();
  ui.refresh.disabled = false;
});

// ---------- phone mode: MEGA link ----------
async function saveMegaLink() {
  const link = ui.megaLink.value.trim();
  const bad = checkLink(link);
  if (bad) {
    ui.megaMsg.textContent = bad;
    return;
  }
  setLink(link);
  ui.megaSave.disabled = true;
  ui.megaMsg.textContent = 'Collegamento in corso';
  stopAudio();
  hideReveal();
  await init();
  ui.megaSave.disabled = false;
  ui.megaMsg.textContent = phase === 'offline' ? '' : 'Collegato';
  await loadStatus();
}

if (PHONE) {
  ui.megaPanel.hidden = false;
  ui.megaSave.addEventListener('click', saveMegaLink);
  ui.megaLink.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault(); // Enter would submit the dialog form and close it
      saveMegaLink();
    }
  });
}

// ---------- boot ----------
async function init() {
  setPhase('loading');
  if (PHONE && !backend.hasLink()) {
    ui.counter.textContent = 'Collega la cartella MEGA';
    setPhase('offline');
    ui.hint.textContent = 'Apri le impostazioni e incolla il link della cartella MEGA.';
    ui.next.textContent = 'Impostazioni';
    return;
  }
  try {
    libraryIds = await backend.load();
  } catch (err) {
    ui.counter.textContent = 'Libreria non disponibile';
    setPhase('offline');
    ui.hint.textContent = `Impossibile caricare i brani (${err.message}). Controlla le impostazioni.`;
    return;
  }
  if (!libraryIds.length) {
    ui.counter.textContent = 'Libreria vuota';
    setPhase('offline');
    ui.hint.textContent = 'Nessun brano trovato nella libreria.';
    return;
  }
  reconcile();
  updateCounter();
  resetTimerUI();

  if (game.pos < 0) {
    setPhase('idle');
    prefetchNext();
  } else if (game.revealed) {
    setPhase('done');
    try {
      renderReveal(await backend.reveal(currentId(), { withCover: settings.showCover }));
      ui.hint.textContent = '';
    } catch {
      hideReveal();
    }
    prefetchNext();
  } else {
    setPhase('ready');
    backend.prefetch(currentId());
  }
}

init();
