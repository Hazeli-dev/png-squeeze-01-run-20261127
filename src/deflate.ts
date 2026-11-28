// Div 23 — deflate optimal-parsing (§3.6 arsitektur, Build 2 / M3).
// LZ77 optimal parse (dynamic programming per blok tetap) + Huffman
// dinamis + pemisahan blok, ditulis dari RFC 1951 + pengetahuan umum
// algoritma (BUKAN salinan zopfli/oxipng/ECT).
// Interface dipertahankan persis: deflateZlib(data) -> zlib stream utuh.
// Pengaman: bila hasil optimal >= deflateSync level 9 atas data yang sama,
// kembalikan stream L9. Determinisme mutlak: semua parameter konstanta,
// nol Date.now()/Math.random(), nol pemotongan berbasis jam, nol paralelisme.

import { deflateSync } from 'node:zlib';
import { FINAL_LEVEL } from './constants.ts';
import { adler32, wrapZlib } from './png.ts';

// ---- Konstanta tuning (semua di dalam file ini) ----
const BLOCK_SIZE = 204800; // 200 KiB per blok (batas atas kontrak 100-200 KiB; terukur terbaik)
const MAX_CHAIN = 32; // kandidat hash-chain per posisi (terukur: 32 aman untuk wall; 64 hanya +3 poin dengan total wall 53 dtk, terlalu dekat ke batas 60 dtk)
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const MAX_DISTANCE = 32768;
const ITERATIONS = 2; // parse -> bangun ulang tabel Huffman -> parse ulang
const GOOD_MATCH = 128; // panjang match yang menghentikan jalan rantai
const MAX_BITS = 15; // panjang kode Huffman maksimum (literal/length, distance)
const CL_MAX_BITS = 7; // panjang kode code-length maksimum
const PENALTY_BITS = 15; // biaya model untuk simbol yang tak terpakai di parse-1

// ---- Tabel DEFLATE (RFC 1951 §3.2.5) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Panjang maksimum tiap kode panjang (dipakai DP: satu transisi per kode).
const LEN_CODE_MAX = LEN_BASE.map((b, k) => (k === 28 ? 258 : b + (1 << LEN_EXTRA[k]) - 1));

// Tabel turunan (dihitung sekali saat modul dimuat; deterministik).
const LEN_CODE_OF_LEN = new Uint8Array(MAX_MATCH + 1);
for (let len = MIN_MATCH; len <= MAX_MATCH; len++) {
  let code = 0;
  while (code < 28 && len >= LEN_BASE[code + 1]) code++;
  LEN_CODE_OF_LEN[len] = code;
}
const DIST_CODE_OF_DIST = new Uint8Array(MAX_DISTANCE + 1);
for (let d = 1; d <= MAX_DISTANCE; d++) {
  let code = 0;
  while (code < 29 && d >= DIST_BASE[code + 1]) code++;
  DIST_CODE_OF_DIST[d] = code;
}

// Panjang kode Huffman tetap (RFC 1951 §3.2.6) — model biaya iterasi 1.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---- Penulis bit (DEFLATE: bit dikemas dari LSB byte; kode Huffman
// ditulis MSB-first, setara dengan kode yang dibalik-bit ditulis LSB-first).
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

class BitWriter {
  out: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.out = new Uint8Array(capacity);
  }
  ensure(n: number): void {
    if (this.pos + n > this.out.length) {
      const grown = new Uint8Array(this.out.length * 2 + n);
      grown.set(this.out);
      this.out = grown;
    }
  }
  // Tulis `count` bit nilai `value`, LSB-first.
  putBits(value: number, count: number): void {
    if (count === 0) return;
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Tulis kode Huffman (MSB-first).
  putCode(revCode: number, len: number): void {
    this.putBits(revCode, len);
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  putBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.out.set(bytes, this.pos);
    this.pos += bytes.length;
  }
  bitLength(): number {
    return this.pos * 8 + this.bitCnt;
  }
  finish(): Uint8Array {
    this.alignByte();
    return this.out.subarray(0, this.pos);
  }
}

