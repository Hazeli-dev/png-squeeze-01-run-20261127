// Div 04 — analyser (§3.2 arsitektur; logika mengikuti scale.mjs: analyse,
// ditulis ulang dengan struktur sendiri).
// SATU pass atas piksel: opaque? grey? warna unik (berhenti di 257)?
// kunci transparan tunggal? Hanya melaporkan fakta — tidak memilih bentuk.

export type Analysis = {
  opaque: boolean;
  grey: boolean;
  // Warna unik sebagai Map kata-32-bit -> jumlah; null bila > 256 warna.
  // Kata dibaca lewat Uint32Array; byte warna SELALU dibaca ulang dari
  // rgba (bukan dari kata) agar tidak bergantung pada endianness.
  colours: Map<number, number> | null;
  // Satu nilai transparan (grey 0-255, atau RGB r<<16|g<<8|b) bila: semua
  // piksel non-opaque adalah alpha 0 dengan nilai itu, dan tidak ada
  // piksel opaque yang memakai nilai itu. Selain itu null.
  transparentKey: number | null;
};

export function analyse(rgba: Uint8Array, width: number, height: number): Analysis {
  const n = width * height;
  // Salinan kata hanya bila byte tidak mulai di batas kata.
  const words = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  const colours = many ? null : counts;

  // Kunci transparan: dua pass terpisah agar syaratnya eksplisit.
  let transparentKey: number | null = null;
  if (!opaque) {
    let key = -1;
    let ok = true;
    for (let d = 0; d < rgba.length; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) { ok = false; break; }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (key === -1) key = v;
      else if (key !== v) { ok = false; break; }
    }
    if (ok && key !== -1) {
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === key) { ok = false; break; }
      }
    }
    if (ok && key !== -1) transparentKey = key;
  }
  return { opaque, grey, colours, transparentKey };
}
