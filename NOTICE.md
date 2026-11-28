NOTICE — png-squeeze-01-run-20261127

Entry ini (bot/: main.ts + src/*.ts) ditulis oleh tim make.fun-bounty-team
untuk kompetisi png-squeeze-01-run-20261127, di bawah lisensi MIT
(LICENSE di repo ini, dibuat oleh `makefun init --license MIT`).

Sebagian kode di bot/ adalah port/adaptasi TypeScript dari kit resmi
kompetisi (make.fun, MIT, Copyright (c) 2026 make.fun):

- src/analyse.ts, src/forms.ts, src/screen.ts, src/filter.ts, src/png.ts,
  src/decode.ts — diadaptasi dari program/generator/subject/scale.mjs dan
  baselines/fixed-paeth/png.mjs di kit (MIT, Copyright (c) 2026 make.fun).
  Logika screening bentuk+filter mengikuti scale.mjs; decoder mengikuti
  png.mjs; ditulis ulang ke TypeScript dengan modifikasi tim.
- main.ts rung 3 — mereproduksi perilaku house baseline fixed-paeth 1.0.0
  (RGBA colour type 6, filter Paeth di semua baris, zlib level 9) dengan
  kode filter tulisan tim sendiri.

Rantai asal house baseline fixed-paeth (dicatat di kit
baselines/fixed-paeth/NOTICE):

- pngjs 7.0.0 (https://github.com/pngjs/pngjs), MIT:
  pngjs original work Copyright (c) 2015 Luke Page & Original Contributors;
  pngjs derived work Copyright (c) 2012 Kuba Niegowski.
  Encoder fixed-paeth kit diturunkan dari jalur PNG.sync.write pngjs
  (lib/packer-sync.js, lib/packer.js, lib/filter-pack.js,
  lib/paeth-predictor.js). Tidak ada kode pngjs yang disalin verbatim ke
  bot/ ini; hanya perilaku baseline-nya yang direproduksi.

- zlib (lisensi zlib, permisif): langkah perbaikan overflow pada
  pembangunan panjang kode Huffman di src/deflate.ts mengikuti algoritma
  gen_bitlen zlib yang dipublikasikan (diakui di komentar kode).

Sisa bot/ — terutama src/deflate.ts (kompresor optimal-parse: LZ77
dynamic programming + Huffman dinamis + pemisahan blok, ditulis dari
RFC 1951) — adalah karya tim sendiri. Runtime Node.js (node:fs, node:path,
node:zlib) disediakan oleh grader dan bukan bagian dari repo ini.