// ---- Panjang kode Huffman berbatas ----
// Pohon Huffman (heap, tie-break: frekuensi, lalu tinggi subtree, lalu
// nomor node) + perbaikan overflow ala zlib gen_bitlen: simpul (daun
// maupun dalam) yang kedalamannya melebihi maxBits dihitung sebagai
// overflow; bl_count diperbaiki sampai jumlah Kraft == 1; lalu panjang
// diberikan menurut frekuensi (terpendek untuk yang tersering).
// Deterministik: semua tie-break memakai nomor node/simbol.

function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const nSym = freq.length;
  const lengths = new Uint8Array(nSym);
  const order: number[] = [];
  for (let i = 0; i < nSym; i++) if (freq[i] > 0) order.push(i);
  const n = order.length;
  if (n === 0) return lengths;
  if (n === 1) {
    lengths[order[0]] = 1;
    return lengths;
  }
  // Simpul 0..n-1 = daun (simbol order[i]); n..2n-2 = simpul dalam.
  const total = 2 * n - 1;
  const nodeFreq = new Float64Array(total);
  const nodeHeight = new Int32Array(total);
  const dad = new Int32Array(total).fill(-1);
  const left = new Int32Array(total).fill(-1);
  const right = new Int32Array(total).fill(-1);
  for (let i = 0; i < n; i++) nodeFreq[i] = freq[order[i]];

  const heap: number[] = new Array(total + 1);
  let heapSize = 0;
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] < nodeFreq[b] ||
    (nodeFreq[a] === nodeFreq[b] &&
      (nodeHeight[a] < nodeHeight[b] ||
        (nodeHeight[a] === nodeHeight[b] && a < b)));
  const push = (node: number): void => {
    heap[++heapSize] = node;
    let k = heapSize;
    while (k > 1) {
      const p = k >> 1;
      if (!less(heap[k], heap[p])) break;
      const t = heap[k];
      heap[k] = heap[p];
      heap[p] = t;
      k = p;
    }
  };
  const pop = (): number => {
    const top = heap[1];
    heap[1] = heap[heapSize--];
    let k = 1;
    for (;;) {
      let c = k * 2;
      if (c > heapSize) break;
      if (c + 1 <= heapSize && less(heap[c + 1], heap[c])) c++;
      if (!less(heap[c], heap[k])) break;
      const t = heap[k];
      heap[k] = heap[c];
      heap[c] = t;
      k = c;
    }
    return top;
  };
  for (let i = 0; i < n; i++) push(i);
  let next = n;
  while (heapSize > 1) {
    const a = pop();
    const b = pop();
    const p = next++;
    nodeFreq[p] = nodeFreq[a] + nodeFreq[b];
    nodeHeight[p] = Math.max(nodeHeight[a], nodeHeight[b]) + 1;
    left[p] = a;
    right[p] = b;
    dad[a] = p;
    dad[b] = p;
    push(p);
  }
  const root = heap[1];

  // Kedalaman dari akar; overflow = semua simpul (daun + dalam) yang
  // kedalamannya > maxBits; bl_count = daun menurut kedalaman terpotong.
  const depth = new Int32Array(total);
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  const stack: number[] = [root];
  depth[root] = 0;
  while (stack.length > 0) {
    const node = stack.pop()!;
    const d = depth[node];
    if (d > maxBits) overflow++;
    if (node < n) {
      blCount[Math.min(d, maxBits)]++;
    } else {
      depth[left[node]] = d + 1;
      depth[right[node]] = d + 1;
      stack.push(left[node], right[node]);
    }
  }
  // Perbaikan overflow: tiap langkah memindahkan satu daun dari level
  // terdalam < max ke bawah (menjadi dua daun satu level lebih dalam)
  // dan menghapus satu daun di max; jumlah Kraft berkurang 2^-max.
  // overflow selalu genap (simpul di kedalaman > max berjumlah genap),
  // jadi loop berhenti tepat di 0 dan Kraft akhir == 1.
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Beri panjang menurut frekuensi: terpendek untuk yang tersering.
  const byFreq = order.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let l = 1; l <= maxBits; l++) {
    for (let c = 0; c < blCount[l]; c++) {
      lengths[byFreq[idx++]] = l;
    }
  }
  return lengths;
}

// Kode kanonik dari panjang kode (RFC 1951 §3.2.2) + versi bit-terbalik.
function buildCodes(lengths: Uint8Array): { rev: Uint16Array } {
  const n = lengths.length;
  const rev = new Uint16Array(n);
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) {
      codes[i] = nextCode[len];
      nextCode[len]++;
    }
  }
  for (let i = 0; i < n; i++) if (lengths[i] > 0) rev[i] = reverseBits(codes[i], lengths[i]);
  return { rev };
}

