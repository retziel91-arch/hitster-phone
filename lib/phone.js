// "Solo telefono" mode: no server. The phone opens the shared MEGA folder,
// reads tracks.json / tracks.csv, then downloads and decrypts each song in
// the browser. The folder link stays in this phone's localStorage only.
//
// Track metadata lives in this module's memory and reaches the page only
// through reveal(), called when "Rivela" is pressed.

import { AUDIO_TYPES, IMAGE_TYPES, extOf, findManifest, listFiles, matchEntries, metaOf, parseManifest } from './manifest.js';

const LS_LINK = 'hitster.megaLink.v1';
const KEEP_AUDIO = 3; // decrypted songs kept in memory (current, next, previous)

export const getLink = () => localStorage.getItem(LS_LINK) || '';
export function setLink(value) {
  const link = String(value || '').trim();
  if (link) localStorage.setItem(LS_LINK, link);
  else localStorage.removeItem(LS_LINK);
}

/** Rough check before contacting MEGA: folder link with its #key. */
export function checkLink(link) {
  if (!link) return 'Incolla il link della cartella MEGA';
  if (!/^https:\/\/mega\.(nz|co\.nz|io)\/(folder\/|#F!)/i.test(link)) {
    if (/^https:\/\/mega\.(nz|co\.nz|io)\/file\//i.test(link)) return 'Questo è il link di un singolo file: serve quello della cartella';
    return 'Deve essere il link di una cartella: https://mega.nz/folder/...#chiave';
  }
  if (!/\/folder\/[\w-]+#[\w-]{16,}/.test(link) && !/#F![\w-]+![\w-]{16,}/.test(link)) {
    return 'Manca la chiave: il link deve contenere # seguito dalla chiave';
  }
  return null;
}

let megaLib = null;
function loadMegaLib() {
  if (!megaLib) {
    megaLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/megajs.js';
      s.onload = () => (window.mega ? resolve(window.mega) : reject(new Error('libreria MEGA non valida')));
      s.onerror = () => {
        megaLib = null;
        reject(new Error('impossibile caricare la libreria MEGA (sei offline?)'));
      };
      document.head.append(s);
    });
  }
  return megaLib;
}

async function openMegaFolder(link) {
  const { File } = await loadMegaLib();
  let folder;
  try {
    folder = File.fromURL(link);
  } catch (err) {
    throw new Error(`link MEGA non valido (${err.message})`);
  }
  if (!folder.directory) throw new Error('il link MEGA deve essere quello di una cartella');
  try {
    await folder.loadAttributes();
  } catch (err) {
    throw new Error(`impossibile aprire la cartella MEGA (${friendly(err)})`);
  }
  return folder;
}

function friendly(err) {
  const msg = String(err?.message || err);
  if (/bandwidth limit|EOVERQUOTA|509/i.test(msg)) return 'quota di trasferimento MEGA esaurita, riprova più tardi';
  if (/ENOENT|-9\b/.test(msg)) return 'cartella non trovata: il link è giusto?';
  if (/EKEY|key/i.test(msg)) return 'chiave del link errata';
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'connessione assente o MEGA non raggiungibile';
  return msg;
}

/** Downloads and decrypts a whole MEGA file into a Blob, reporting progress 0..1. */
function downloadBlob(file, type, onProgress) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let stream;
    try {
      stream = file.download({});
    } catch (err) {
      reject(err);
      return;
    }
    stream.on('progress', (p) => {
      if (p?.bytesTotal) onProgress?.(p.bytesLoaded / p.bytesTotal);
    });
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(new Blob(chunks, { type })));
  });
}

