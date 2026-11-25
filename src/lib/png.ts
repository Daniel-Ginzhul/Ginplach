import zlib from 'zlib';

// Minimal PNG encoder used to draw the app icon in each bank's colours (no image libraries needed).

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function hex(h: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

/**
 * Draws a coin: background square in `paper`, a filled disc in `primary` with an inner ring.
 * The mark sits inside the central 80% so Android's maskable crop never clips it.
 */
export function iconPng(size: number, primary: string, paper: string, ink: string): Buffer {
  const bg = hex(paper);
  const fg = hex(primary);
  const ring = hex(ink);
  const ss = 4; // supersampling for smooth edges
  const cx = size / 2;
  const r1 = size * 0.3; // coin
  const r2 = size * 0.215; // inner ring outer edge
  const r3 = size * 0.19; // inner ring inner edge
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let acc = [0, 0, 0];
      for (let sy = 0; sy < ss; sy++)
        for (let sx = 0; sx < ss; sx++) {
          const px = x + (sx + 0.5) / ss - cx;
          const py = y + (sy + 0.5) / ss - cx;
          const d = Math.sqrt(px * px + py * py);
          let c = bg;
          if (d <= r1) c = d <= r2 && d >= r3 ? mix(fg, ring, 0.35) : fg;
          acc = [acc[0] + c[0], acc[1] + c[1], acc[2] + c[2]];
        }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = acc[0] / (ss * ss);
      raw[o + 1] = acc[1] / (ss * ss);
      raw[o + 2] = acc[2] / (ss * ss);
      raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function mix(a: number[], b: number[], t: number): [number, number, number] {
  return [0, 1, 2].map((i) => Math.round(a[i] * (1 - t) + b[i] * t)) as [number, number, number];
}
