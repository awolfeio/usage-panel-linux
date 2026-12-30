import zlib from 'node:zlib';

export enum GaugeTone {
  Calm = 'Calm',
  Warn = 'Warn',
  Alert = 'Alert',
  Idle = 'Idle',
}

const SAMPLES = 4;
const TAU = Math.PI * 2;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const combined = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, combined, crc]);
}

/**
 * Draws the tray icon: one thick ring whose sweep is the highest usage across services,
 * starting at 12 o'clock and running clockwise with round caps. Rendered directly at the
 * tray's pixel size (e.g. 22/24/32) with 4×4 supersampling.
 */
export const TrayGauge = {
  toneFor(worstPercent: number | null | undefined): GaugeTone {
    if (worstPercent === null || worstPercent === undefined) {
      return GaugeTone.Idle;
    }
    if (worstPercent >= 95) {
      return GaugeTone.Alert;
    }
    if (worstPercent >= 80) {
      return GaugeTone.Warn;
    }
    return GaugeTone.Calm;
  },

  /** Renders size×size pixels as straight-alpha RGBA, top row first. */
  renderRgba(size: number, percent: number, tone: GaugeTone): Uint8Array {
    const center = size / 2.0;
    const radius = size * 0.335;
    const half = size * 0.115;
    let sweep = tone === GaugeTone.Idle ? 0 : (Math.min(100, Math.max(0, percent)) / 100) * TAU;
    if (sweep > 0) {
      sweep = Math.max(sweep, 0.06 * TAU);
    }

    const fill =
      tone === GaugeTone.Alert
        ? { r: 0xe5, g: 0x48, b: 0x4d }
        : tone === GaugeTone.Warn
          ? { r: 0xf5, g: 0xa6, b: 0x23 }
          : { r: 0x1f, g: 0xc0, b: 0x93 };

    const track = { r: 0x8a, g: 0x8a, b: 0x8a, a: tone === GaugeTone.Idle ? 0.85 : 0.45 };
    const endX = center + radius * Math.sin(sweep);
    const endY = center - radius * Math.cos(sweep);
    const dotRadius = size * 0.13;

    const pixels = new Uint8Array(size * size * 4);
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        let a = 0;
        let r = 0;
        let g = 0;
        let b = 0;

        for (let sy = 0; sy < SAMPLES; sy++) {
          for (let sx = 0; sx < SAMPLES; sx++) {
            const x = px + (sx + 0.5) / SAMPLES;
            const y = py + (sy + 0.5) / SAMPLES;
            const dx = x - center;
            const dy = y - center;
            const distance = Math.hypot(dx, dy);

            let onArc = false;
            if (sweep > 0) {
              let angle = Math.atan2(dx, -dy);
              if (angle < 0) {
                angle += TAU;
              }
              onArc =
                (Math.abs(distance - radius) <= half && angle <= sweep) ||
                Math.hypot(x - center, y - (center - radius)) <= half ||
                Math.hypot(x - endX, y - endY) <= half;
            }

            if (onArc) {
              a += 1;
              r += fill.r;
              g += fill.g;
              b += fill.b;
            } else if (
              Math.abs(distance - radius) <= half ||
              (tone === GaugeTone.Idle && distance <= dotRadius)
            ) {
              a += track.a;
              r += track.r * track.a;
              g += track.g * track.a;
              b += track.b * track.a;
            }
          }
        }

        if (a <= 0) {
          continue;
        }

        const i = (py * size + px) * 4;
        pixels[i] = Math.round(r / a);
        pixels[i + 1] = Math.round(g / a);
        pixels[i + 2] = Math.round(b / a);
        pixels[i + 3] = Math.round((255 * a) / (SAMPLES * SAMPLES));
      }
    }

    return pixels;
  },

  /** Encodes the rendered gauge as a PNG Buffer suitable for Electron nativeImage.createFromBuffer. */
  renderPng(size: number, percent: number, tone: GaugeTone): Buffer {
    const rgba = TrayGauge.renderRgba(size, percent, tone);
    const stride = size * 4;
    const raw = Buffer.alloc((stride + 1) * size);
    for (let y = 0; y < size; y++) {
      raw[y * (stride + 1)] = 0; // filter type 0 (None)
      raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace

    const idat = zlib.deflateSync(raw);
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return Buffer.concat([
      sig,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', idat),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  },
};