const FIXED_LIT_CODE = buildCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = buildCodes(FIXED_DIST_LEN);

// Validasi tabel panjang: setiap simbol terpakai punya panjang 1..maxBits
// dan jumlah Kraft == 1 (kode lengkap), kecuali satu kode tunggal panjang 1
// (pengecualian inflate untuk max == 1). Bila tidak valid -> blok itu tidak
// boleh memakai tabel dinamis (jatuh ke fixed/stored).
function validLengths(freq: Uint32Array, lengths: Uint8Array, maxBits: number): boolean {
  let nonzero = 0;
  let kraft = 0;
  for (let i = 0; i < freq.length; i++) {
    if (freq[i] > 0) {
      if (lengths[i] < 1 || lengths[i] > maxBits) return false;
      nonzero++;
      kraft += 2 ** -lengths[i];
    } else if (lengths[i] !== 0) {
      return false;
    }
  }
  if (nonzero === 1) return kraft === 0.5; // satu kode panjang 1
  return Math.abs(kraft - 1) < 1e-9;
}

// Model biaya bit untuk DP: biaya literal per simbol, biaya per kode panjang
// (termasuk bit ekstra), biaya per kode jarak (termasuk bit ekstra).
// Simbol dengan panjang 0 (tak terpakai di parse sebelumnya) mendapat penalti
// — tetap bisa dipakai DP bila terpaksa, dan tabel final akan memuatnya
// karena parse ini memakainya.
type CostModel = { lit: Float64Array; len: Float64Array; dist: Float64Array };

function costsFromLengths(litLen: Uint8Array, distLen: Uint8Array): CostModel {
  const lit = new Float64Array(288);
  for (let s = 0; s < 288; s++) lit[s] = litLen[s] === 0 ? PENALTY_BITS : litLen[s];
  const len = new Float64Array(29);
  for (let k = 0; k < 29; k++) {
    len[k] = (litLen[257 + k] === 0 ? PENALTY_BITS : litLen[257 + k]) + LEN_EXTRA[k];
  }
  const dist = new Float64Array(30);
  for (let d = 0; d < 30; d++) {
    dist[d] = (distLen[d] === 0 ? PENALTY_BITS : distLen[d]) + DIST_EXTRA[d];
  }
  return { lit, len, dist };
}

const FIXED_COSTS: CostModel = costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);

// ---- Status kerja per panggilan deflateZlib (dialokasi sekali) ----
type Work = {
  head: Int32Array;
  prev: Int32Array;
  cost: Float64Array;
  choiceLen: Int32Array;
  choiceDist: Int32Array;
  symBuf: Int32Array; // literal (0-255) atau 257+kode-panjang
  lenBuf: Int32Array; // panjang match (0 untuk literal)
  distBuf: Int32Array; // jarak match (0 untuk literal)
  candLen: Int32Array;
  candCost: Int32Array;
  candDist: Int32Array;
  frontLen: Int32Array;
  frontCost: Int32Array;
  frontDist: Int32Array;
  freqLit: Uint32Array;
  freqDist: Uint32Array;
};

function newWork(): Work {
  return {
    head: new Int32Array(HASH_SIZE),
    prev: new Int32Array(BLOCK_SIZE),
    cost: new Float64Array(BLOCK_SIZE + 1),
    choiceLen: new Int32Array(BLOCK_SIZE + 1),
    choiceDist: new Int32Array(BLOCK_SIZE + 1),
    symBuf: new Int32Array(BLOCK_SIZE + 1),
    lenBuf: new Int32Array(BLOCK_SIZE + 1),
    distBuf: new Int32Array(BLOCK_SIZE + 1),
    candLen: new Int32Array(MAX_CHAIN),
    candCost: new Int32Array(MAX_CHAIN),
    candDist: new Int32Array(MAX_CHAIN),
    frontLen: new Int32Array(MAX_CHAIN),
    frontCost: new Int32Array(MAX_CHAIN),
    frontDist: new Int32Array(MAX_CHAIN),
    freqLit: new Uint32Array(288),
    freqDist: new Uint32Array(30),
  };
}

