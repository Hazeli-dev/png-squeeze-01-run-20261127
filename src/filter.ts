// Div 04 — filter PNG (§3.4 arsitektur).
// 5 filter standar (0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth) + strategi
// per-baris minsum (heuristik §12.8 spesifikasi PNG), pairs
// (pasangan byte berurutan berbeda paling sedikit), dan brute-force
// (tiap filter dikompres zlib level 4 memakai 32 KiB konteks sebelumnya
// sebagai dictionary; yang terkecil menang). Tie -> filter bernomor
// lebih kecil. Brute-force adalah M2 (ditambahkan ke Build 1).

import { deflateSync } from 'node:zlib';
import { BRUTE_CONTEXT, BRUTE_LEVEL, FILTER_COUNT } from './constants.ts';

export type FilterChoice =
  | { kind: 'fixed'; filter: 0 | 1 | 2 | 3 | 4 }
  | { kind: 'minsum' }
  | { kind: 'pairs' }
  | { kind: 'brute' };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Satu baris `cur` (stride sampel, bpp per piksel) difilter tipe `t`
// terhadap baris atas `prev` (null untuk baris pertama) ke `out`.
export function filterRow(t: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (t === 0) {
    out.set(cur);
  } else if (t === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (t === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (t === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Jumlah |byte sebagai signed| sebuah baris terfilter (biaya minsum).
export function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Jumlah pasangan byte berurutan yang berbeda dalam sebuah baris terfilter.
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Data mentah: tiap baris diawali 1 byte filter + baris terfilter.
export function applyFilter(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (choice.kind === 'fixed') {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      raw[at] = choice.filter;
      filterRow(choice.filter, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trial: Uint8Array[] = [];
  for (let t = 0; t < FILTER_COUNT; t++) trial.push(new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0;
    let best = Infinity;
    if (choice.kind === 'brute') {
      // Konteks = byte terfilter yang sudah ditulis sebelum baris ini
      // (termasuk byte filter baris-baris itu), paling banyak 32 KiB.
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < FILTER_COUNT; t++) {
        trial[t][0] = t;
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    } else {
      for (let t = 0; t < FILTER_COUNT; t++) {
        trial[t][0] = t;
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = choice.kind === 'minsum'
          ? signedSum(trial[t].subarray(1))
          : pairsOf(trial[t].subarray(1), seen, ++stamp);
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
