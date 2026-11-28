// Div 04 — konstanta anggaran kerja + parameter (satu tempat).
// Semua parameter adalah konstanta: tidak ada pembacaan jam, acak, atau env
// di jalur keputusan. Nilai mengikuti architecture-03.md §3.5/§3.6 dan
// build-plan-22.md §1 (wall 60 dtk / 8 instance, repo <= 1 MiB).

export const WIDTH = 1280;
export const HEIGHT = 720;
export const PIXELS = WIDTH * HEIGHT;
export const RGBA_BYTES = PIXELS * 4;

// Batas output per instance (RULES.txt): 4 MiB.
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

// Screening (scale.mjs SCREEN): zlib level 6, memLevel 8.
export const SCREEN_LEVEL = 6;
export const SCREEN_MEM_LEVEL = 8;

// Kompresor final Build 1: zlib level 9 (deflate.ts).
export const FINAL_LEVEL = 9;

// Brute-force filter (M2, belum dipakai Build 1): level + konteks 32 KiB.
export const BRUTE_LEVEL = 4;
export const BRUTE_CONTEXT = 32768;

// Jumlah filter PNG (0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth).
export const FILTER_COUNT = 5;
