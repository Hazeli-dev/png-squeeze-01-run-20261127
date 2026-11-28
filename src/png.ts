// Div 04 — writer PNG + self-check (§3.7 arsitektur).
// Chunk hanya IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8, tanpa
// interlace, satu IDAT dengan satu zlib stream. CRC-32 dibangkitkan saat
// runtime (bukan tabel besar di repo). Self-check: decode ulang PNG hasil
// rakitan dengan decode.ts + Buffer.equals atas RGBA penuh (termasuk
// piksel alpha-0); bila tidak sama persis, hasil itu dibuang.

import { decodePng } from './decode.ts';
import type { Form } from './forms.ts';
import { WIDTH, HEIGHT } from './constants.ts';

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

// CRC-32 (ISO 3309) — tabel dibangkitkan saat runtime.
const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Adler-32 (zlib) atas byte — dipakai wrapZlib (Build 2).
export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Bungkus bitstream DEFLATE mentah menjadi zlib stream utuh:
// header 0x78 0x9C (CMF 0x78, FLG 0x9C; 0x789C % 31 == 0, FCHECK benar)
// + bitstream + Adler-32 atas data asli. Untuk Build 2 (optimal-parse);
// Build 1 memakai stream deflateSync apa adanya.
export function wrapZlib(rawDeflate: Uint8Array, adler: number): Buffer {
  const out = Buffer.alloc(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(rawDeflate, 2);
  out.writeUInt32BE(adler >>> 0, 2 + rawDeflate.length);
  return out;
}

function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (ch) => ch.charCodeAt(0));
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// Rakit PNG lengkap dari bentuk + zlib stream IDAT utuh.
export function buildPng(form: Form, idatZlib: Buffer): Buffer {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(WIDTH, HEIGHT, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(idatZlib.buffer, idatZlib.byteOffset, idatZlib.byteLength)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return Buffer.from(out);
}

// Self-check: decode ulang PNG rakitan, bandingkan RGBA penuh.
// True bila byte-identik (termasuk piksel alpha-0); false bila ada beda
// atau decode gagal.
export function selfCheck(png: Buffer, rgba: Uint8Array): boolean {
  let decoded;
  try {
    decoded = decodePng(png);
  } catch {
    return false;
  }
  if (decoded.width !== WIDTH || decoded.height !== HEIGHT) return false;
  return Buffer.from(decoded.rgba).equals(Buffer.from(rgba));
}