type Parse = {
  symStart: number;
  symCount: number;
  extraBits: number; // total bit ekstra match (panjang + jarak)
};

// LZ77 optimal parse satu blok [bs, be) dengan model biaya `cm`.
// Mengisi symBuf/lenBuf/distBuf (dari belakang) + frekuensi; mengembalikan
// Parse. Jendela match tidak melewati batas blok.
function parseBlock(data: Uint8Array, bs: number, be: number, cm: CostModel, w: Work): Parse {
  const n = be - bs;
  const { head, prev, cost, choiceLen, choiceDist } = w;
  const { candLen, candCost, candDist, frontLen, frontCost, frontDist } = w;
  head.fill(-1);
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  const litCost = cm.lit;
  const lenCost = cm.len;
  const distCost = cm.dist;

  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const pos = bs + i;
    // Literal.
    const lc = ci + litCost[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 1;
      choiceDist[i + 1] = 0;
    }
    if (i + MIN_MATCH > n) continue;
    // Hash 3 byte.
    const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK;
    let j = head[h];
    let count = 0;
    let m = 0;
    const maxLen = Math.min(MAX_MATCH, n - i);
    // Rantai hanya berisi posisi < pos; berhenti bila jarak melebihi
    // jendela DEFLATE (32768) — match lebih jauh tidak legal.
    const oldest = Math.max(bs, pos - MAX_DISTANCE);
    // Rantai dikunjungi menurut jarak menaik. Biaya jarak TIDAK monoton
    // terhadap jarak (panjang kode Huffman jarak ditentukan frekuensi),
    // jadi dominasi harus memakai biaya, bukan jarak: kandidat terdahulu
    // dengan panjang bestLen dan biaya bestCost mendominasi kandidat baru
    // bila panjang baru <= bestLen DAN biayanya >= bestCost. Saringan
    // satu byte pada offset bestLen membuktikan panjang baru <= bestLen
    // tanpa menghitung panjang penuhnya.
    let bestLen = MIN_MATCH - 1; // 2: 3 byte pertama dijamin sama oleh hash
    let bestCost = Infinity; // biaya jarak terkecil di antara kandidat panjang bestLen
    while (j >= oldest && count < MAX_CHAIN) {
      if (data[j] === data[pos] && data[j + 1] === data[pos + 1] && data[j + 2] === data[pos + 2]) {
        const dc = distCost[DIST_CODE_OF_DIST[pos - j]];
        // bestLen < maxLen dijamin di sini (loop berhenti begitu bestLen
        // mencapai maxLen), jadi akses data[j+bestLen] aman.
        if (dc < bestCost || data[j + bestLen] === data[pos + bestLen]) {
          let len = 3;
          while (
            len + 4 <= maxLen &&
            data[j + len] === data[pos + len] &&
            data[j + len + 1] === data[pos + len + 1] &&
            data[j + len + 2] === data[pos + len + 2] &&
            data[j + len + 3] === data[pos + len + 3]
          ) {
            len += 4;
          }
          while (len < maxLen && data[j + len] === data[pos + len]) len++;
          candLen[m] = len;
          candDist[m] = pos - j;
          candCost[m] = dc;
          m++;
          if (len > bestLen) {
            bestLen = len;
            bestCost = dc;
          } else if (len === bestLen && dc < bestCost) {
            bestCost = dc;
          }
          if (bestLen >= maxLen || len >= GOOD_MATCH) break;
        }
      }
      j = prev[j - bs];
      count++;
    }
    // Masukkan posisi ini ke rantai.
    prev[i] = head[h];
    head[h] = pos;

    if (m === 0) continue;
    // Urutkan kandidat menurut panjang menaik (insertion sort; m <= 32).
    for (let a = 1; a < m; a++) {
      const L = candLen[a];
      const C = candCost[a];
      const D = candDist[a];
      let b = a - 1;
      while (b >= 0 && candLen[b] > L) {
        candLen[b + 1] = candLen[b];
        candCost[b + 1] = candCost[b];
        candDist[b + 1] = candDist[b];
        b--;
      }
      candLen[b + 1] = L;
      candCost[b + 1] = C;
      candDist[b + 1] = D;
    }
    // Frontier Pareto: dari yang terpanjang, simpan yang biayanya strictly
    // lebih kecil dari semua yang lebih panjang. Hasil: panjang menaik,
    // biaya menaik.
    let f = 0;
    let minCost = Infinity;
    for (let a = m - 1; a >= 0; a--) {
      if (candCost[a] < minCost) {
        minCost = candCost[a];
        frontLen[f] = candLen[a];
        frontCost[f] = candCost[a];
        frontDist[f] = candDist[a];
        f++;
      }
    }
    // Balik agar menaik menurut panjang.
    for (let a = 0, b = f - 1; a < b; a++, b--) {
      let t = frontLen[a]; frontLen[a] = frontLen[b]; frontLen[b] = t;
      t = frontCost[a]; frontCost[a] = frontCost[b]; frontCost[b] = t;
      t = frontDist[a]; frontDist[a] = frontDist[b]; frontDist[b] = t;
    }
    const longest = candLen[m - 1];
    // Satu transisi per kode panjang: panjang = maksimum dalam kode itu.
    let fp = 0;
    for (let k = 0; k < 29; k++) {
      if (LEN_BASE[k] > longest) break;
      const lk = Math.min(LEN_CODE_MAX[k], longest);
      while (fp < f && frontLen[fp] < lk) fp++;
      if (fp >= f) break;
      const mc = ci + lenCost[k] + frontCost[fp];
      const end = i + lk;
      if (mc < cost[end]) {
        cost[end] = mc;
        choiceLen[end] = lk;
        choiceDist[end] = frontDist[fp];
      }
    }
  }

  // Backtrack: isi symBuf/lenBuf/distBuf dari belakang.
  const { symBuf, lenBuf, distBuf, freqLit, freqDist } = w;
  let p = n;
  let wr = n;
  let extraBits = 0;
  freqLit.fill(0);
  freqDist.fill(0);
  while (p > 0) {
    const len = choiceLen[p];
    if (len === 1) {
      wr--;
      symBuf[wr] = data[bs + p - 1];
      lenBuf[wr] = 0;
      distBuf[wr] = 0;
      p -= 1;
    } else {
      const dist = choiceDist[p];
      const k = LEN_CODE_OF_LEN[len];
      wr--;
      symBuf[wr] = 257 + k;
      lenBuf[wr] = len;
      distBuf[wr] = dist;
      extraBits += LEN_EXTRA[k] + DIST_EXTRA[DIST_CODE_OF_DIST[dist]];
      p -= len;
    }
  }
  for (let s = wr; s < n; s++) {
    const sym = symBuf[s];
    freqLit[sym]++;
    if (sym >= 257) freqDist[DIST_CODE_OF_DIST[distBuf[s]]]++;
  }
  freqLit[256] = 1; // end-of-block
  return { symStart: wr, symCount: n - wr, extraBits };
}

