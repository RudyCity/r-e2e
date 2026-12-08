// PNG decode, diff, and encode for visual regression. Chrome screenshots are
// 8-bit, non-interlaced, truecolour with or without alpha; the encoder writes a
// plain RGBA image so the diff artefact opens anywhere.

import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

export function decodePng(buffer) {
  if (!buffer.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`unsupported PNG: depth ${bitDepth}, interlace ${interlace}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 0;
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
  const previous = Buffer.alloc(stride);
  let position = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[position];
    position += 1;
    const line = Buffer.from(raw.subarray(position, position + stride));
    position += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value = (value + left) & 0xff;
      else if (filter === 2) value = (value + up) & 0xff;
      else if (filter === 3) value = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        value = (value + predictor) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
      line[x] = value;
    }
    for (let x = 0; x < width; x += 1) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      if (channels >= 3) {
        out[target] = line[source];
        out[target + 1] = line[source + 1];
        out[target + 2] = line[source + 2];
        out[target + 3] = channels === 4 ? line[source + 3] : 255;
      } else {
        out[target] = line[source];
        out[target + 1] = line[source];
        out[target + 2] = line[source];
        out[target + 3] = channels === 2 ? line[source + 1] : 255;
      }
    }
    line.copy(previous);
  }
  return { width, height, data: out };
}

export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function inMasks(x, y, masks) {
  for (const mask of masks) {
    if (x >= mask.x && x < mask.x + mask.w && y >= mask.y && y < mask.y + mask.h) return true;
  }
  return false;
}

/**
 * Rectangles that changed between two captures of the same page moments apart.
 * They are the live regions (clock, counters, fresh rows); masking them keeps
 * the baseline comparison about layout instead of data.
 */
export function changedTiles(before, after, { tolerance = 12, tile = 40, minChanged = 6 } = {}) {
  const width = Math.min(before.width, after.width);
  const height = Math.min(before.height, after.height);
  const rects = [];
  for (let top = 0; top < height; top += tile) {
    for (let left = 0; left < width; left += tile) {
      let changed = 0;
      const bottom = Math.min(top + tile, height);
      const right = Math.min(left + tile, width);
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          const a = (y * before.width + x) * 4;
          const b = (y * after.width + x) * 4;
          const delta = Math.max(
            Math.abs(before.data[a] - after.data[b]),
            Math.abs(before.data[a + 1] - after.data[b + 1]),
            Math.abs(before.data[a + 2] - after.data[b + 2]),
          );
          if (delta > tolerance) changed += 1;
        }
      }
      if (changed >= minChanged) rects.push({ x: left, y: top, w: right - left, h: bottom - top });
    }
  }
  return rects;
}

/**
 * Compare two decoded images. maskRects are page rectangles (CSS pixels) that
 * hold live data (clocks, counters); they are ignored and drawn as a neutral
 * band in the diff image.
 */
export function diffPng(before, after, { tolerance = 12, maskRects = [] } = {}) {
  const width = Math.min(before.width, after.width);
  const height = Math.min(before.height, after.height);
  const diff = Buffer.alloc(width * height * 4);
  let changed = 0;
  let total = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = (y * before.width + x) * 4;
      const b = (y * after.width + x) * 4;
      const target = (y * width + x) * 4;
      const masked = inMasks(x, y, maskRects);
      const delta = Math.max(
        Math.abs(before.data[a] - after.data[b]),
        Math.abs(before.data[a + 1] - after.data[b + 1]),
        Math.abs(before.data[a + 2] - after.data[b + 2]),
      );
      if (masked) {
        diff[target] = 200;
        diff[target + 1] = 200;
        diff[target + 2] = 200;
        diff[target + 3] = 255;
        continue;
      }
      total += 1;
      if (delta > tolerance) {
        changed += 1;
        diff[target] = 220;
        diff[target + 1] = 40;
        diff[target + 2] = 40;
        diff[target + 3] = 255;
      } else {
        const grey = Math.round((after.data[b] + after.data[b + 1] + after.data[b + 2]) / 3);
        diff[target] = grey;
        diff[target + 1] = grey;
        diff[target + 2] = grey;
        diff[target + 3] = 255;
      }
    }
  }
  return {
    width,
    height,
    changed,
    total,
    percent: total === 0 ? 0 : (changed / total) * 100,
    diff: { width, height, data: diff },
  };
}
