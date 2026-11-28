// Div 04 — screening (§3.5 arsitektur).
// Setiap kandidat (bentuk x filter) ditimbang dengan deflateSync level 6
// + overhead chunk PLTE/tRNS; pemenang = byte terkecil, tie -> yang lebih
// dulu (deterministik). Build 1 tanpa brute-force (= scale kit).

import { deflateSync } from 'node:zlib';
import { SCREEN_LEVEL, SCREEN_MEM_LEVEL, WIDTH, HEIGHT } from './constants.ts';
import { applyFilter } from './filter.ts';
import type { FilterChoice } from './filter.ts';
import type { Form } from './forms.ts';

export type ScreenResult = {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  zlibBytes: number;
};

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length)
    + (form.trns === null ? 0 : 12 + form.trns.length);
}

export function screen(forms: Form[]): ScreenResult {
  let best: ScreenResult | null = null;
  for (const form of forms) {
    const overhead = chunkBytes(form);
    for (const choice of form.filters) {
      const data = applyFilter(form.samples, WIDTH, HEIGHT, form.bpp, choice);
      const zlib = deflateSync(data, { level: SCREEN_LEVEL, memLevel: SCREEN_MEM_LEVEL });
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.zlibBytes) {
        best = { form, choice, data, zlibBytes: bytes };
      }
    }
  }
  if (best === null) throw new Error('screen: tidak ada kandidat bentuk');
  return best;
}