// ---- Rencana blok dinamis: RLE atas panjang kode + tabel code-length ----
type DynPlan = {
  litLen: Uint8Array;
  distLen: Uint8Array;
  clLen: Uint8Array;
  tokens: Int32Array;
  tokenExtra: Int32Array;
  tokenExtraBits: Int32Array;
  nTokens: number;
  hlit: number;
  hdist: number;
  hclen: number;
  bits: number;
};

function planDynamic(parse: Parse, freqLit: Uint32Array, freqDist: Uint32Array, w: Work): DynPlan | null {
  const litLen = huffmanLengths(freqLit, MAX_BITS);
  const distLen = huffmanLengths(freqDist, MAX_BITS);
  if (!validLengths(freqLit, litLen, MAX_BITS)) return null;
  // Bila tak ada match sama sekali, tabel jarak kosong — bukan tidak valid,
  // melainkan ditangani di bawah dengan satu kode jarak panjang 1.
  let anyDist = false;
  for (let d = 0; d < 30; d++) if (freqDist[d] > 0) { anyDist = true; break; }
  if (anyDist && !validLengths(freqDist, distLen, MAX_BITS)) return null;
  // Bila tak ada match sama sekali, satu kode jarak panjang 1 (sah: max == 1).
  if (!anyDist) distLen[0] = 1;

  let hlit = 257;
  for (let i = 285; i >= 257; i--) if (litLen[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (distLen[i] > 0) { hdist = i + 1; break; }

  // RLE atas litLen[0..hlit) lalu distLen[0..hdist).
  const tokens = new Int32Array(hlit + hdist + 16);
  const tokenExtra = new Int32Array(hlit + hdist + 16);
  const tokenExtraBits = new Int32Array(hlit + hdist + 16);
  const clFreq = new Uint32Array(19);
  let t = 0;
  const push = (sym: number, extra: number, extraBits: number): void => {
    tokens[t] = sym;
    tokenExtra[t] = extra;
    tokenExtraBits[t] = extraBits;
    clFreq[sym]++;
    t++;
  };
  const rle = (lengths: Uint8Array, count: number): void => {
    let i = 0;
    while (i < count) {
      const len = lengths[i];
      if (len === 0) {
        let run = 1;
        while (i + run < count && lengths[i + run] === 0) run++;
        i += run;
        while (run >= 3) {
          if (run >= 11) {
            const take = Math.min(run, 138);
            push(18, take - 11, 7);
            run -= take;
          } else {
            const take = Math.min(run, 10);
            push(17, take - 3, 3);
            run -= take;
          }
        }
        while (run > 0) { push(0, 0, 0); run--; }
      } else {
        push(len, 0, 0);
        i++;
        let run = 0;
        while (i + run < count && lengths[i + run] === len) run++;
        i += run;
        while (run >= 3) {
          const take = Math.min(run, 6);
          push(16, take - 3, 2);
          run -= take;
        }
        while (run > 0) { push(len, 0, 0); run--; }
      }
    }
  };
  rle(litLen, hlit);
  rle(distLen, hdist);

  const clLen = huffmanLengths(clFreq, CL_MAX_BITS);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLen[CL_ORDER[k]] > 0) { hclen = k + 1; break; }

  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < t; k++) bits += clLen[tokens[k]] + tokenExtraBits[k];
  for (let s = 0; s < 288; s++) bits += freqLit[s] * litLen[s];
  for (let d = 0; d < 30; d++) bits += freqDist[d] * distLen[d];
  bits += parse.extraBits;
  return { litLen, distLen, clLen, tokens, tokenExtra, tokenExtraBits, nTokens: t, hlit, hdist, hclen, bits };
}

