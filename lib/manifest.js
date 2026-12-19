// Shared by the server (Node) and the phone mode (browser): reading
// tracks.json / tracks.csv and pairing its entries with the files of a
// MEGA folder. No Node or DOM APIs here.

export const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm',
};
export const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
export const MANIFEST_NAMES = ['tracks.json', 'tracks.csv'];

export const extOf = (name) => (/\.[^./\\]+$/.exec(name || '')?.[0] || '').toLowerCase();
export const isAudioName = (name) => extOf(name) in AUDIO_TYPES;
const basename = (p) => String(p || '').split(/[\\/]/).pop();

// Case-insensitive, slash-normalised paths: "Anni 80\\Take On Me.MP3" == "anni 80/take on me.mp3"
export const normPath = (p) =>
  String(p).normalize('NFC').replace(/\\/g, '/').replace(/^\.?\/+/, '').trim().toLowerCase();

// "ID000123-qualsiasi cosa.mp3" -> "ID000123"
export const fileIdOf = (name) => /^(id\d+)(?![0-9])/i.exec(basename(name))?.[1].toUpperCase() ?? null;

export function decodeText(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder('windows-1252').decode(bytes); // CSV saved by Excel
  }
  return text.replace(/^\uFEFF/, '');
}

const CSV_COLUMNS = {
  id: 'id',
  titolo: 'title',
  title: 'title',
  artista: 'artist',
  artist: 'artist',
  anno: 'year',
  year: 'year',
  album: 'album',
  genere: 'genre',
  genre: 'genre',
  file: 'file',
  copertina: 'cover',
  cover: 'cover',
};

/** Minimal CSV parser: ; , or tab separated, quoted fields with "" escapes. */
export function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const sep = [';', '\t', ','].reduce((best, c) => (firstLine.split(c).length > firstLine.split(best).length ? c : best), ';');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field.trim() === '') {
      quoted = true;
      field = '';
    } else if (ch === sep) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field.trim());
  if (row.some((v) => v !== '')) rows.push(row);

  const header = (rows.shift() || []).map((h) => CSV_COLUMNS[h.toLowerCase().replace(/[\s_-]+/g, '')] || null);
  if (!header.includes('title') || !header.includes('artist')) {
    throw new Error('il CSV deve avere almeno le colonne titolo e artista');
  }
  return rows.map((cells) => {
    const entry = {};
    header.forEach((key, i) => {
      if (key && cells[i]) entry[key] = cells[i];
    });
    return entry;
  });
}

/** Reads tracks.json (array or { tracks: [] }) or tracks.csv from raw bytes. */
export function parseManifest(bytes, name = 'tracks.json') {
  const text = decodeText(bytes);
  if (extOf(name) === '.csv') return parseCsv(text);
  const data = JSON.parse(text);
  const list = Array.isArray(data) ? data : data?.tracks;
  if (!Array.isArray(list)) throw new Error('deve contenere un array di brani');
  return list;
}

/** Map "sub/folder/file.mp3" -> file object, for every file of a MEGA folder tree. */
export function listFiles(folder) {
  const files = new Map();
  const walk = (node, prefix) => {
    for (const child of node.children || []) {
      const p = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.directory) walk(child, p);
      else files.set(p, child);
    }
  };
  walk(folder, '');
  return files;
}

/** Explicit name, otherwise tracks.json and then tracks.csv in the folder root. */
export function findManifest(files, explicitName) {
  const byPath = new Map([...files].map(([p, f]) => [normPath(p), f]));
  const candidates = explicitName ? [explicitName] : MANIFEST_NAMES;
  const name = candidates.find((c) => byPath.has(normPath(c)));
  return name ? { name, file: byPath.get(normPath(name)) } : { name: null, candidates };
}

/**
 * Pairs manifest entries with files: by "id" (a file whose name starts with
 * that ID) or by "file" (path, or just the name when it is unique).
 * Returns { tracks: [{ entry, file, cover }], skipped: [labels], unlisted: n }.
 */
export function matchEntries(files, entries) {
  const byPath = new Map();
  const byName = new Map(); // basename -> file, or null when ambiguous
  const byId = new Map(); // "ID000123" -> file, or null when two files share it
  for (const [p, f] of files) {
    byPath.set(normPath(p), f);
    const base = normPath(basename(p));
    byName.set(base, byName.has(base) ? null : f);
    const id = isAudioName(f.name) ? fileIdOf(f.name) : null;
    if (id) byId.set(id, byId.has(id) ? null : f);
  }
  const find = (p) => (p ? byPath.get(normPath(p)) ?? byName.get(normPath(basename(p))) ?? null : null);
  const findTrack = (e) => (e?.id ? byId.get(String(e.id).trim().toUpperCase()) ?? null : find(e?.file));

  const tracks = [];
  const skipped = [];
  const used = new Set();
  entries.forEach((e, i) => {
    const file = findTrack(e);
    if (!file || !isAudioName(file.name) || !e.title || !e.artist) {
      skipped.push(e?.id || e?.file || `voce ${i + 1}`);
      return;
    }
    used.add(file);
    const cover = find(e.cover);
    tracks.push({ entry: e, file, cover: cover && extOf(cover.name) in IMAGE_TYPES ? cover : null });
  });
  const unlisted = [...files.values()].filter((f) => isAudioName(f.name) && !used.has(f)).length;
  return { tracks, skipped, unlisted };
}

/** The fields shown on the reveal card. */
export const metaOf = (entry) => ({
  title: String(entry.title),
  artist: String(entry.artist),
  album: entry.album ? String(entry.album) : null,
  year: Number(entry.year) || null,
});