export function createPhoneBackend({ openFolder = window.__HITSTER_MEGA_OPEN__ || openMegaFolder } = {}) {
  let tracks = new Map(); // id -> { entry, file, cover }
  let info = { ok: false, folder: null, manifest: null, missing: 0, unlisted: 0, error: null };
  const audio = new Map(); // id -> { promise, url, listeners:Set, progress }
  let order = []; // LRU of ids in `audio`
  const covers = new Map(); // id -> Promise<url|null>

  function forget(id) {
    const a = audio.get(id);
    if (a?.url) URL.revokeObjectURL(a.url);
    audio.delete(id);
    order = order.filter((x) => x !== id);
  }

  function touch(id) {
    order = order.filter((x) => x !== id).concat(id);
    while (order.length > KEEP_AUDIO) forget(order[0]);
  }

  function fetchAudio(id) {
    const t = tracks.get(id);
    if (!t) return Promise.reject(new Error('brano non trovato'));
    let a = audio.get(id);
    if (!a) {
      a = { url: null, progress: 0, listeners: new Set() };
      a.promise = downloadBlob(t.file, AUDIO_TYPES[extOf(t.file.name)] || 'audio/mpeg', (p) => {
        a.progress = p;
        for (const fn of a.listeners) fn(p);
      }).then(
        (blob) => {
          a.url = URL.createObjectURL(blob);
          return a.url;
        },
        (err) => {
          audio.delete(id); // allow a retry
          order = order.filter((x) => x !== id);
          throw new Error(friendly(err));
        },
      );
      audio.set(id, a);
    }
    touch(id);
    return a;
  }

  return {
    mode: 'phone',

    hasLink: () => Boolean(getLink()),

    /** Opens the folder and returns the ids (MEGA node handles, no metadata). */
    async load() {
      for (const id of [...audio.keys()]) forget(id);
      covers.clear();
      tracks = new Map();
      const link = getLink();
      const bad = checkLink(link);
      if (bad) {
        info = { ok: false, folder: null, manifest: null, missing: 0, unlisted: 0, error: bad };
        throw new Error(bad);
      }
      try {
        const folder = await openFolder(link);
        const files = listFiles(folder);
        const manifest = findManifest(files);
        if (!manifest.name) throw new Error('tracks.json non trovato nella cartella MEGA principale');
        let entries;
        try {
          const raw = await manifest.file.downloadBuffer();
          entries = parseManifest(raw instanceof Uint8Array ? raw : new Uint8Array(raw), manifest.name);
        } catch (err) {
          throw new Error(`${manifest.name} non è valido: ${friendly(err)}`);
        }
        const matched = matchEntries(files, entries);
        for (const m of matched.tracks) tracks.set(m.file.nodeId || m.file.downloadId || `t${tracks.size}`, m);
        info = {
          ok: true,
          folder: folder.name || null,
          manifest: manifest.name,
          missing: matched.skipped.length,
          unlisted: matched.unlisted,
          error: null,
        };
        return [...tracks.keys()];
      } catch (err) {
        info = { ok: false, folder: null, manifest: null, missing: 0, unlisted: 0, error: friendly(err) };
        throw new Error(info.error);
      }
    },

    /** Object URL of the decrypted song if already downloaded, otherwise null. */
    readyAudio(id) {
      const a = audio.get(id);
      if (a?.url) touch(id);
      return a?.url || null;
    },

    /** Starts (or joins) the download; onProgress gets 0..1. Resolves to an object URL. */
    loadAudio(id, onProgress) {
      const a = fetchAudio(id);
      if (onProgress) {
        a.listeners.add(onProgress);
        onProgress(a.progress);
        a.promise.finally(() => a.listeners.delete(onProgress)).catch(() => {});
      }
      return a.promise;
    },

    /** Downloads a song in the background, after the current one. */
    prefetch(id, after) {
      if (!id || !tracks.has(id) || audio.has(id)) return;
      Promise.resolve(after)
        .catch(() => {})
        .then(() => fetchAudio(id).promise)
        .catch(() => {});
    },

    async reveal(id, { withCover = true } = {}) {
      const t = tracks.get(id);
      if (!t) throw new Error('brano non trovato');
      let cover = null;
      if (withCover && t.cover) {
        if (!covers.has(id)) {
          const type = IMAGE_TYPES[extOf(t.cover.name)];
          covers.set(
            id,
            downloadBlob(t.cover, type).then(
              (b) => URL.createObjectURL(b),
              () => null,
            ),
          );
        }
        cover = await covers.get(id);
      }
      return { id, ...metaOf(t.entry), cover };
    },

    status: () => ({ ...info, trackCount: tracks.size }),
  };
}
