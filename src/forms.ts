// Div 04 — pemilih bentuk (§3.3 arsitektur; logika mengikuti scale.mjs:
// formsOf, ditulis ulang dengan struktur sendiri).
// Kandidat bentuk per gambar: palet ct 3 (by-count, by-luminance) bila
// warna <= 256; lalu satu bentuk kanal (ct 0/2/4/6 + tRNS bila ada kunci).
// Palet bukan satu-satunya jalan bila gambar juga grey.

import type { Analysis } from './analyse.ts';
import type { FilterChoice } from './filter.ts';

export type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  // Pilihan filter yang discreen untuk bentuk ini (kontrak internal;
  // screen.ts memakai daftar ini; brute-force ditambahkan di M2).
  filters: FilterChoice[];
};

type Colour = { rgba: [number, number, number, number]; word: number; count: number };

const FIXED0: FilterChoice = { kind: 'fixed', filter: 0 };
const FIXED1: FilterChoice = { kind: 'fixed', filter: 1 };
const FIXED2: FilterChoice = { kind: 'fixed', filter: 2 };
const FIXED4: FilterChoice = { kind: 'fixed', filter: 4 };
const MINSUM: FilterChoice = { kind: 'minsum' };
const PAIRS: FilterChoice = { kind: 'pairs' };
const BRUTE: FilterChoice = { kind: 'brute' };

const PALETTE_FILTERS: FilterChoice[] = [FIXED0];
const PALETTE_LUM_FILTERS: FilterChoice[] = [FIXED0, MINSUM, BRUTE];
const CHANNEL_FILTERS: FilterChoice[] = [FIXED0, FIXED1, FIXED2, FIXED4, MINSUM, PAIRS, BRUTE];

function luminance(c: Colour): number {
  return 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
}

// Urutan entri palet: transparan dulu (alpha naik), lalu by-count
// (frekuensi turun) atau by-luminance (luminansi naik); tie -> kata naik.
function paletteOrder(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  return [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0
    ? null
    : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const words = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i])!;
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    filters: order === 'count' ? PALETTE_FILTERS : PALETTE_LUM_FILTERS,
  };
}

// Proyeksi RGBA -> sampel per colour type (ct 6 = RGBA asli, tanpa salinan).
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Warna unik sebagai [r,g,b,a] — dibaca dari byte, bukan dari kata.
function coloursOf(analysis: Analysis): Colour[] | null {
  if (analysis.colours === null) return null;
  const out: Colour[] = [];
  for (const [word, count] of analysis.colours) {
    const b = new Uint8Array(Uint32Array.of(word).buffer);
    out.push({ rgba: [b[0], b[1], b[2], b[3]], word, count });
  }
  return out;
}

export function formsOf(rgba: Uint8Array, analysis: Analysis): Form[] {
  const forms: Form[] = [];
  const colours = coloursOf(analysis);
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!analysis.grey) return forms;
  }
  const key = analysis.transparentKey;
  let ct: number;
  let trns: Uint8Array | null = null;
  if (analysis.grey) {
    ct = analysis.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = analysis.opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: CHANNEL_FILTERS,
  });
  return forms;
}
