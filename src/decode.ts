// Div 04 — decoder PNG (§3.1 arsitektur).
// Ditulis dari spesifikasi PNG (signature, chunk, filter 0-4, unfilter),
// bukan salinan decoder kit. Menerima chunk yang diizinkan checker saja:
// IHDR, PLTE, tRNS, IDAT, IEND; bit depth 8; tanpa interlace.
// Mengembalikan RGBA penuh — termasuk warna piksel yang alpha-nya 0
// (lossless mutlak, tidak ada piksel yang diubah).

import { inflateSync } from 'node:zlib';

export type DecodedPng = {
  rgba: Uint8Array;
  width: number;
  height: number;
  colourType: number;
};

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const ALLOWED_CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// CRC-32 (ISO 3309) — tabel dibangkitkan saat runtime, bukan di-hardcode.
const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export function decodePng(buf: Buffer): DecodedPng {
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (bytes.length < 8) throw new Error('PNG terlalu pendek untuk signature');
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== SIGNATURE[i]) throw new Error('bukan file PNG (signature salah)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; depth: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatClosed = false;
  let ended = false;

  while (at < bytes.length) {
    if (ended) throw new Error('ada byte setelah IEND');
    if (at + 12 > bytes.length) throw new Error(`chunk pada byte ${at} terpotong`);
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) {
      throw new Error(`chunk pada byte ${at} mengklaim ${len} byte yang tidak ada`);
    }
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error(`chunk pada byte ${at} tidak punya tipe 4 huruf`);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`chunk ${type} pada byte ${at} gagal CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!ALLOWED_CHUNKS.includes(type)) throw new Error(`chunk ${type} tidak diizinkan`);
    if (header === null && type !== 'IHDR') throw new Error(`chunk pertama ${type}, bukan IHDR`);
    if (type !== 'IDAT' && idatParts.length > 0) idatClosed = true;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR ganda');
      if (len !== 13) throw new Error('IHDR bukan 13 byte');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.width === 0 || header.height === 0) throw new Error('lebar/tinggi 0');
      if (header.depth !== 8) throw new Error(`bit depth ${header.depth}, bukan 8`);
      if (!(header.colourType in CHANNELS)) throw new Error(`colour type ${header.colourType} tidak dikenal`);
      if (data[10] !== 0 || data[11] !== 0) throw new Error('metode kompresi/filter bukan 0');
      if (data[12] !== 0) throw new Error('gambar interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) throw new Error('PLTE ganda');
      if (header!.colourType !== 3) throw new Error(`PLTE dengan colour type ${header!.colourType}`);
      if (idatParts.length > 0) throw new Error('PLTE setelah IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('PLTE bukan 1-256 entri');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('tRNS ganda');
      if (idatParts.length > 0) throw new Error('tRNS setelah IDAT');
      const ct = header!.colourType;
      if (ct === 3) {
        if (palette === null) throw new Error('tRNS sebelum PLTE');
        if (len > palette.length / 3) throw new Error('tRNS lebih banyak dari entri palet');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error(`tRNS bukan ${ct === 0 ? 2 : 6} byte untuk colour type ${ct}`);
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) throw new Error('tRNS menamai sampel > 255');
      } else {
        throw new Error(`tRNS dengan colour type ${ct}`);
      }
      trns = data;
    } else if (type === 'IDAT') {
      if (idatClosed) throw new Error('chunk IDAT tidak berurutan');
      if (header!.colourType === 3 && palette === null) throw new Error('IDAT sebelum PLTE');
      idatParts.push(data);
    } else {
      if (len !== 0) throw new Error('IEND tidak kosong');
      ended = true;
    }
  }
  if (!ended) throw new Error('tidak ada IEND');
  if (idatParts.length === 0) throw new Error('tidak ada IDAT');
  const { width, height, colourType } = header!;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    const idat = idatParts.length === 1 ? Buffer.from(idatParts[0]) : Buffer.concat(idatParts.map((p) => Buffer.from(p)));
    raw = inflateSync(idat, { maxOutputLength: expected + 1 });
  } catch (err) {
    throw new Error(`IDAT bukan satu zlib stream ${expected} byte: ${String((err as Error).message).split('\n')[0]}`);
  }
  if (raw.length !== expected) throw new Error(`IDAT mengembang ke ${raw.length} byte, bukan ${expected}`);

  // Fast path: semua baris unfiltered (filter byte 0) — kondisi input resmi.
  // Bila ada baris berfilter, jatuh ke unfilter generik 5 filter di bawah.
  let allZero = true;
  for (let y = 0; y < height; y++) {
    if (raw[y * (stride + 1)] !== 0) { allZero = false; break; }
  }
  const samples = new Uint8Array(height * stride);
  if (allZero) {
    for (let y = 0; y < height; y++) {
      samples.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
    }
  } else {
    for (let y = 0; y < height; y++) {
      const ft = raw[y * (stride + 1)];
      if (ft > 4) throw new Error(`baris ${y} punya filter ${ft}`);
      const src = y * (stride + 1) + 1;
      const o = y * stride;
      const p = o - stride;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        let pred = 0;
        if (ft === 1) pred = a;
        else if (ft === 2) pred = b;
        else if (ft === 3) pred = (a + b) >> 1;
        else if (ft === 4) pred = paeth(a, b, c);
        samples[o + i] = raw[src + i] + pred;
      }
    }
  }

  // Kembangkan sampel ke RGBA (tanpa mengubah satu piksel pun).
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`piksel ${i} menamai entri palet ${e} dari ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height, colourType };
}