function sumFreqLen(freq: Uint32Array, lens: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < freq.length; i++) s += freq[i] * lens[i];
  return s;
}

// ---- Emit satu blok (pilih dinamis / fixed / stored yang terkecil) ----
function emitBlock(
  data: Uint8Array, bs: number, be: number, isLast: boolean,
  parse: Parse, w: Work, writer: BitWriter,
): void {
  const blockLen = be - bs;
  const { freqLit, freqDist, symBuf, lenBuf, distBuf } = w;

  const plan = planDynamic(parse, freqLit, freqDist, w);
  const dynBits = plan === null ? Infinity : plan.bits;
  const fixedBits = 3 + sumFreqLen(freqLit, FIXED_LIT_LEN) + sumFreqLen(freqDist, FIXED_DIST_LEN) + parse.extraBits;
  // Stored hanya bila muat dalam satu LEN 16-bit.
  let storedBits = Infinity;
  if (blockLen <= 65535) {
    const pad = (8 - ((writer.bitLength() + 3) % 8)) % 8;
    storedBits = 3 + pad + 32 + 8 * blockLen;
  }
  // Pilih yang terkecil; fixed selalu valid sebagai pilihan terakhir
  // (bila semua perbandingan gagal karena NaN/Infinity, pakai fixed).
  let mode: 'dynamic' | 'fixed' | 'stored' = 'fixed';
  if (plan !== null && dynBits <= fixedBits && dynBits <= storedBits) mode = 'dynamic';
  else if (fixedBits <= storedBits) mode = 'fixed';
  else if (storedBits < Infinity) mode = 'stored';

  if (mode === 'dynamic' && plan !== null) {
    const { litLen, distLen, clLen, tokens, tokenExtra, tokenExtraBits, nTokens, hlit, hdist, hclen } = plan;
    const litCode = buildCodes(litLen);
    const distCode = buildCodes(distLen);
    const clCode = buildCodes(clLen);
    writer.putBits(isLast ? 1 : 0, 1);
    writer.putBits(2, 2); // dynamic
    writer.putBits(hlit - 257, 5);
    writer.putBits(hdist - 1, 5);
    writer.putBits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) writer.putBits(clLen[CL_ORDER[k]], 3);
    for (let k = 0; k < nTokens; k++) {
      writer.putCode(clCode.rev[tokens[k]], clLen[tokens[k]]);
      if (tokenExtraBits[k] > 0) writer.putBits(tokenExtra[k], tokenExtraBits[k]);
    }
    const end = parse.symStart + parse.symCount;
    for (let s = parse.symStart; s < end; s++) {
      const sym = symBuf[s];
      if (sym < 257) {
        writer.putCode(litCode.rev[sym], litLen[sym]);
      } else {
        const k = sym - 257;
        writer.putCode(litCode.rev[sym], litLen[sym]);
        writer.putBits(lenBuf[s] - LEN_BASE[k], LEN_EXTRA[k]);
        const dc = DIST_CODE_OF_DIST[distBuf[s]];
        writer.putCode(distCode.rev[dc], distLen[dc]);
        writer.putBits(distBuf[s] - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    writer.putCode(litCode.rev[256], litLen[256]);
    return;
  }

  if (mode === 'fixed') {
    writer.putBits(isLast ? 1 : 0, 1);
    writer.putBits(1, 2); // fixed
    const end = parse.symStart + parse.symCount;
    for (let s = parse.symStart; s < end; s++) {
      const sym = symBuf[s];
      if (sym < 257) {
        writer.putCode(FIXED_LIT_CODE.rev[sym], FIXED_LIT_LEN[sym]);
      } else {
        const k = sym - 257;
        writer.putCode(FIXED_LIT_CODE.rev[sym], FIXED_LIT_LEN[sym]);
        writer.putBits(lenBuf[s] - LEN_BASE[k], LEN_EXTRA[k]);
        const dc = DIST_CODE_OF_DIST[distBuf[s]];
        writer.putCode(FIXED_DIST_CODE.rev[dc], FIXED_DIST_LEN[dc]);
        writer.putBits(distBuf[s] - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    writer.putCode(FIXED_LIT_CODE.rev[256], FIXED_LIT_LEN[256]);
    return;
  }

  // Stored.
  writer.putBits(isLast ? 1 : 0, 1);
  writer.putBits(0, 2);
  writer.alignByte();
  writer.putBits(blockLen, 16);
  writer.putBits(0xffff ^ blockLen, 16);
  writer.putBytes(data.subarray(bs, be));
}

// ---- Kompresor optimal (raw DEFLATE bitstream, tanpa header zlib) ----
function compressOptimal(data: Uint8Array): Uint8Array {
  if (data.length === 0) {
    const writer = new BitWriter(8);
    writer.putBits(1, 1); // BFINAL
    writer.putBits(1, 2); // BTYPE fixed
    writer.putCode(FIXED_LIT_CODE.rev[256], FIXED_LIT_LEN[256]); // end-of-block
    return writer.finish();
  }
  const w = newWork();
  const writer = new BitWriter(data.length + 1024);
  const nBlocks = Math.ceil(data.length / BLOCK_SIZE);
  for (let b = 0; b < nBlocks; b++) {
    const bs = b * BLOCK_SIZE;
    const be = Math.min(data.length, bs + BLOCK_SIZE);
    const isLast = b === nBlocks - 1;
    // Iterasi 1: model biaya Huffman tetap.
    let parse = parseBlock(data, bs, be, FIXED_COSTS, w);
    const litLen = huffmanLengths(w.freqLit, MAX_BITS);
    const distLen = huffmanLengths(w.freqDist, MAX_BITS);
    const costs = costsFromLengths(litLen, distLen);
    // Iterasi 2: parse ulang dengan tabel hasil iterasi 1.
    parse = parseBlock(data, bs, be, costs, w);
    emitBlock(data, bs, be, isLast, parse, w, writer);
  }
  return writer.finish();
}

// ---- Interface publik (dipertahankan persis seperti Build 1) ----
// Input data terfilter pemenang screening; output zlib stream utuh
// (header + raw DEFLATE + Adler-32). Bila optimal-parse gagal atau
// hasilnya >= deflateSync level 9, kembalikan stream L9.
export function deflateZlib(data: Uint8Array): Buffer {
  const fallback = deflateSync(data, { level: FINAL_LEVEL });
  let optimal: Buffer;
  try {
    optimal = wrapZlib(compressOptimal(data), adler32(data));
  } catch {
    return fallback;
  }
  return optimal.length < fallback.length ? optimal : fallback;
}
