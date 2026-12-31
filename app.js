'use strict';
const $ = id => document.getElementById(id);
const make = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/* ---------- storage: "books" = details and reading position, "files" = the epubs ---------- */

const dbReady = new Promise((resolve, reject) => {
  const r = indexedDB.open('epub-reader', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('books', { keyPath: 'id' });
    r.result.createObjectStore('files');
  };
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

async function db(mode, work) {
  const tx = (await dbReady).transaction(['books', 'files'], mode);
  return new Promise((resolve, reject) => {
    const req = work(tx.objectStore('books'), tx.objectStore('files'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

// Books are stored in small pieces under the keys [id, 0], [id, 1]…, because phones can fail to read back one huge block.
const PIECE = 1024 * 1024;
const pieces = id => IDBKeyRange.bound([id, 0], [id, Infinity]);

async function storePieces(id, blob, onProgress = () => {}) {
  try {
    for (let n = 0; n * PIECE < blob.size; n++) {
      const part = await blob.slice(n * PIECE, (n + 1) * PIECE).arrayBuffer();
      await db('readwrite', (b, f) => { f.put(part, [id, n]); });
      onProgress(Math.min(1, (n + 1) * PIECE / blob.size));
    }
  } catch (err) {
    await db('readwrite', (b, f) => { f.delete(pieces(id)); }).catch(() => {});
    throw err;
  }
}

// Something a zip can be read from, a range at a time: a stored book, or a file or blob.
const storedSource = (id, size) => ({
  size,
  async read(from, to) {
    const first = Math.floor(from / PIECE);
    const out = new Uint8Array(to - from);
    if (to <= from) return out;
    const parts = await db('readonly', (b, f) => f.getAll(IDBKeyRange.bound([id, first], [id, Math.floor((to - 1) / PIECE)])));
    parts.forEach((p, i) => {
      const at = (first + i) * PIECE;
      const a = Math.max(from, at), z = Math.min(to, at + p.byteLength);
      out.set(new Uint8Array(p, a - at, z - a), a - from);
    });
    return out;
  },
});
const blobSource = blob => ({ size: blob.size, read: async (from, to) => new Uint8Array(await blob.slice(from, to).arrayBuffer()) });

// Books saved by earlier versions are one block; split them up. Returns the updated record.
async function inPieces(meta) {
  if (meta.bytes) return meta;
  let old;
  try { old = await db('readonly', (b, f) => f.get(meta.id)); } catch { /* handled below */ }
  if (!old) throw new Error('its saved file can’t be read on this device. Add or import the file again to repair it; your place is kept.');
  await storePieces(meta.id, new Blob([old]));
  return markStored(meta, old.byteLength);
}
async function markStored(meta, bytes) {
  meta.bytes = bytes;
  await db('readwrite', (b, f) => { b.put(meta); f.delete(meta.id); });
  return meta;
}

/* ---------- zip files, read piece by piece ---------- */

async function openZip(source) {
  const bad = () => new Error('not a readable zip file');
  const tail = await source.read(Math.max(0, source.size - 65557), source.size);
  const tv = new DataView(tail.buffer);
  let e = tail.length - 22;
  while (e >= 0 && tv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw bad();
  const dirSize = tv.getUint32(e + 12, true), dirStart = tv.getUint32(e + 16, true);
  if (dirStart + dirSize > source.size) throw bad();
  const dir = await source.read(dirStart, dirStart + dirSize);
  const v = new DataView(dir.buffer);
  const files = new Map();
  for (let p = 0; p + 46 <= dir.length && v.getUint32(p, true) === 0x02014b50;) {
    const nameLen = v.getUint16(p + 28, true);
    const name = new TextDecoder().decode(dir.subarray(p + 46, p + 46 + nameLen));
    const f = { name, method: v.getUint16(p + 10, true), crc: v.getUint32(p + 16, true), packed: v.getUint32(p + 20, true), size: v.getUint32(p + 24, true) };
    const header = v.getUint32(p + 42, true);
    f.start = async () => {
      const h = new DataView((await source.read(header, header + 30)).buffer);
      if (h.getUint32(0, true) !== 0x04034b50) throw bad();
      return header + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    };
    f.bytes = async () => {
      const start = await f.start();
      const raw = await source.read(start, start + f.packed);
      return f.method === 0 ? raw : inflate(f, raw);
    };
    f.text = async () => new TextDecoder().decode(await f.bytes());
    if (!name.endsWith('/')) files.set(name, f);
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  const lower = new Map([...files.keys()].map(k => [k.toLowerCase(), k]));
  return { files, file: path => files.get(path) || files.get(lower.get(path.toLowerCase())) };
}

async function inflate(f, raw) {
  let stream;
  try { stream = new DecompressionStream('deflate-raw'); } catch { /* older phones */ }
  if (stream) return new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(stream)).arrayBuffer());
  const one = await JSZip.loadAsync(makeZip([{ ...f, name: 'x', parts: [raw] }]));
  return one.file('x').async('uint8array');
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
function crc32(bytes, crc = 0) {
  crc = ~crc;
  for (let i = 0; i < bytes.length; i++) crc = CRC[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// Each file: { name, parts, crc, size, packed, method }.
function makeZip(files) {
  const body = [], dir = [];
  let at = 0, dirSize = 0;
  const record = (sig, size, fields) => {
    const v = new DataView(new ArrayBuffer(size));
    v.setUint32(0, sig, true);
    for (const [pos, bytes, val] of fields) bytes === 2 ? v.setUint16(pos, val, true) : v.setUint32(pos, val, true);
    return v.buffer;
  };
  for (const f of files) {
    const name = new TextEncoder().encode(f.name);
    // version, flags (utf-8 names), method, time, date, checksum, sizes, name length
    const common = o => [[o, 2, 20], [o + 2, 2, 0x800], [o + 4, 2, f.method], [o + 6, 2, 0], [o + 8, 2, 0x21], [o + 10, 4, f.crc], [o + 14, 4, f.packed], [o + 18, 4, f.size], [o + 22, 2, name.length]];
    body.push(record(0x04034b50, 30, common(4)), name, ...f.parts);
    dir.push(record(0x02014b50, 46, [[4, 2, 20], ...common(6), [42, 4, at]]), name);
    at += 30 + name.length + f.packed;
    dirSize += 46 + name.length;
  }
  if (at + dirSize > 0xffffffff) throw new Error('the library is over 4 GB, which is too big for one file');
  return new Blob([...body, ...dir, record(0x06054b50, 22, [[8, 2, files.length], [10, 2, files.length], [12, 4, dirSize], [16, 4, at]])], { type: 'application/zip' });
}

/* ---------- epub parsing ---------- */

const tags = (node, name) => [...node.getElementsByTagNameNS('*', name)];
const text = node => (node ? node.textContent.replace(/\s+/g, ' ').trim() : '');
const parseXml = s => new DOMParser().parseFromString(s.replace(/^\uFEFF/, '').trimStart(), 'application/xml');

// Resolve a link found inside the file `base` to a path in the zip.
function resolve(base, href) {
  try {
    const u = new URL(href, 'http://epub/' + base.split('/').map(encodeURIComponent).join('/'));
    if (u.host !== 'epub') return null;
    return { path: decodeURIComponent(u.pathname.slice(1)), frag: decodeURIComponent(u.hash.slice(1)) };
  } catch { return null; }
}

async function parseEpub(source) {
  let zip;
  try { zip = await openZip(source); } catch { throw new Error('this is not an EPUB file'); }
  const entry = zip.file;
  const read = async path => { const f = entry(path); return f ? f.text() : null; };

  const container = await read('META-INF/container.xml');
  if (!container) throw new Error('this is not an EPUB file');
  const enc = await read('META-INF/encryption.xml');
  if (enc) {
    // Obfuscated fonts are harmless; anything else encrypted means copy protection.
    const locked = tags(parseXml(enc), 'EncryptedData').some(d => {
      const m = tags(d, 'EncryptionMethod')[0];
      return !/idpf\.org\/2008\/embedding|enc#RC$/i.test((m && m.getAttribute('Algorithm')) || '');
    });
    if (locked) throw new Error('this book is copy-protected (DRM) and can’t be opened here');
  }

  const root = tags(parseXml(container), 'rootfile')[0];
  const opfPath = root && root.getAttribute('full-path');
  const opfText = opfPath && await read(opfPath);
  if (!opfText) throw new Error('the EPUB is damaged');
  const opf = parseXml(opfText);

  const items = new Map();
  for (const i of tags(opf, 'item')) {
    const r = resolve(opfPath, i.getAttribute('href') || '');
    if (r) items.set(i.getAttribute('id'), { path: r.path, type: i.getAttribute('media-type') || '', props: (i.getAttribute('properties') || '').split(/\s+/) });
  }
  const spine = tags(opf, 'itemref').map(r => items.get(r.getAttribute('idref'))).filter(i => i && entry(i.path)).map(i => i.path);
  if (!spine.length) throw new Error('the EPUB has no readable text');

  const all = [...items.values()];
  const coverMeta = tags(opf, 'meta').find(m => m.getAttribute('name') === 'cover');
  const cover = all.find(i => i.props.includes('cover-image')) || (coverMeta && items.get(coverMeta.getAttribute('content')));

  // Section sizes, so overall progress reflects the amount of text rather than the number of files.
  const sizes = spine.map(p => { return entry(p).size || 1; });

  const spineIndex = new Map(spine.map((p, i) => [p.toLowerCase(), i]));
  const find = path => spineIndex.get(path.toLowerCase());
  const toc = [];
  const addToc = (label, base, href, depth) => {
    const r = href && resolve(base, href);
    const s = r ? find(r.path) : undefined;
    if (label && s !== undefined) toc.push({ label, s, frag: r.frag, depth });
  };
  const nav = all.find(i => i.props.includes('nav'));
  if (nav) {
    const doc = parseChapter(await read(nav.path) || '');
    const el = tags(doc, 'nav').find(n => /\btoc\b/.test(n.getAttribute('epub:type') || n.getAttribute('role') || '')) || tags(doc, 'nav')[0];
    if (el) for (const a of tags(el, 'a')) {
      let depth = -1;
      for (let p = a.parentElement; p && p !== el; p = p.parentElement) if (p.localName === 'ol') depth++;
      addToc(text(a), nav.path, a.getAttribute('href'), Math.max(depth, 0));
    }
  }
  const ncx = all.find(i => i.type === 'application/x-dtbncx+xml');
  if (!toc.length && ncx) {
    const walk = (node, depth) => {
      for (const p of node.children) if (p.localName === 'navPoint') {
        const kid = n => [...p.children].find(c => c.localName === n);
        addToc(text(kid('navLabel')), ncx.path, kid('content') && kid('content').getAttribute('src'), depth);
        walk(p, depth + 1);
      }
    };
    const map = tags(parseXml(await read(ncx.path) || '<x/>'), 'navMap')[0];
    if (map) walk(map, 0);
  }

  return {
    title: text(tags(opf, 'title')[0]) || 'Untitled',
    author: tags(opf, 'creator').map(text).filter(Boolean).join(', '),
    lang: text(tags(opf, 'language')[0]), coverPath: cover && cover.path, spine, sizes, toc, find, entry, read,
  };
}

function parseChapter(source) {
  // XML knows only five named entities, so turn the rest (&nbsp; etc.) into plain characters.
  const box = document.createElement('textarea');
  const s = source.replace(/^\uFEFF/, '').trimStart().replace(/&(?!(?:amp|lt|gt|quot|apos);)[a-z]\w*;/gi, m => { box.innerHTML = m; return box.value; });
  const doc = new DOMParser().parseFromString(s, 'application/xhtml+xml');
  return tags(doc, 'parsererror').length || !tags(doc, 'body').length ? new DOMParser().parseFromString(source, 'text/html') : doc;
}

async function makeCover(epub) {
  try {
    const type = /\.svg$/i.test(epub.coverPath) ? 'image/svg+xml' : '';
    const url = URL.createObjectURL(new Blob([await epub.entry(epub.coverPath).bytes()], { type }));
    const img = make('img', { src: url });
    await img.decode();
    const c = make('canvas', { width: 160, height: Math.round(160 * img.naturalHeight / img.naturalWidth) });
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    return c.toDataURL('image/jpeg', 0.8);
  } catch { return ''; }
}

/* ---------- library ---------- */

async function showLibrary() {
  const books = await db('readonly', b => b.getAll());
  books.sort((a, b) => (b.lastRead || b.added) - (a.lastRead || a.added));
  $('empty').hidden = books.length > 0;
  $('export').hidden = !books.length;
  $('books').replaceChildren(...books.map(b => {
    const status = !b.lastRead ? 'Not started' : b.progress >= 0.995 ? 'Finished' : `${Math.floor(b.progress * 100)}%${b.chapter ? ' · ' + b.chapter : ''}`;
    const info = make('span', { className: 'info' }, make('b', { textContent: b.title }));
    if (b.author) info.append(make('small', { textContent: b.author }));
    info.append(make('small', { className: 'status', textContent: status }), make('progress', { max: 1, value: b.progress }));
    const open = make('button', { className: 'open', onclick: () => openBook(b.id) },
      b.cover ? make('img', { className: 'cover', src: b.cover, alt: '' }) : make('span', { className: 'cover' }), info);
    const remove = make('button', { className: 'remove', textContent: '×', onclick: async () => {
      if (!confirm(`Remove “${b.title}” and your place in it?`)) return;
      await db('readwrite', (bs, fs) => { bs.delete(b.id); fs.delete(b.id); fs.delete(pieces(b.id)); });
      showLibrary();
    } });
    remove.setAttribute('aria-label', 'Remove ' + b.title);
    return make('li', {}, open, remove);
  }));
}

// Returns the library record, and whether the book was new or its unreadable copy was replaced.
async function addBook(blob, id) {
  if (!id) {
    const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    id = [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, '0')).join('');
  }
  const mine = await db('readonly', b => b.get(id));
  if (mine && mine.bytes) return { meta: mine };
  const epub = await parseEpub(blobSource(blob));
  const label = $('msg').textContent;
  const save = () => storePieces(id, blob, done => { if (blob.size > 5e6) $('msg').textContent = `${label} ${Math.round(done * 100)}%`; });
  if (mine) {
    await save();
    return { meta: await markStored(mine, blob.size), repaired: true };
  }
  const cover = epub.coverPath ? await makeCover(epub) : '';
  await save();
  const meta = { id, title: epub.title, author: epub.author, cover, added: Date.now(), lastRead: 0, progress: 0, chapter: '', pos: null, bytes: blob.size };
  await db('readwrite', b => b.put(meta));
  return { meta, added: true };
}

async function pickFiles(e) {
  const files = [...e.target.files];
  const notes = [];
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  for (const f of files) {
    $('msg').textContent = `Adding ${f.name}…`;
    try {
      const zip = await openZip(blobSource(f)).catch(() => null);
      if (zip && zip.files.has('library.json')) notes.push(await importLibrary(zip, f));
      else {
        const r = await addBook(f);
        if (!r.added) notes.push(`${f.name}: ${r.repaired ? 'repaired' : 'already in your library'}`);
      }
    } catch (err) {
      notes.push(`${f.name}: ${err.name === 'QuotaExceededError' ? 'not enough storage space' : err.message}`);
    }
  }
  e.target.value = '';
  $('msg').textContent = notes.join('\n');
  showLibrary();
}
$('file').onchange = $('import').onchange = pickFiles;

/* ---------- moving the library between devices: a zip of the epubs plus library.json ---------- */

function toggleMenu(open) {
  $('menu').hidden = !open;
  $('more').setAttribute('aria-expanded', open);
}
$('more').onclick = () => toggleMenu($('menu').hidden);
// A tap anywhere else, or on a menu item, closes the menu.
document.addEventListener('click', e => { if (!e.target.closest('#more')) toggleMenu(false); });

$('export').onclick = async () => {
  $('export').disabled = true;
  $('msg').textContent = 'Preparing the export…';
  try {
    const books = await db('readonly', b => b.getAll());
    const files = [];
    for (let b of books) {
      b = await inPieces(b);
      const source = storedSource(b.id, b.bytes);
      const parts = [];
      let crc = 0;
      for (let at = 0; at < b.bytes; at += PIECE) {
        const part = await source.read(at, Math.min(at + PIECE, b.bytes));
        crc = crc32(part, crc);
        parts.push(new Blob([part]));
      }
      files.push({ name: `books/${b.id}.epub`, parts, crc, size: b.bytes, packed: b.bytes, method: 0 });
    }
    const list = new TextEncoder().encode(JSON.stringify({
      version: 1, settings: { size: settings.size },
      books: books.map(({ id, title, added, lastRead, progress, chapter, pos }) => ({ id, title, added, lastRead, progress, chapter, pos })),
    }));
    files.push({ name: 'library.json', parts: [list], crc: crc32(list), size: list.length, packed: list.length, method: 0 });
    const blob = makeZip(files);
    const d = new Date();
    const day = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
    const file = new File([blob], `books-${day}.zip`, { type: 'application/zip' });
    if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
      // The share sheet only opens straight from a tap, so it needs a second one once the file is ready.
      const send = make('button', { className: 'link', textContent: 'Save or send the file', onclick: async () => {
        try { await navigator.share({ files: [file] }); $('msg').textContent = ''; }
        catch (err) { if (err.name !== 'AbortError') { download(file); $('msg').textContent = `Saved ${file.name} to your downloads.`; } }
      } });
      $('msg').replaceChildren('Export ready. ', send);
    } else {
      download(file);
      $('msg').textContent = `Saved ${file.name} to your downloads. On the other device, tap ⋯, then “Import library”, and pick it.`;
    }
  } catch (err) { $('msg').textContent = 'Could not export: ' + err.message; }
  $('export').disabled = false;
};
function download(file) {
  const url = URL.createObjectURL(file);
  const a = make('a', { href: url, download: file.name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// Adds missing books. For a book that is on both devices, the most recently read place wins.
async function importLibrary(zip, file) {
  let lib;
  try { lib = JSON.parse(await zip.file('library.json').text()); } catch { /* handled below */ }
  if (!lib || !Array.isArray(lib.books)) throw new Error('this export file is damaged');
  const wasEmpty = !(await db('readonly', b => b.count()));
  let added = 0, moved = 0, repaired = 0;
  const failed = [];
  for (const b of lib.books) {
    $('msg').textContent = `Importing ${b.title}…`;
    try {
      const f = zip.file(`books/${b.id}.epub`);
      if (!f || !/^[0-9a-f]{64}$/.test(b.id)) throw new Error('missing from the file');
      const start = await f.start();
      const r = await addBook(f.method === 0 ? file.slice(start, start + f.size) : new Blob([await f.bytes()]), b.id);
      const mine = r.meta;
      if (r.repaired) repaired++;
      if (r.added) { added++; if (b.added > 0) mine.added = b.added; }
      if (b.lastRead > mine.lastRead && b.pos) {
        Object.assign(mine, { lastRead: +b.lastRead, progress: clamp(+b.progress || 0, 0, 1), chapter: String(b.chapter || ''), pos: { s: +b.pos.s || 0, c: +b.pos.c || 0 } });
        if (!r.added) moved++;
      }
      await db('readwrite', bs => bs.put(mine));
    } catch (err) { failed.push(`${b.title}: ${err.name === 'QuotaExceededError' ? 'not enough storage space' : err.message}`); }
  }
  // Take over the text size only on a fresh device. The theme always stays as it is on this device.
  if (wasEmpty && lib.settings) {
    if (lib.settings.size >= 13 && lib.settings.size <= 34) settings.size = +lib.settings.size;
    saveSettings();
    applySettings();
  }
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  return [`Imported: ${count(added, 'book', 'books')} added, ${count(moved, 'place', 'places')} updated${repaired ? `, ${count(repaired, 'book', 'books')} repaired` : ''}.`, ...failed].join('\n');
}

/* ---------- reader ---------- */

const scroller = $('scroller');
const shadow = $('page').attachShadow({ mode: 'open' });
const MARGIN = 16;    // blank space at the left and right edge of a page
// The section is laid out in columns, each exactly one screen wide; turning a page slides to the next column.
const READER_CSS = `
  body { display:block !important; position:static !important; width:auto !important; min-width:0 !important; max-width:none !important; height:var(--h) !important; min-height:0 !important; max-height:none !important;
    margin:0 ${MARGIN}px !important; padding:0 !important; border:0 !important; overflow:visible !important;
    columns:auto !important; column-width:calc(var(--w) - ${2 * MARGIN}px) !important; column-gap:${2 * MARGIN}px !important; column-fill:auto !important;
    font-family:Georgia,"Iowan Old Style","Noto Serif",serif; font-size:var(--fs) !important; line-height:1.42 !important;
    overflow-wrap:break-word; -webkit-hyphens:auto; hyphens:auto; orphans:1; widows:1; }
  body, body * { color:inherit !important; background:none !important; box-sizing:border-box; }
  body * { max-width:100% !important; line-height:inherit !important; orphans:1 !important; widows:1 !important; }
  body *:not(img, svg, svg *) { height:auto !important; min-height:0 !important; max-height:none !important; overflow:visible !important; }
  body sup, body sub { line-height:0 !important; }
  body a[href] { color:var(--accent) !important; }
  h1, h2, h3, h4, h5, h6 { break-after:avoid; hyphens:none; -webkit-hyphens:none; }
  img, svg { height:auto !important; max-height:var(--h) !important; object-fit:contain; break-inside:avoid; }
  pre { white-space:pre-wrap !important; }
  td, th { overflow-wrap:anywhere; }`;

let book = null;      // library record of the open book
let epub = null;      // its parsed contents
let section = 0;      // index in the spine
let content = null;   // rendered <body>
let ready = false;    // false while a section is loading, so a half-built page never overwrites the saved place
let loadId = 0;
let urls = [];
let jumps = [];       // places to return to after following a link or the contents list
let units = [];       // the section's pieces of text and pictures, with the pages they fall on
let pages = 1;
let page = 0;
let width = 1;        // width of one page
let anchor = 0;       // the reader's place: characters from the start of the section

// Make absolute text sizes follow the reader's size setting, and drop fonts and external files.
const NAMED = { 'xx-small': .6, 'x-small': .75, small: .89, medium: 1, large: 1.2, 'x-large': 1.5, 'xx-large': 2 };
const PER_EM = { px: 16, pt: 12, rem: 1 };
const fixCss = css => css
  .replace(/@font-face\s*{[^}]*}/gi, '')
  .replace(/url\([^)]*\)/gi, 'none')
  .replace(/position\s*:\s*(absolute|fixed|sticky)/gi, 'position:static')
  .replace(/font-family\s*:\s*([^;}]*)/gi, (m, v) => (/mono|courier/i.test(v) ? 'font-family:monospace' : ''))
  .replace(/(font-size|line-height)\s*:\s*([\d.]+)(px|pt|rem)/gi, (m, p, n, u) => `${p}:calc(${n / PER_EM[u.toLowerCase()]} * var(--fs))`)
  .replace(/font-size\s*:\s*((?:xx?-)?(?:small|large)|medium)\b/gi, (m, k) => `font-size:calc(${NAMED[k.toLowerCase()]} * var(--fs))`);

async function loadCss(path, depth = 0) {
  const css = await epub.read(path);
  return css ? inlineImports(css, path, depth) : '';
}
async function inlineImports(css, path, depth = 0) {
  let out = '';
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  if (depth < 4) for (const m of css.matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)/gi)) {
    const r = resolve(path, m[1]);
    if (r) out += await loadCss(r.path, depth + 1);
  }
  return out + fixCss(css.replace(/@import[^;]*;/gi, ''));
}

async function openBook(id) {
  try {
    const meta = await inPieces(await db('readonly', b => b.get(id)));
    epub = await parseEpub(storedSource(id, meta.bytes));
    book = meta;
  } catch (err) { $('msg').textContent = 'Could not open the book: ' + err.message; return; }
  jumps = [];
  $('title').textContent = book.title;
  $('library').hidden = true;
  $('reader').hidden = false;
  $('reader').classList.add('immersed');
  $('reader').classList.remove('jumped');
  history.pushState({ reader: true }, '');
  const p = book.pos;
  await go(p ? clamp(p.s, 0, epub.spine.length - 1) : 0, p || {});
}

async function closeReader() {
  await save();
  loadId++;
  ready = false;
  book = epub = content = null;
  jumps = [];
  shadow.replaceChildren();
  urls.forEach(URL.revokeObjectURL);
  urls = [];
  closePanels();
  $('reader').hidden = true;
  $('library').hidden = false;
  showLibrary();
}

// Show a spine section, at a saved place ({c}), a link target ({frag}), its last page ({end}), or its start.
async function go(s, target = {}) {
  const mine = ++loadId;
  const path = epub.spine[s];
  ready = false;

  const doc = parseChapter(await epub.read(path));
  if (mine !== loadId) return;
  const src = tags(doc, 'body')[0];
  let css = '';
  for (const n of doc.querySelectorAll('link, style')) {
    if (n.localName === 'style') css += await inlineImports(n.textContent, path);
    else if (/\bstylesheet\b/i.test(n.getAttribute('rel') || '') && !/alternate/i.test(n.getAttribute('rel'))) {
      const r = resolve(path, n.getAttribute('href') || '');
      if (r) css += await loadCss(r.path);
    }
  }

  src.querySelectorAll('script, style, link, iframe, object, embed, form, audio, video, base, meta').forEach(n => n.remove());
  src.querySelectorAll('[style]').forEach(n => n.setAttribute('style', fixCss(n.getAttribute('style'))));
  const made = [];
  const images = [];
  for (const n of [...tags(src, 'img'), ...tags(src, 'image')]) {
    const attr = ['src', 'href', 'xlink:href'].find(a => n.hasAttribute(a));
    n.removeAttribute('srcset');
    if (!attr || /^data:/i.test(n.getAttribute(attr))) continue;
    const r = resolve(path, n.getAttribute(attr));
    const file = r && epub.entry(r.path);
    if (!file) { n.removeAttribute(attr); continue; }
    const url = URL.createObjectURL(new Blob([await file.bytes()], { type: /\.svg$/i.test(r.path) ? 'image/svg+xml' : '' }));
    made.push(url);
    n.setAttribute(attr, url);
  }
  if (mine !== loadId) { made.forEach(URL.revokeObjectURL); return; }

  const body = make('body', { className: src.className, id: src.id, lang: doc.documentElement.getAttribute('lang') || doc.documentElement.getAttribute('xml:lang') || epub.lang });
  body.style.visibility = 'hidden';
  body.append(...[...src.childNodes].map(n => document.importNode(n, true)));
  images.push(...body.querySelectorAll('img'));
  urls.forEach(URL.revokeObjectURL);
  urls = made;
  content = body;
  section = s;
  shadow.replaceChildren(make('style', { textContent: css }), make('style', { textContent: READER_CSS }), body);

  const last = s === epub.spine.length - 1;
  $('prev').disabled = s === 0;
  $('next').disabled = last;

  // Pictures change the layout, so let them load before splitting into pages.
  await Promise.race([
    Promise.all(images.map(i => i.complete || new Promise(r => { i.onload = i.onerror = r; }))),
    new Promise(r => setTimeout(r, 4000)),
  ]);
  if (mine !== loadId) return;
  layout();
  let p = 0;
  if (target.end) p = pages - 1;
  else if (target.frag) {
    p = pageOfId(target.frag);
  } else if (target.c) p = pageOf(target.c);
  showPage(p);
  anchor = target.c || firstOn(page);
  body.style.visibility = '';
  ready = true;
  scroller.focus({ preventScroll: true });
  await save();
}

/* Pages. A place is a character count from the start of the section (a picture counts as one),
   so it stays the same when the text size or the screen shape changes. */

const visible = rects => [...rects].filter(r => r.width > 0 && r.height > 0);
const pageAt = rect => Math.max(0, Math.floor((rect.left - content.getBoundingClientRect().left + MARGIN) / width));
function charRects(node, from, to) {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, to);
  return visible(range.getClientRects());
}

function layout() {
  width = scroller.clientWidth;
  scroller.style.setProperty('--w', width + 'px');
  scroller.style.setProperty('--h', scroller.clientHeight + 'px');
  units = [];
  let start = 0;
  const add = (node, length, rects) => {
    if (rects.length) units.push({ node, start, length, first: pageAt(rects[0]), last: pageAt(rects[rects.length - 1]) });
    start += length;
  };
  (function walk(parent) {
    for (const n of parent.childNodes) {
      if (n.nodeType === 3) add(n, n.length, n.data.trim() ? charRects(n, 0, n.length) : []);
      else if (n.localName === 'img' || n.localName === 'svg') add(n, 1, visible(n.getClientRects()));
      else if (n.nodeType === 1) walk(n);
    }
  })(content);
  pages = units.reduce((m, u) => Math.max(m, u.last + 1), 1);
}

function showPage(p) {
  page = clamp(p, 0, pages - 1);
  content.style.transform = `translateX(${-page * width}px)`;
}

// Page of the character at offset i of a piece of text (or of the next visible one).
function pageInUnit(u, i) {
  if (u.first === u.last) return u.first;
  for (; i < u.length; i++) {
    const r = charRects(u.node, i, i + 1);
    if (r.length) return pageAt(r[0]);
  }
  return u.last;
}
function pageOf(c) {
  const u = units.find(x => x.start + x.length > c);
  return u ? pageInUnit(u, Math.max(0, c - u.start)) : pages - 1;
}
// The first character on page p.
function firstOn(p) {
  const u = units.find(x => x.last >= p);
  if (!u) return 0;
  if (u.first >= p) return u.start;
  let lo = 0, hi = u.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pageInUnit(u, mid) >= p) hi = mid; else lo = mid + 1;
  }
  return u.start + lo;
}
function relayout() {
  if (!ready) return;
  layout();
  showPage(pageOf(anchor));
  save();
}

// How far into the whole book page p of the open section is, measured in the sizes of the sections.
const sizeBefore = s => epub.sizes.slice(0, s).reduce((a, b) => a + b, 0);
const position = p => sizeBefore(section) + p / pages * epub.sizes[section];

function pageOfId(id) {
  const q = CSS.escape(id);
  const el = id && shadow.querySelector(`[id="${q}"], a[name="${q}"]`);
  return el ? clamp(pageAt(el.getClientRects()[0] || el.getBoundingClientRect()), 0, pages - 1) : 0;
}

// The chapter being read (from the contents list) and how much of it is read, counting the page on screen.
// A chapter can be part of a section or span several.
function chapterNow() {
  const at = position(page);
  let here = null, start = sizeBefore(section), end = start + epub.sizes[section];
  const starts = epub.toc.map(t => (t.s === section ? position(pageOfId(t.frag)) : sizeBefore(t.s)));
  epub.toc.forEach((t, i) => {
    if (t.s <= section && starts[i] <= at && (!here || starts[i] >= start)) { here = t; start = starts[i]; }
  });
  if (here) end = Math.min(sizeBefore(epub.spine.length), ...starts.filter(x => x > at));
  return { here, read: clamp((at - start + epub.sizes[section] / pages) / (end - start), 0, 1) };
}

async function save() {
  if (!ready || !book) return;
  const last = section === epub.spine.length - 1;
  const { here, read } = chapterNow();
  Object.assign(book, {
    pos: { s: section, c: anchor },
    progress: last && page === pages - 1 ? 1 : position(page) / sizeBefore(epub.spine.length),
    chapter: here ? here.label : '',
    lastRead: Date.now(),
  });
  $('where').textContent = `${Math.floor(book.progress * 100)}%${book.chapter ? ' · ' + book.chapter : ''}`;
  $('chapter-fill').style.width = read * 100 + '%';
  $('chapter-bar').setAttribute('aria-valuenow', Math.round(read * 100));
  $('jump-back').hidden = !jumps.length;
  const record = book;
  await db('readwrite', b => b.put(record));
}

function jumpTo(s, frag) {
  if (ready) jumps.push({ s: section, c: anchor });
  $('reader').classList.add('jumped', 'immersed');
  go(s, { frag });
}
function jumpBack() {
  const p = jumps.pop();
  $('reader').classList.remove('jumped');
  if (p) go(p.s, p);
}

function turnSection(by, target) {
  const s = section + by;
  if (s < 0 || s >= epub.spine.length) return;
  jumps = [];
  go(s, target);
}
function turnPage(by) {
  if (!ready) return;
  const p = page + by;
  $('reader').classList.remove('jumped');
  if (p >= 0 && p < pages) {
    showPage(p);
    anchor = firstOn(page);
    save();
  } else if (by > 0 && section === epub.spine.length - 1) $('reader').classList.remove('immersed'); // the end: show the toolbar
  else turnSection(by, { end: by < 0 });
}

shadow.addEventListener('click', e => {
  const a = e.target.closest('a');
  const href = a && (a.getAttribute('href') || a.getAttribute('xlink:href'));
  if (!href) return;
  e.preventDefault();
  e.stopPropagation();
  if (/^(https?|mailto):/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
  const r = resolve(epub.spine[section], href);
  const s = r ? epub.find(r.path) : undefined;
  if (s !== undefined) jumpTo(s, r.frag);
});

// Tap right = next page, left = previous page, middle = toolbar. Swiping also turns pages.
let touch = null;
let swiped = false;
scroller.addEventListener('touchstart', e => {
  swiped = false;
  touch = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
}, { passive: true });
scroller.addEventListener('touchend', e => {
  if (!touch || e.touches.length) return;
  const dx = e.changedTouches[0].clientX - touch.x;
  const dy = e.changedTouches[0].clientY - touch.y;
  if (Math.abs(dx) > 40 && Math.abs(dx) > 1.5 * Math.abs(dy) && Date.now() - touch.t < 600) {
    swiped = true;
    turnPage(dx < 0 ? 1 : -1);
  }
  touch = null;
}, { passive: true });
scroller.addEventListener('click', e => {
  if (swiped || String(getSelection())) { swiped = false; return; }
  const x = e.clientX / innerWidth;
  const view = $('reader').classList;
  // While the toolbar or the back button covers part of the text, a tap only puts it away.
  if (!view.contains('immersed') || view.contains('jumped')) { view.add('immersed'); view.remove('jumped'); }
  else if (x > 0.6) turnPage(1);
  else if (x < 0.3) turnPage(-1);
  else $('reader').classList.remove('immersed');
});
addEventListener('keydown', e => {
  if (!book || !$('shade').hidden || e.target.closest('button')) return;
  if (['ArrowRight', 'PageDown', ' '].includes(e.key)) turnPage(1);
  else if (['ArrowLeft', 'PageUp'].includes(e.key)) turnPage(-1);
  else return;
  e.preventDefault();
});

// The phone's back button closes a panel, then undoes a jump, then returns to the library.
addEventListener('popstate', () => {
  if (!book) return;
  if (!$('shade').hidden) closePanels();
  else if (jumps.length) jumpBack();
  else { closeReader(); return; }
  history.pushState({ reader: true }, '');
});
const leave = () => { jumps = []; closePanels(); history.back(); };
$('close').onclick = leave;
$('prev').onclick = () => turnSection(-1);
$('next').onclick = () => turnSection(1);
$('jump-back').onclick = jumpBack;

document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });
addEventListener('pagehide', () => save());
addEventListener('resize', relayout);

/* ---------- panels and settings ---------- */

function closePanels() { $('shade').hidden = $('settings').hidden = $('toc').hidden = true; }
$('shade').onclick = closePanels;
$('show-settings').onclick = () => { $('shade').hidden = $('settings').hidden = false; };
$('show-toc').onclick = () => {
  const { here } = chapterNow();
  const list = epub.toc.length ? epub.toc : epub.spine.map((p, s) => ({ label: `Section ${s + 1}`, s, frag: '', depth: 0 }));
  $('toc').replaceChildren(...list.map(t => {
    const b = make('button', { textContent: t.label, className: t === here ? 'here' : '', onclick: () => { closePanels(); jumpTo(t.s, t.frag); } });
    b.style.paddingLeft = 4 + t.depth * 18 + 'px';
    return b;
  }));
  $('shade').hidden = $('toc').hidden = false;
  const h = $('toc').querySelector('.here');
  if (h) h.scrollIntoView({ block: 'center' });
};

const settings = Object.assign({ size: 17, theme: 'dark' }, JSON.parse(localStorage.getItem('epub-reader') || '{}'));
// Earlier versions could end up light without it being chosen (old default, or an import); move those to dark once.
if (settings.darkDefault !== 2) {
  if (settings.theme === 'auto' || settings.theme === 'light') settings.theme = 'dark';
  settings.darkDefault = 2;
  localStorage.setItem('epub-reader', JSON.stringify(settings));
}
const systemDark = matchMedia('(prefers-color-scheme: dark)');
// Written only when something was changed here, so an open page can't overwrite newer settings with old ones.
const saveSettings = () => localStorage.setItem('epub-reader', JSON.stringify(settings));
function applySettings() {
  const theme = settings.theme === 'auto' ? (systemDark.matches ? 'dark' : 'light') : settings.theme;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty('--fs', settings.size + 'px');
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  $('size').textContent = settings.size;
  for (const b of $('themes').children) b.setAttribute('aria-pressed', b.dataset.theme === settings.theme);
  relayout();
}
const resize = by => { settings.size = clamp(settings.size + by, 13, 34); saveSettings(); applySettings(); };
$('smaller').onclick = () => resize(-1);
$('larger').onclick = () => resize(1);
$('themes').onclick = e => { if (e.target.dataset.theme) { settings.theme = e.target.dataset.theme; saveSettings(); applySettings(); } };
systemDark.addEventListener('change', applySettings);

/* ---------- start ---------- */

history.replaceState(null, '');
applySettings();
showLibrary().catch(err => { $('msg').textContent = 'Could not open storage: ' + err.message; });
if ('serviceWorker' in navigator) {
  // When a new version of the app has been downloaded, switch to it unless a book is open.
  const updating = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (updating && !book) location.reload(); });
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
