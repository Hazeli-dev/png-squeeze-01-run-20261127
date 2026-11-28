// Div 04 — orkestrator (§3.7 + §3.8 arsitektur).
// Sekuensial, satu instance penuh sebelum lanjut; tanpa jam dinding,
// tanpa acak, tanpa paralelisme/worker. Env hanya untuk path.
// Fallback ladder per instance (tangkap exception per instance, naik
// satu tingkat, lanjut): (1) screen winner + finalCompress -> self-check
// -> tulis; (2) screen winner + deflateSync L9 -> self-check -> tulis;
// (3) fixed-paeth RGBA ct 6 + zlib L9 -> self-check -> tulis;
// (4) salin input stored apa adanya -> tulis.
// Satu-satunya hal yang tidak boleh terjadi: run crash atau instance
// tanpa file.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodePng } from './src/decode.ts';
import { analyse } from './src/analyse.ts';
import { formsOf } from './src/forms.ts';
import type { Form } from './src/forms.ts';
import { applyFilter } from './src/filter.ts';
import { screen } from './src/screen.ts';
import type { ScreenResult } from './src/screen.ts';
import { deflateZlib } from './src/deflate.ts';
import { buildPng, selfCheck } from './src/png.ts';
import { WIDTH, HEIGHT, MAX_OUTPUT_BYTES, FINAL_LEVEL } from './src/constants.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function log(id: string, msg: string): void {
  console.error(`[${id}] ${msg}`);
}

// Tulis hanya bila ukuran dalam batas dan self-check lolos; bila tidak,
// lempar agar ladder naik satu tingkat.
function writeChecked(id: string, outPath: string, png: Buffer, rgba: Uint8Array): void {
  if (png.length > MAX_OUTPUT_BYTES) {
    throw new Error(`hasil ${png.length} byte > batas ${MAX_OUTPUT_BYTES}`);
  }
  if (!selfCheck(png, rgba)) {
    throw new Error('self-check gagal: decode ulang tidak sama dengan RGBA asli');
  }
  writeFileSync(outPath, png);
}

function processInstance(id: string): void {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  const outPath = join(outDir, 'image.png');
  mkdirSync(outDir, { recursive: true });

  const inputBytes = readFileSync(inPath);

  // Decode input; gagal decode -> langsung ke rung 4 (salin apa adanya).
  let rgba: Uint8Array;
  try {
    const decoded = decodePng(inputBytes);
    if (decoded.width !== WIDTH || decoded.height !== HEIGHT) {
      throw new Error(`input ${decoded.width}x${decoded.height}, bukan ${WIDTH}x${HEIGHT}`);
    }
    if (decoded.colourType !== 6) {
      throw new Error(`input colour type ${decoded.colourType}, bukan 6`);
    }
    rgba = decoded.rgba;
  } catch (err) {
    copyFileSync(inPath, outPath);
    log(id, `rung=4 salin-input bytes=${inputBytes.length} (decode gagal: ${(err as Error).message})`);
    return;
  }

  // Rung 1 + 2 memakai pemenang screening yang sama.
  let winner: ScreenResult | null = null;
  try {
    const analysis = analyse(rgba, WIDTH, HEIGHT);
    const forms = formsOf(rgba, analysis);
    winner = screen(forms);
    const png = buildPng(winner.form, deflateZlib(winner.data));
    writeChecked(id, outPath, png, rgba);
    log(id, `rung=1 ct=${winner.form.colourType} filter=${winner.choice.kind === 'fixed' ? winner.choice.filter : winner.choice.kind} bytes=${png.length}`);
    return;
  } catch (err) {
    log(id, `rung=1 gagal: ${(err as Error).message}`);
  }

  try {
    if (winner === null) throw new Error('tidak ada pemenang screening untuk rung 2');
    const png = buildPng(winner.form, deflateSync(winner.data, { level: FINAL_LEVEL }));
    writeChecked(id, outPath, png, rgba);
    log(id, `rung=2 ct=${winner.form.colourType} bytes=${png.length}`);
    return;
  } catch (err) {
    log(id, `rung=2 gagal: ${(err as Error).message}`);
  }

  // Rung 3: fixed-paeth RGBA ct 6 + zlib L9 (perilaku baseline, ditulis ulang).
  try {
    const ct6: Form = {
      colourType: 6,
      bpp: 4,
      samples: rgba,
      plte: null,
      trns: null,
      filters: [],
    };
    const filtered = applyFilter(rgba, WIDTH, HEIGHT, 4, { kind: 'fixed', filter: 4 });
    const png = buildPng(ct6, deflateSync(filtered, { level: FINAL_LEVEL }));
    writeChecked(id, outPath, png, rgba);
    log(id, `rung=3 fixed-paeth bytes=${png.length}`);
    return;
  } catch (err) {
    log(id, `rung=3 gagal: ${(err as Error).message}`);
  }

  // Rung 4 (terakhir): salin input stored apa adanya.
  copyFileSync(inPath, outPath);
  log(id, `rung=4 salin-input bytes=${inputBytes.length}`);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  processInstance(id);
}
