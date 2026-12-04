/**
 * Image-processing worker (off-main-thread pixel ops).
 * Serves heavy per-pixel math that would otherwise freeze the UI on low-end
 * devices (e.g. the 3x3 sharpen convolution in the upscaler).
 *
 * Protocol (main -> worker):
 *   { id: number, op: string, payload: object }
 *   - payload.data is an ArrayBuffer (RGBA, width*height*4) transferred zero-copy.
 *
 * Protocol (worker -> main):
 *   { id, ok: true,  result: ArrayBuffer, width, height }   (result transferred back)
 *   { id, ok: false, error: string }
 *
 * Add new ops in the switch below. Keep each op pure (no DOM).
 */
self.onmessage = function (e) {
  const { id, op, payload } = e.data || {};

  let result;
  try {
    switch (op) {
      case 'sharpen': {
        const { data, width, height } = payload;
        result = sharpen(data, width, height);
        break;
      }
      case 'quantize': {
        const { data, maxColors } = payload;
        result = quantize(data, maxColors);
        break;
      }
      default:
        throw new Error('Unknown op: ' + op);
    }
    // result is an ArrayBuffer; transfer it back zero-copy.
    self.postMessage({ id, ok: true, result, width: payload.width, height: payload.height }, [result]);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};

/**
 * 3x3 convolution sharpen (matches the historical kernel in the upscaler).
 * Border pixels are left untouched; alpha is preserved.
 * @param {ArrayBuffer} buffer RGBA pixel buffer
 * @param {number} width
 * @param {number} height
 * @returns {ArrayBuffer} new RGBA buffer
 */
function sharpen(buffer, width, height) {
  const src = new Uint8ClampedArray(buffer);
  const out = new Uint8ClampedArray(src); // copy: preserves border + alpha
  const w = width, h = height;

  // Unrolled 3x3 kernel [0,-1,0, -1,5,-1, 0,-1,0]
  for (let y = 1; y < h - 1; y++) {
    const rowTop = (y - 1) * w * 4;
    const rowMid = y * w * 4;
    const rowBot = (y + 1) * w * 4;
    for (let x = 1; x < w - 1; x++) {
      const i = x * 4;
      const r = -src[rowTop + i] - src[rowMid + i - 4] + 5 * src[rowMid + i] - src[rowMid + i + 4] - src[rowBot + i];
      const g = -src[rowTop + i + 1] - src[rowMid + i - 3] + 5 * src[rowMid + i + 1] - src[rowMid + i + 5] - src[rowBot + i + 1];
      const b = -src[rowTop + i + 2] - src[rowMid + i - 2] + 5 * src[rowMid + i + 2] - src[rowMid + i + 6] - src[rowBot + i + 2];
      out[rowMid + i] = r < 0 ? 0 : r > 255 ? 255 : r;
      out[rowMid + i + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      out[rowMid + i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
  }

  return out.buffer;
}

/**
 * Kuantisasi palet (median cut) untuk kompresi PNG — canvas.toBlob() tidak
 * punya knob quality buat format lossless, jadi ukuran ditekan lewat jumlah
 * warna. Kanal alpha TIDAK disentuh: transparansi asli tetap utuh.
 * Sinkron dengan implementasi fallback di src/pages/image/compressor.astro.
 * @param {ArrayBuffer} buffer RGBA pixel buffer
 * @param {number} maxColors jumlah warna palet (1..256)
 * @returns {ArrayBuffer} RGBA buffer terkuantisasi
 */
function quantize(buffer, maxColors) {
  const src = new Uint8ClampedArray(buffer);
  const palette = buildPalette(src, maxColors);
  applyPalette(src, palette);
  return src.buffer;
}

/** Median cut: pecah ruang warna jadi `maxColors` kotak, ambil rata-rata tiap kotak. */
function buildPalette(pixels, maxColors) {
  const total = pixels.length / 4;
  const step = Math.max(1, Math.floor(total / 60000)); // sampel ~60k piksel cukup
  const samples = [];
  for (let i = 0; i < total; i += step) {
    const o = i * 4;
    if (pixels[o + 3] === 0) continue; // piksel transparan tak menentukan warna
    samples.push([pixels[o], pixels[o + 1], pixels[o + 2]]);
  }
  if (!samples.length) return [];

  const makeBox = (colors) => {
    const min = [255, 255, 255];
    const max = [0, 0, 0];
    const sum = [0, 0, 0];
    for (let c = 0; c < colors.length; c++) {
      const col = colors[c];
      for (let ch = 0; ch < 3; ch++) {
        if (col[ch] < min[ch]) min[ch] = col[ch];
        if (col[ch] > max[ch]) max[ch] = col[ch];
        sum[ch] += col[ch];
      }
    }
    const range = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const channel = range[0] >= range[1] && range[0] >= range[2] ? 0 : range[1] >= range[2] ? 1 : 2;
    return {
      colors: colors,
      channel: channel,
      range: range[channel],
      avg: [
        Math.round(sum[0] / colors.length),
        Math.round(sum[1] / colors.length),
        Math.round(sum[2] / colors.length),
      ],
    };
  };

  let boxes = [makeBox(samples)];
  while (boxes.length < maxColors) {
    let target = -1;
    let widest = 0;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].colors.length < 2) continue;
      if (boxes[i].range > widest) {
        widest = boxes[i].range;
        target = i;
      }
    }
    if (target === -1) break;
    const box = boxes[target];
    box.colors.sort((a, b) => a[box.channel] - b[box.channel]);
    const mid = box.colors.length >> 1;
    boxes.splice(target, 1, makeBox(box.colors.slice(0, mid)), makeBox(box.colors.slice(mid)));
  }

  const palette = new Array(boxes.length);
  for (let i = 0; i < boxes.length; i++) palette[i] = boxes[i].avg;
  return palette;
}

/** Petakan tiap piksel ke warna palet terdekat (cache 5-5-5, alpha dibiarkan). */
function applyPalette(data, palette) {
  if (!palette.length) return;
  const cache = new Int32Array(1 << 15).fill(-1);

  for (let o = 0; o < data.length; o += 4) {
    if (data[o + 3] === 0) {
      // Transparan penuh: nolkan RGB biar tepi bersih & file lebih kecil.
      data[o] = 0;
      data[o + 1] = 0;
      data[o + 2] = 0;
      continue;
    }

    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = cache[key];

    if (idx === -1) {
      let bestD = Infinity;
      for (let i = 0; i < palette.length; i++) {
        const c = palette[i];
        const dr = r - c[0];
        const dg = g - c[1];
        const db = b - c[2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestD = d;
          idx = i;
        }
      }
      cache[key] = idx;
    }

    const c = palette[idx];
    data[o] = c[0];
    data[o + 1] = c[1];
    data[o + 2] = c[2];
  }
}
