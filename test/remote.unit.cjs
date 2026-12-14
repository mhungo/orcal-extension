'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');

// ============================================================================
// Independent ISO/IEC 18004 QR Code SVG Decoder (Versions 1-20, Level M)
// Zero dependency on src/qr.ts; independently verifies SVG geometry, quiet
// zone, finder/separator/timing/dark/alignment patterns, BCH(15,5) format
// info, Golay(18,6) version info, mask removal, Group 1 & Group 2 block
// de-interleaving, GF(256) Reed-Solomon syndromes, and Byte-mode UTF-8 bytes.
// ============================================================================

const QR_ALIGNMENT_CENTERS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
  16: [6, 26, 50, 74],
  17: [6, 30, 54, 78],
  18: [6, 30, 56, 82],
  19: [6, 30, 58, 86],
  20: [6, 34, 62, 90]
};

// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] for Level M
const QR_M_BLOCKS = {
  1: [26, 10, 1, 16, 0, 0],
  2: [44, 16, 1, 28, 0, 0],
  3: [70, 26, 1, 44, 0, 0],
  4: [100, 18, 2, 32, 0, 0],
  5: [134, 24, 2, 43, 0, 0],
  6: [172, 16, 4, 27, 0, 0],
  7: [196, 18, 4, 31, 0, 0],
  8: [242, 22, 2, 38, 2, 39],
  9: [292, 22, 3, 36, 2, 37],
  10: [346, 26, 4, 43, 1, 44],
  11: [404, 30, 1, 50, 4, 51],
  12: [466, 22, 6, 36, 2, 37],
  13: [532, 22, 8, 37, 1, 38],
  14: [581, 24, 4, 40, 5, 41],
  15: [655, 24, 5, 41, 5, 42],
  16: [733, 28, 7, 45, 3, 46],
  17: [815, 28, 10, 46, 1, 47],
  18: [901, 26, 9, 43, 4, 44],
  19: [991, 26, 3, 44, 11, 45],
  20: [1085, 26, 3, 41, 13, 42]
};

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function polyRemainder(dividend, generator, degree) {
  let rem = dividend;
  for (let i = 17; i >= degree; i--) {
    if ((rem >>> i) & 1) {
      rem ^= generator << (i - degree);
    }
  }
  return rem;
}

function parseAttributes(tagText) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(tagText)) !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? '';
  }
  return attrs;
}

function isWhiteFill(fill) {
  if (!fill) return false;
  const f = fill.trim().toLowerCase();
  return f === '#fff' || f === '#ffffff' || f === 'white' || f === 'rgb(255,255,255)' || f === 'rgb(255, 255, 255)';
}

function parsePathSubpathRects(d) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  const rects = [];
  let idx = 0;
  let cmd = '';
  let curX = 0;
  let curY = 0;
  let subX = 0;
  let subY = 0;
  let vertices = [];

  const flushSubpath = () => {
    if (vertices.length >= 3) {
      const xs = vertices.map((v) => v[0]);
      const ys = vertices.map((v) => v[1]);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      if (maxX > minX && maxY > minY) {
        const allAxisAligned = vertices.every(([x, y], i) => {
          const [nx, ny] = vertices[(i + 1) % vertices.length];
          return Math.abs(x - nx) < 1e-6 || Math.abs(y - ny) < 1e-6;
        });
        assert.ok(allAxisAligned, 'QR SVG path subpath must be axis-aligned');
        if (new Set(xs).size === 2 && new Set(ys).size === 2) {
          rects.push({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
        } else {
          // General orthogonal polygon: scanline decompose across unique Y bands
          const sortedY = [...new Set(ys)].sort((a, b) => a - b);
          for (let yi = 0; yi < sortedY.length - 1; yi++) {
            const y0 = sortedY[yi];
            const y1 = sortedY[yi + 1];
            const midY = (y0 + y1) / 2;
            const crossings = [];
            for (let vi = 0; vi < vertices.length; vi++) {
              const [x1, py1] = vertices[vi];
              const [x2, py2] = vertices[(vi + 1) % vertices.length];
              if (Math.abs(x1 - x2) < 1e-6 && ((py1 <= midY && py2 > midY) || (py2 <= midY && py1 > midY))) {
                crossings.push(x1);
              }
            }
            crossings.sort((a, b) => a - b);
            for (let ci = 0; ci + 1 < crossings.length; ci += 2) {
              if (crossings[ci + 1] > crossings[ci]) {
                rects.push({ x: crossings[ci], y: y0, w: crossings[ci + 1] - crossings[ci], h: y1 - y0 });
              }
            }
          }
        }
      }
    }
    vertices = [];
  };

  const nextNum = () => {
    assert.ok(idx < tokens.length && !/^[a-zA-Z]$/.test(tokens[idx]), `Expected number in SVG path at token ${idx}`);
    return Number(tokens[idx++]);
  };

  while (idx < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[idx])) {
      cmd = tokens[idx++];
      if (cmd === 'Z' || cmd === 'z') {
        flushSubpath();
        curX = subX;
        curY = subY;
        continue;
      }
    }
    switch (cmd) {
      case 'M':
        flushSubpath();
        curX = nextNum();
        curY = nextNum();
        subX = curX;
        subY = curY;
        vertices.push([curX, curY]);
        cmd = 'L';
        break;
      case 'm':
        flushSubpath();
        curX += nextNum();
        curY += nextNum();
        subX = curX;
        subY = curY;
        vertices.push([curX, curY]);
        cmd = 'l';
        break;
      case 'L':
        curX = nextNum();
        curY = nextNum();
        vertices.push([curX, curY]);
        break;
      case 'l':
        curX += nextNum();
        curY += nextNum();
        vertices.push([curX, curY]);
        break;
      case 'H':
        curX = nextNum();
        vertices.push([curX, curY]);
        break;
      case 'h':
        curX += nextNum();
        vertices.push([curX, curY]);
        break;
      case 'V':
        curY = nextNum();
        vertices.push([curX, curY]);
        break;
      case 'v':
        curY += nextNum();
        vertices.push([curX, curY]);
        break;
      default:
        assert.fail(`Unsupported SVG path command in QR SVG: ${cmd}`);
    }
  }
  flushSubpath();
  return rects;
}

function gcdInt(a, b) {
  a = Math.abs(Math.round(a));
  b = Math.abs(Math.round(b));
  while (b !== 0) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

function extractMatrixFromQrSvg(svg) {
  const svgMatch = svg.match(/<svg\b([^>]*)>/i);
  assert.ok(svgMatch, 'QR SVG must contain root <svg> element');
  const svgAttrs = parseAttributes(svgMatch[1]);
  let vbX = 0;
  let vbY = 0;
  let vbW;
  let vbH;
  if (svgAttrs.viewBox) {
    const parts = svgAttrs.viewBox.trim().split(/[\s,]+/).map(Number);
    assert.equal(parts.length, 4, 'SVG viewBox must have 4 numbers');
    [vbX, vbY, vbW, vbH] = parts;
  } else {
    vbW = parseFloat(svgAttrs.width);
    vbH = parseFloat(svgAttrs.height);
  }
  assert.ok(Number.isFinite(vbW) && Number.isFinite(vbH) && vbW > 0 && vbW === vbH, 'QR SVG must have square positive dimensions');

  let hasWhiteBg = false;
  const darkRects = [];
  const rootFill = svgAttrs.fill;

  const rectMatches = svg.matchAll(/<rect\b([^>]*)\/?>/gi);
  for (const match of rectMatches) {
    const attrs = parseAttributes(match[1]);
    const x = Number(attrs.x ?? 0);
    const y = Number(attrs.y ?? 0);
    const w = attrs.width === '100%' ? vbW : Number(attrs.width);
    const h = attrs.height === '100%' ? vbH : Number(attrs.height);
    const fill = attrs.fill ?? rootFill;
    if (isWhiteFill(fill)) {
      if (x <= vbX && y <= vbY && w >= vbW && h >= vbH) {
        hasWhiteBg = true;
      }
      continue;
    }
    if (fill === 'none') continue;
    assert.ok(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0, 'Dark <rect> must have positive width/height');
    darkRects.push({ x: x - vbX, y: y - vbY, w, h });
  }

  const pathMatches = svg.matchAll(/<path\b([^>]*)\/?>/gi);
  for (const match of pathMatches) {
    const attrs = parseAttributes(match[1]);
    const fill = attrs.fill ?? rootFill;
    if (isWhiteFill(fill) || fill === 'none') continue;
    assert.ok(attrs.d, 'Dark <path> must have a d attribute');
    for (const r of parsePathSubpathRects(attrs.d)) {
      darkRects.push({ x: r.x - vbX, y: r.y - vbY, w: r.w, h: r.h });
    }
  }

  assert.ok(hasWhiteBg, 'QR SVG must render a full-bleed white background for quiet zone contrast');
  assert.ok(darkRects.length > 0, 'QR SVG must contain dark modules');

  // Scale coordinates to integers (millipixels) to compute exact GCD moduleSize
  const scale = 1000;
  let unit = Math.round(vbW * scale);
  for (const r of darkRects) {
    unit = gcdInt(unit, r.x * scale);
    unit = gcdInt(unit, r.y * scale);
    unit = gcdInt(unit, r.w * scale);
    unit = gcdInt(unit, r.h * scale);
  }
  const moduleSize = unit / scale;
  assert.ok(moduleSize > 0, 'Failed to infer positive QR module size');

  const totalCols = Math.round(vbW / moduleSize);
  const grid = Array.from({ length: totalCols }, () => Array(totalCols).fill(false));
  for (const r of darkRects) {
    const c0 = Math.round(r.x / moduleSize);
    const r0 = Math.round(r.y / moduleSize);
    const cw = Math.round(r.w / moduleSize);
    const ch = Math.round(r.h / moduleSize);
    for (let rr = r0; rr < r0 + ch; rr++) {
      for (let cc = c0; cc < c0 + cw; cc++) {
        assert.ok(rr >= 0 && rr < totalCols && cc >= 0 && cc < totalCols, 'Dark module outside viewBox');
        grid[rr][cc] = true;
      }
    }
  }

  let minR = totalCols;
  let maxR = -1;
  let minC = totalCols;
  let maxC = -1;
  for (let r = 0; r < totalCols; r++) {
    for (let c = 0; c < totalCols; c++) {
      if (grid[r][c]) {
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (c < minC) minC = c;
        if (c > maxC) maxC = c;
      }
    }
  }

  const size = maxC - minC + 1;
  assert.equal(maxR - minR + 1, size, 'QR symbol bounding box must be square');
  assert.equal(minC, minR, 'QR quiet zone margin must match on top and left');
  assert.equal(totalCols - 1 - maxC, minC, 'QR quiet zone margin must match on left and right');
  assert.equal(totalCols - 1 - maxR, minR, 'QR quiet zone margin must match on top and bottom');
  const margin = minC;
  assert.ok(margin >= 4, `QR quiet zone must be >= 4 modules (got ${margin})`);

  const modules = Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => grid[margin + r][margin + c])
  );

  return { modules, size, margin, moduleSize };
}

function decodeQrMatrix(modules) {
  const size = modules.length;
  assert.ok(size >= 21 && (size - 17) % 4 === 0, `Invalid QR matrix size ${size}`);
  const version = (size - 17) / 4;
  assert.ok(version >= 1 && version <= 20, `Expected QR version 1..20, got ${version}`);

  const isFunc = Array.from({ length: size }, () => Array(size).fill(false));
  const markFunc = (r, c) => { isFunc[r][c] = true; };

  // 1. Verify 3 finder patterns (7x7) and 1-module white separators
  const verifyFinder = (r0, c0) => {
    for (let dr = 0; dr < 7; dr++) {
      for (let dc = 0; dc < 7; dc++) {
        const ring = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const expected = ring === 3 || ring <= 1;
        assert.equal(modules[r0 + dr][c0 + dc], expected, `Finder mismatch at (${r0 + dr},${c0 + dc})`);
        markFunc(r0 + dr, c0 + dc);
      }
    }
  };
  verifyFinder(0, 0);
  verifyFinder(0, size - 7);
  verifyFinder(size - 7, 0);

  for (let i = 0; i < 8; i++) {
    // Top-left separator
    assert.equal(modules[7][i], false, `Top-left separator (7,${i})`);
    assert.equal(modules[i][7], false, `Top-left separator (${i},7)`);
    markFunc(7, i);
    markFunc(i, 7);
    // Top-right separator
    assert.equal(modules[7][size - 8 + i], false, `Top-right separator (7,${size - 8 + i})`);
    assert.equal(modules[i][size - 8], false, `Top-right separator (${i},${size - 8})`);
    markFunc(7, size - 8 + i);
    markFunc(i, size - 8);
    // Bottom-left separator
    assert.equal(modules[size - 8][i], false, `Bottom-left separator (${size - 8},${i})`);
    assert.equal(modules[size - 8 + i][7], false, `Bottom-left separator (${size - 8 + i},7)`);
    markFunc(size - 8, i);
    markFunc(size - 8 + i, 7);
  }

  // 2. Dark module at (4*version + 9, 8)
  assert.equal(modules[4 * version + 9][8], true, 'Dark module must be set');
  markFunc(4 * version + 9, 8);

  // 3. Timing patterns on row 6 and col 6
  for (let i = 8; i < size - 8; i++) {
    const expected = i % 2 === 0;
    assert.equal(modules[6][i], expected, `Horizontal timing mismatch at (6,${i})`);
    assert.equal(modules[i][6], expected, `Vertical timing mismatch at (${i},6)`);
    markFunc(6, i);
    markFunc(i, 6);
  }

  // 4. Alignment patterns (Versions 2-20)
  const centers = QR_ALIGNMENT_CENTERS[version];
  for (const cy of centers) {
    for (const cx of centers) {
      if ((cy === 6 && cx === 6) ||
          (cy === 6 && cx === centers.at(-1)) ||
          (cy === centers.at(-1) && cx === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          const expected = dist === 2 || dist === 0;
          assert.equal(modules[cy + dr][cx + dc], expected, `Alignment mismatch at (${cy + dr},${cx + dc})`);
          markFunc(cy + dr, cx + dc);
        }
      }
    }
  }

  // 5. Format information (BCH(15,5), masked with 0x5412)
  const copy1Coords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  const copy2Coords = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]
  ];
  let fmt1 = 0;
  let fmt2 = 0;
  for (let i = 0; i < 15; i++) {
    const [r1, c1] = copy1Coords[i];
    const [r2, c2] = copy2Coords[i];
    fmt1 = (fmt1 << 1) | (modules[r1][c1] ? 1 : 0);
    fmt2 = (fmt2 << 1) | (modules[r2][c2] ? 1 : 0);
    markFunc(r1, c1);
    markFunc(r2, c2);
  }
  assert.equal(fmt1, fmt2, 'Format info copies 1 and 2 must match');
  const formatBits = fmt1 ^ 0x5412;
  assert.equal(polyRemainder(formatBits, 0x537, 10), 0, 'Format info must satisfy BCH(15,5) parity');
  const ecIndicator = (formatBits >> 13) & 0x3;
  assert.equal(ecIndicator, 0, 'Expected Error Correction Level M (bits 00)');
  const maskPattern = (formatBits >> 10) & 0x7;

  // 6. Version information (Versions 7-20, Golay(18,6))
  if (version >= 7) {
    let verTR = 0;
    let verBL = 0;
    for (let i = 0; i < 18; i++) {
      const rTR = Math.floor(i / 3);
      const cTR = size - 11 + (i % 3);
      if (modules[rTR][cTR]) verTR |= (1 << i);
      markFunc(rTR, cTR);

      const cBL = Math.floor(i / 3);
      const rBL = size - 11 + (i % 3);
      if (modules[rBL][cBL]) verBL |= (1 << i);
      markFunc(rBL, cBL);
    }
    assert.equal(verTR, verBL, 'Version info top-right and bottom-left blocks must match');
    assert.equal(polyRemainder(verTR, 0x1f25, 12), 0, 'Version info must satisfy Golay(18,6) parity');
    assert.equal(verTR >>> 12, version, 'Encoded version info must match matrix dimensions');
  }

  // 7. Unmask & zigzag read data+EC codewords
  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ];
  const maskFn = maskFns[maskPattern];

  const bits = [];
  let col = size - 1;
  let upward = true;
  while (col > 0) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (!isFunc[row][c]) {
          const val = modules[row][c] ? 1 : 0;
          bits.push(val ^ (maskFn(row, c) ? 1 : 0));
        }
      }
    }
    col -= 2;
    upward = !upward;
  }

  const [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = QR_M_BLOCKS[version];
  const codewords = [];
  for (let i = 0; i < totalCodewords; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | bits[i * 8 + b];
    }
    codewords.push(byte);
  }
  for (let r = totalCodewords * 8; r < bits.length; r++) {
    assert.equal(bits[r], 0, 'Remainder bits must be 0');
  }

  // 8. De-interleave Group 1 and Group 2 data + EC blocks
  const blocks = [];
  for (let i = 0; i < g1Blocks; i++) blocks.push({ data: Array(g1Data), ec: Array(ecPerBlock) });
  for (let i = 0; i < g2Blocks; i++) blocks.push({ data: Array(g2Data), ec: Array(ecPerBlock) });

  const maxDataLen = Math.max(g1Data, g2Data);
  let pos = 0;
  for (let colIdx = 0; colIdx < maxDataLen; colIdx++) {
    for (const blk of blocks) {
      if (colIdx < blk.data.length) blk.data[colIdx] = codewords[pos++];
    }
  }
  for (let colIdx = 0; colIdx < ecPerBlock; colIdx++) {
    for (const blk of blocks) {
      blk.ec[colIdx] = codewords[pos++];
    }
  }
  assert.equal(pos, totalCodewords, 'De-interleaved codeword count must match total');

  // 9. Verify GF(256) Reed-Solomon syndromes S_j = P(alpha^j) === 0 for every block
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const fullBlock = [...blocks[bIdx].data, ...blocks[bIdx].ec];
    for (let j = 0; j < ecPerBlock; j++) {
      const root = GF_EXP[j];
      let syndrome = 0;
      for (const coeff of fullBlock) {
        syndrome = gfMul(syndrome, root) ^ coeff;
      }
      assert.equal(syndrome, 0, `Reed-Solomon syndrome S_${j} non-zero in block ${bIdx} (v${version})`);
    }
  }

  // 10. Decode Byte-mode payload and verify padding codewords
  const dataBits = [];
  for (const blk of blocks) {
    for (const byte of blk.data) {
      for (let b = 7; b >= 0; b--) dataBits.push((byte >> b) & 1);
    }
  }
  let bitPos = 0;
  const readBits = (n) => {
    assert.ok(bitPos + n <= dataBits.length, 'Unexpected end of QR data stream');
    let val = 0;
    for (let i = 0; i < n; i++) val = (val << 1) | dataBits[bitPos++];
    return val;
  };

  const mode = readBits(4);
  assert.equal(mode, 0b0100, `Expected Byte mode (0100), got ${mode.toString(2)}`);
  const countBits = version <= 9 ? 8 : 16;
  const byteCount = readBits(countBits);
  const rawBytes = Buffer.alloc(byteCount);
  for (let i = 0; i < byteCount; i++) {
    rawBytes[i] = readBits(8);
  }

  // Verify terminator (up to 4 zero bits) and alternating 0xEC / 0x11 padding
  const termLen = Math.min(4, dataBits.length - bitPos);
  assert.equal(readBits(termLen), 0, 'QR terminator bits must be 0');
  const alignPad = (8 - (bitPos % 8)) % 8;
  assert.equal(readBits(alignPad), 0, 'QR byte-alignment zero-padding must be 0');
  let padIdx = 0;
  while (bitPos < dataBits.length) {
    const expectedPad = padIdx % 2 === 0 ? 0xec : 0x11;
    assert.equal(readBits(8), expectedPad, 'Invalid QR padding codeword');
    padIdx++;
  }

  return {
    version,
    size,
    mask: maskPattern,
    ecLevel: 'M',
    payload: rawBytes.toString('utf8'),
    rawBytes
  };
}

function decodeQrSvg(svg) {
  const { modules, size, margin, moduleSize } = extractMatrixFromQrSvg(svg);
  const decoded = decodeQrMatrix(modules);
  return { ...decoded, size, margin, moduleSize };
}

// ============================================================================
// Minimal Test Harness
// ============================================================================

const suites = [];
function test(name, fn) {
  suites.push({ name, fn });
}

function makeFakeChildProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  proc.killSignals = [];
  proc.kill = (sig = 'SIGTERM') => {
    proc.killed = true;
    proc.killSignals.push(sig);
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      setImmediate(() => proc.emit('exit', null, typeof sig === 'string' ? sig : 'SIGTERM'));
    }
    return true;
  };
  return proc;
}

function rawHttpRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

function openSse(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const events = [];
      let buffer = '';
      let currentEvent = 'message';
      let currentData = [];

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          if (line === '') {
            if (currentData.length > 0) {
              events.push({ event: currentEvent, data: currentData.join('\n') });
              currentEvent = 'message';
              currentData = [];
            }
          } else if (line.startsWith(':')) {
            // SSE comment/keepalive
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            currentData.push(line.slice(5).trimStart());
          }
        }
      });

      resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        events,
        res,
        req,
        waitForEvent: async (predicate, timeoutMs = 2000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const found = events.find(predicate);
            if (found) return found;
            await delay(15);
          }
          assert.fail(`Timed out waiting for SSE event (saw ${JSON.stringify(events)})`);
        },
        waitForClose: (timeoutMs = 2000) => new Promise((resClose, rejClose) => {
          if (res.destroyed || res.complete) return resClose(true);
          const t = setTimeout(() => rejClose(new Error('Timed out waiting for SSE disconnect')), timeoutMs);
          const done = () => { clearTimeout(t); resClose(true); };
          res.once('close', done);
          res.once('end', done);
        }),
        close: () => {
          req.destroy();
          res.destroy();
        }
      });
    });
    req.on('error', reject);
  });
}

// ============================================================================
// Suite 1: Independent QR Decoder Self-Check & src/qr.ts (out/qr.js)
// ============================================================================

test('QR encoder & independent ISO/IEC 18004 SVG decoder: LAN, Remote v10+, v14-M, v20-M, UTF-8 & overflow', () => {
  const { encodeQrMatrix, renderQrSvg } = require('../out/qr.js');

  const urls = [
    {
      label: 'short LAN URL (v1-v9, 8-bit count)',
      url: 'http://192.168.1.42:54321/?token=abcDEF1234567890_-xyz7890123456',
      minVersion: 1,
      maxVersion: 9
    },
    {
      label: 'medium URL (v7+ Golay version info)',
      url: 'https://orcal-medium-subdomain.example.com/workspace/project/viewer?token=0123456789abcdef0123456789abcdef&mode=remote&view=all',
      minVersion: 7,
      maxVersion: 12
    },
    {
      label: 'long Remote tunnel URL (v10+, 16-bit count + Group 1/2 RS)',
      url: 'https://very-long-cloudflare-quick-tunnel-example-host.trycloudflare.com/subpath/orcal/remote/connect?token=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef&workspace=feature-remote-connection&device=iphone-16-pro&readonly=1&extra=0123456789abcdef0123456789abcdef0123456789abcdef',
      minVersion: 10,
      maxVersion: 20
    },
    {
      label: 'UTF-8 multi-byte URL',
      url: 'http://10.0.0.15:8080/?project=d%E1%BB%8Bch%20v%E1%BB%A5&label=dịch-vụ&token=tok_utf8_1234567890',
      minVersion: 1,
      maxVersion: 20
    },
    {
      label: 'max v20-M capacity (666 UTF-8 bytes)',
      url: 'https://example.com/?t=' + 'a'.repeat(666 - 'https://example.com/?t='.length),
      minVersion: 20,
      maxVersion: 20
    }
  ];

  for (const { label, url, minVersion, maxVersion } of urls) {
    const matrix = encodeQrMatrix(url);
    assert.equal(matrix.modules.length, matrix.size, `${label}: square matrix`);
    assert.ok(matrix.modules.every((row) => row.length === matrix.size), `${label}: uniform row width`);
    const svg = renderQrSvg(url, { margin: 4, moduleSize: 5 });
    assert.ok(svg.includes('<svg') && svg.includes('</svg>'), `${label}: valid SVG wrapper`);
    assert.ok(svg.includes('#ffffff') && svg.includes('#000000'), `${label}: high-contrast colors`);

    const decoded = decodeQrSvg(svg);
    assert.equal(decoded.payload, url, `${label}: independent decoder recovered exact URL`);
    assert.equal(decoded.margin, 4, `${label}: quiet zone preserved`);
    assert.equal(decoded.moduleSize, 5, `${label}: moduleSize preserved`);
    assert.equal(decoded.size, matrix.size, `${label}: SVG matrix size matches encodeQrMatrix`);
    assert.ok(decoded.version >= minVersion && decoded.version <= maxVersion,
      `${label}: version ${decoded.version} within [${minVersion}, ${maxVersion}]`);
  }

  // >666 UTF-8 bytes must throw cleanly (both ASCII and multi-byte UTF-8)
  const overAscii = 'https://example.com/?t=' + 'x'.repeat(667 - 'https://example.com/?t='.length);
  assert.equal(Buffer.byteLength(overAscii, 'utf8'), 667);
  assert.throws(() => encodeQrMatrix(overAscii), /666|capacity|too long|exceeds/i);
  assert.throws(() => renderQrSvg(overAscii), /666|capacity|too long|exceeds/i);

  // 350 2-byte UTF-8 chars = 700 bytes (>666 bytes despite .length === 350)
  const overUtf8 = 'é'.repeat(334);
  assert.equal(overUtf8.length, 334);
  assert.equal(Buffer.byteLength(overUtf8, 'utf8'), 668);
  assert.throws(() => encodeQrMatrix(overUtf8));
});

// ============================================================================
// Suite 2: src/terminalOutput.ts (out/terminalOutput.js)
// ============================================================================

test('TerminalOutputTracker: ANSI/OSC stripping, \\r overwrite, 500-line & 200k-char FIFO, >200k tail, seq, pending bind & deleteSession', () => {
  const { TerminalOutputTracker } = require('../out/terminalOutput.js');
  const tracker = new TerminalOutputTracker();
  const projectId = 'file:///repo/front';

  const events = [];
  const sub = tracker.onOutput((ev) => events.push(ev));

  // ANSI CSI, OSC, 2-byte ESC, C0 control chars, CRLF
  const rawAnsi = '\x1b]0;zsh\x07\x1b[32mok\x1b[0m\x08\x00\tcol\r\n\x1b[1;31merr\x1b[0m\x1b]8;;https://ex.com\x1b\\link\x1b]8;;\x1b\\\n';
  const e1 = tracker.appendOutput('s1', projectId, rawAnsi);
  const state1 = tracker.getOutput('s1');
  assert.deepEqual(state1.lines, ['ok\tcol', 'errlink']);
  assert.equal(state1.seq, 1);
  assert.equal(e1.seq, 1);
  assert.equal(e1.projectId, projectId);
  assert.equal(e1.replacedLastLine, false);

  // \r overwrite + replacedLastLine multi-line merge
  const e2 = tracker.appendOutput('s1', projectId, 'progress 10%');
  assert.equal(tracker.getOutput('s1').seq, 2);
  assert.deepEqual(tracker.getOutput('s1').lines, ['ok\tcol', 'errlink', 'progress 10%']);
  assert.equal(e2.replacedLastLine, false);

  const e3 = tracker.appendOutput('s1', projectId, '\rprogress 99%\nfinal line\n');
  assert.equal(tracker.getOutput('s1').seq, 3);
  assert.deepEqual(tracker.getOutput('s1').lines, ['ok\tcol', 'errlink', 'progress 99%', 'final line']);
  assert.equal(e3.replacedLastLine, true);
  assert.deepEqual(e3.lines, ['progress 99%', 'final line']);
  assert.equal(events.length, 3);

  // Verify client merge rule from SPEC §5 reproduces exact server buffer
  const clientLines = ['ok\tcol', 'errlink', 'progress 10%'];
  if (e3.replacedLastLine && clientLines.length > 0) {
    clientLines[clientLines.length - 1] = e3.lines[0];
    clientLines.push(...e3.lines.slice(1));
  } else {
    clientLines.push(...e3.lines);
  }
  assert.deepEqual(clientLines, tracker.getOutput('s1').lines);

  // Command lifecycle markers
  tracker.markCommandStart('s1', projectId, { command: 'npm test', cwd: '/repo/front' });
  tracker.markCommandEnd('s1', projectId, 0);
  const afterCmd = tracker.getOutput('s1');
  assert.equal(afterCmd.lastCommand, 'npm test');
  assert.equal(afterCmd.lastExitCode, 0);
  assert.equal(afterCmd.cwd, '/repo/front');

  // Pre-bind terminal buffering (startup race safety)
  const fakeTerminal = {};
  tracker.bufferPendingCommandStart(fakeTerminal, { command: 'echo hi', cwd: '/repo/tools' });
  tracker.bufferPendingOutput(fakeTerminal, 'hello from pre-bind\n');
  tracker.bufferPendingCommandEnd(fakeTerminal, 0);
  assert.equal(tracker.getOutput('s-prebind'), undefined);
  tracker.bindTerminalSession(fakeTerminal, 's-prebind', 'file:///repo/tools');
  const prebound = tracker.getOutput('s-prebind');
  assert.equal(prebound.projectId, 'file:///repo/tools');
  assert.equal(prebound.lastCommand, 'echo hi');
  assert.equal(prebound.lastExitCode, 0);
  assert.deepEqual(prebound.lines, ['hello from pre-bind']);

  // 500-line FIFO cap
  const manyLines = Array.from({ length: 550 }, (_, i) => `L-${i + 1}`).join('\n') + '\n';
  tracker.appendOutput('s-lines', projectId, manyLines);
  const lineBuf = tracker.getOutput('s-lines').lines;
  assert.equal(lineBuf.length, 500);
  assert.equal(lineBuf[0], 'L-51');
  assert.equal(lineBuf.at(-1), 'L-550');

  // 200,000 UTF-16 char FIFO cap across multiple lines
  const bigLine = 'B'.repeat(10_000);
  for (let i = 0; i < 25; i++) {
    tracker.appendOutput('s-chars', projectId, `${i}:${bigLine}\n`);
  }
  const charState = tracker.getOutput('s-chars');
  assert.ok(charState.charCount <= 200_000, `Expected <= 200,000 chars, got ${charState.charCount}`);
  assert.ok(charState.lines.length > 0 && charState.lines.at(-1).startsWith('24:'));

  // >200,000 single-line overflow rule: retains tail (last 200,000 chars)
  const giant = 'HEAD_' + 'Z'.repeat(249_990) + '_TAIL';
  tracker.appendOutput('s-giant', projectId, giant);
  const giantLines = tracker.getOutput('s-giant').lines;
  assert.equal(giantLines.length, 1);
  assert.equal(giantLines[0].length, 200_000);
  assert.ok(giantLines[0].endsWith('_TAIL'), 'Single-line overflow must retain tail');
  assert.ok(!giantLines[0].startsWith('HEAD_'), 'Single-line overflow must evict head');

  // Gate 2 regression: evicted oversized line in same chunk is not leaked in event.lines
  const evMixed = tracker.appendOutput('s-evict-match', projectId, 'X'.repeat(250_000) + '\nsecond');
  assert.deepEqual(tracker.getOutput('s-evict-match').lines, ['second']);
  assert.deepEqual(evMixed.lines, ['second']);

  // Gate 2 regression: surrogate-pair-safe tail truncation does not leave a leading lone low surrogate
  const surrogateLine = '😀'.repeat(100_001) + 'Z';
  tracker.appendOutput('s-surrogate', projectId, surrogateLine);
  const surLines = tracker.getOutput('s-surrogate').lines;
  assert.equal(surLines.length, 1);
  assert.ok(surLines[0].length <= 200_000);
  assert.ok(surLines[0].endsWith('Z'));
  const firstCode = surLines[0].charCodeAt(0);
  assert.ok(firstCode < 0xdc00 || firstCode > 0xdfff, `Leading lone low surrogate leaked: 0x${firstCode.toString(16)}`);

  // CSI cursor-forward (C), next-line (E), and erase-line (2K) preserve readable TUI spacing
  const { sanitizeTerminalOutput } = require('../out/terminalOutput.js');
  assert.equal(sanitizeTerminalOutput('Hello\x1b[1CWorld\x1b[1ENext'), 'Hello World\nNext');
  assert.equal(sanitizeTerminalOutput('old\x1b[2Knew'), 'old\rnew');

  // deleteSession cleanup
  tracker.deleteSession('s1');
  assert.equal(tracker.getOutput('s1'), undefined);
  sub.dispose();
});

// ============================================================================
// Suite 3: src/remotePage.ts (out/remotePage.js)
// ============================================================================

test('remotePage: bright light-first interactive HTML, relative API URLs, favicon, and 401 session-expired handler', () => {
  const { renderRemotePage } = require('../out/remotePage.js');
  const html = renderRemotePage();

  assert.match(html, /<!doctype html>/i);
  assert.match(html, /<meta\s+name=["']viewport["']\s+content=["'][^"']*width=device-width,\s*initial-scale=1/i);
  assert.match(html, /<link\s+rel=["']icon["']\s+href=["']data:,["']/i);
  assert.ok(html.includes('data-theme="light"') && html.includes('data-term-theme="light"'), 'Must default to clean light theme');
  assert.match(html, /Read-Only/);
  assert.match(html, /Interactive/);

  // Relative API endpoints (no leading slash) for subpath-prefixed publicUrl support
  for (const endpoint of ['api/stream', 'api/state', 'api/terminal/input', 'api/terminal/key', 'api/terminal/new', 'api/terminal/resume']) {
    assert.ok(html.includes(endpoint), `Must reference relative ${endpoint}`);
    assert.ok(!html.includes(`'/${endpoint}'`) && !html.includes(`"/${endpoint}"`), `Must not hardcode /${endpoint}`);
  }

  // 401/403 probe stops EventSource and retries, and 200,000-char client FIFO cap is enforced
  assert.ok(html.includes('401') && html.includes('403'), 'Must explicitly handle 401/403 token invalidation');
  assert.ok(html.includes('200000') || html.includes('200_000'), 'Must enforce 200,000-char client FIFO cap');

  // Zero external assets, zero innerHTML, zero <form>/<textarea>
  assert.ok(!/<form\b/i.test(html), 'Must not contain <form>');
  assert.ok(!/<textarea\b/i.test(html), 'Must not contain <textarea>');
  assert.ok(!html.includes('innerHTML'), 'Must not use innerHTML for terminal/project rendering');
  assert.ok(html.includes('fs-input') && html.includes('fs-send-btn') && html.includes('fs-quick-keys'), 'Must include interactive terminal composer & quick-keys');
  assert.ok(html.includes('scrollAutoScrollTerminalsToBottom'), 'Must scroll auto-scroll terminals to bottom by default');
  assert.ok(html.includes('terminal-modal') && html.includes('openTerminalModal') && html.includes('fs-close'), 'Must include full-screen terminal detail modal');
  assert.ok(!/<(?:script|link|img)[^>]+src=["']https?:/i.test(html), 'Zero external network scripts/assets');
});

// ============================================================================
// Suite 4: src/remoteServer.ts (out/remoteServer.js)
// ============================================================================

test('remoteServer: token auth, 405 read-only, malformed URL, security headers, SSE streaming, token rotation, MAX_SSE_CLIENTS', async () => {
  const { RemoteServer, timingSafeTokenEqual, MAX_SSE_CLIENTS } = require('../out/remoteServer.js');
  assert.equal(MAX_SSE_CLIENTS, 20);
  assert.equal(timingSafeTokenEqual('abc', 'abc'), true);
  assert.equal(timingSafeTokenEqual('abc', 'abd'), false);
  assert.equal(timingSafeTokenEqual('', ''), false);

  const snapshot = {
    version: 1,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    workspaceTrusted: true,
    activeProjectId: 'file:///repo/front',
    projects: [
      {
        id: 'file:///repo/front',
        name: 'front',
        path: '/repo/front',
        color: '#60c1f4',
        pinned: false,
        active: true,
        terminals: [
          {
            id: 't-1',
            projectId: 'file:///repo/front',
            name: 'front · Orcal 1',
            active: true,
            status: 'running',
            shellIntegrationActive: true,
            outputSeq: 1,
            outputLines: ['ready']
          }
        ]
      }
    ]
  };

  let token = crypto.randomBytes(24).toString('base64url');
  const server = new RemoteServer({
    host: '127.0.0.1',
    port: 0,
    token,
    initialSnapshot: snapshot
  });

  const port = await server.start();
  assert.ok(Number.isInteger(port) && port > 0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const openClients = [];

  try {
    // 1. 401 on missing / wrong token across /, /api/state, /api/stream, POST /api/terminal/input
    for (const [method, pathWithAuth, headers] of [
      ['GET', '/', {}],
      ['GET', '/?token=wrong', {}],
      ['GET', '/api/state', {}],
      ['GET', '/api/state?token=wrong', {}],
      ['GET', '/api/state', { Authorization: 'Bearer wrong-token' }],
      ['GET', '/api/stream', {}],
      ['GET', '/api/stream?token=wrong', {}],
      ['POST', '/api/terminal/input?token=wrong', {}],
      ['GET', `/api/state?token=${encodeURIComponent(token)}&token=wrong`, {}],
      ['GET', `/api/state?token=wrong&token=${encodeURIComponent(token)}`, {}],
      ['GET', `/api/state?token=${encodeURIComponent(token)}&token=${encodeURIComponent(token)}`, {}]
    ]) {
      const res = await fetch(`${baseUrl}${pathWithAuth}`, { method, headers });
      assert.equal(res.status, 401, `Expected 401 for ${method} ${pathWithAuth}`);
      assert.ok(res.headers.get('www-authenticate')?.includes('Bearer'), '401 must include WWW-Authenticate');
      const body = await res.text();
      assert.ok(!body.includes('front · Orcal 1'), '401 must leak zero terminal/project data');
    }

    // 2. Malformed URL handling (must return 400 or 401 without crashing)
    const malformed = await rawHttpRequest(port, 'GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    assert.match(malformed, /^HTTP\/1\.1 (400|401)\b/);

    // 3. WebSocket upgrade rejected with 403
    const wsUpgrade = await rawHttpRequest(
      port,
      `GET /api/stream?token=${encodeURIComponent(token)} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
    );
    assert.match(wsUpgrade, /^HTTP\/1\.1 403\b/);

    // 4. Valid query token & Bearer header auth + security headers
    const htmlRes = await fetch(`${baseUrl}/?token=${encodeURIComponent(token)}`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/i);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(htmlRes.headers.get('cache-control') ?? '', /no-store/);
    assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'none'"));

    const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(stateRes.status, 200);
    assert.deepEqual(await stateRes.json(), snapshot);

    // HEAD works on read-only endpoints
    const headRes = await fetch(`${baseUrl}/api/state?token=${encodeURIComponent(token)}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), '');

    // 5. Read-only enforcement: 405 on POST/PUT/PATCH/DELETE with valid token, 404 on unknown GET
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await fetch(`${baseUrl}/api/terminal/input?token=${encodeURIComponent(token)}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: 'rm -rf /\n' })
      });
      assert.equal(res.status, 405, `Expected 405 for authenticated ${method}`);
      assert.match(res.headers.get('allow') ?? '', /GET.*HEAD/);
    }
    const notFound = await fetch(`${baseUrl}/api/unknown?token=${encodeURIComponent(token)}`);
    assert.equal(notFound.status, 404);

    // 6. SSE streaming: snapshot, terminal-output, terminal-status
    const sse = await openSse(`${baseUrl}/api/stream?token=${encodeURIComponent(token)}`);
    openClients.push(sse);
    assert.equal(sse.statusCode, 200);
    assert.match(sse.headers['content-type'] ?? '', /text\/event-stream/i);
    assert.match(sse.headers['cache-control'] ?? '', /no-transform/i);
    const snapEv = await sse.waitForEvent((e) => e.event === 'snapshot');
    assert.equal(JSON.parse(snapEv.data).projects[0].id, 'file:///repo/front');

    server.broadcastOutput({
      projectId: 'file:///repo/front',
      terminalId: 't-1',
      seq: 2,
      lines: ['line 2'],
      replacedLastLine: false,
      timestamp: new Date().toISOString()
    });
    const outEv = await sse.waitForEvent((e) => e.event === 'terminal-output');
    assert.deepEqual(JSON.parse(outEv.data).lines, ['line 2']);

    server.broadcastStatus({
      projectId: 'file:///repo/front',
      terminalId: 't-1',
      status: 'open',
      shellIntegrationActive: true,
      lastExitCode: 0
    });
    const stEv = await sse.waitForEvent((e) => e.event === 'terminal-status');
    assert.equal(JSON.parse(stEv.data).status, 'open');

    // Verify server's internal snapshot also reflects output & status updates for /api/state resyncs
    const updatedState = await (await fetch(`${baseUrl}/api/state?token=${encodeURIComponent(token)}`)).json();
    assert.deepEqual(updatedState.projects[0].terminals[0].outputLines, ['ready', 'line 2']);
    assert.equal(updatedState.projects[0].terminals[0].status, 'open');

    // Verify server's internal snapshot enforces 200,000-char FIFO cap across broadcasts
    for (let i = 0; i < 25; i++) {
      server.broadcastOutput({
        projectId: 'file:///repo/front',
        terminalId: 't-1',
        seq: 3 + i,
        lines: [`${i}:` + 'C'.repeat(10_000)],
        replacedLastLine: false,
        timestamp: new Date().toISOString()
      });
    }
    const cappedState = await (await fetch(`${baseUrl}/api/state?token=${encodeURIComponent(token)}`)).json();
    const cappedLines = cappedState.projects[0].terminals[0].outputLines;
    const cappedChars = cappedLines.reduce((sum, l) => sum + l.length, 0);
    assert.ok(cappedChars <= 200_000, `Expected RemoteServer snapshot <= 200,000 chars, got ${cappedChars}`);
    assert.ok(cappedLines.at(-1).startsWith('24:'));

    // 7. Token rotation invalidates old token & disconnects existing SSE clients
    const oldToken = token;
    token = crypto.randomBytes(24).toString('base64url');
    assert.notEqual(token, oldToken);
    server.setToken(token);
    await sse.waitForClose();
    sse.close();

    const staleRes = await fetch(`${baseUrl}/api/state?token=${encodeURIComponent(oldToken)}`);
    assert.equal(staleRes.status, 401);
    const rotatedRes = await fetch(`${baseUrl}/api/state?token=${encodeURIComponent(token)}`);
    assert.equal(rotatedRes.status, 200);

    // 8. MAX_SSE_CLIENTS = 20 cap -> 21st client receives 503
    for (let i = 0; i < MAX_SSE_CLIENTS; i++) {
      const client = await openSse(`${baseUrl}/api/stream?token=${encodeURIComponent(token)}`);
      openClients.push(client);
      assert.equal(client.statusCode, 200, `SSE client #${i + 1} should connect`);
    }
    assert.equal(server.getConnectedClientCount(), MAX_SSE_CLIENTS);
    const overLimit = await fetch(`${baseUrl}/api/stream?token=${encodeURIComponent(token)}`);
    assert.equal(overLimit.status, 503);

    // 9. Dynamic getSnapshot callback serves fresh state on /api/state without broadcastSnapshot
    let dynamicTitle = 'dynamic-v1';
    const dynServer = new RemoteServer({
      host: '127.0.0.1',
      port: 0,
      token: 'dyntok',
      getSnapshot: () => ({
        ...snapshot,
        projects: [{ ...snapshot.projects[0], name: dynamicTitle }]
      })
    });
    const dynPort = await dynServer.start();
    try {
      const r1 = await (await fetch(`http://127.0.0.1:${dynPort}/api/state?token=dyntok`)).json();
      assert.equal(r1.projects[0].name, 'dynamic-v1');
      dynamicTitle = 'dynamic-v2';
      const r2 = await (await fetch(`http://127.0.0.1:${dynPort}/api/state?token=dyntok`)).json();
      assert.equal(r2.projects[0].name, 'dynamic-v2');
    } finally {
      await dynServer.stop();
    }

    // 10. Interactive mode: authenticated POST actions, validation, untrusted 403, and live read-only toggle
    const recorded = [];
    let trusted = true;
    const interactiveServer = new RemoteServer({
      host: '127.0.0.1',
      port: 0,
      token: 'inter-tok',
      allowInteraction: true,
      getSnapshot: () => ({ ...snapshot, readOnly: false, workspaceTrusted: trusted }),
      handlers: {
        sendTerminalInput: async (req) => { recorded.push(['input', req]); return { ok: true, terminalId: req.terminalId }; },
        sendTerminalKey: async (req) => { recorded.push(['key', req]); return { ok: true, terminalId: req.terminalId }; },
        createTerminal: async (req) => { recorded.push(['new', req]); return { ok: true, terminalId: 't-new' }; },
        focusTerminal: async (req) => { recorded.push(['focus', req]); return { ok: true, terminalId: req.terminalId }; },
        resumeTerminalAgent: async (req) => { recorded.push(['resume', req]); return { ok: true, terminalId: req.terminalId }; },
        switchProject: async (req) => { recorded.push(['switch', req]); return { ok: true }; }
      }
    });
    const iPort = await interactiveServer.start();
    const iBase = `http://127.0.0.1:${iPort}`;
    try {
      const post = (endpoint, body, tok = 'inter-tok') => fetch(`${iBase}${endpoint}?token=${tok}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      assert.equal((await post('/api/terminal/input', { projectId: 'file:///repo/front', terminalId: 't-1', text: 'ls' }, 'bad')).status, 401);
      assert.equal((await post('/api/terminal/input', { projectId: 'file:///repo/front', terminalId: 't-1', text: 'echo hi', submit: true })).status, 200);
      assert.equal((await post('/api/terminal/key', { projectId: 'file:///repo/front', terminalId: 't-1', key: 'ctrl+c' })).status, 200);
      assert.equal((await post('/api/terminal/key', { projectId: 'file:///repo/front', terminalId: 't-1', key: 'bad-key' })).status, 400);
      assert.equal((await post('/api/terminal/new', { projectId: 'file:///repo/front', agent: 'claude' })).status, 200);
      assert.equal((await post('/api/terminal/new', { projectId: 'file:///repo/front', agent: 'unknown' })).status, 400);
      assert.equal((await post('/api/terminal/focus', { projectId: 'file:///repo/front', terminalId: 't-1' })).status, 200);
      assert.equal((await post('/api/terminal/resume', { projectId: 'file:///repo/front', terminalId: 't-1' })).status, 200);
      assert.equal((await post('/api/project/switch', { projectId: 'file:///repo/front' })).status, 200);
      assert.equal(recorded.length, 6);

      // Untrusted workspace blocks writes with 403
      trusted = false;
      assert.equal((await post('/api/terminal/input', { projectId: 'file:///repo/front', terminalId: 't-1', text: 'ls' })).status, 403);
      trusted = true;

      // Live toggle back to read-only blocks POST with 405
      interactiveServer.setAllowInteraction(false);
      assert.equal((await post('/api/terminal/input', { projectId: 'file:///repo/front', terminalId: 't-1', text: 'ls' })).status, 405);
    } finally {
      await interactiveServer.stop();
    }
  } finally {
    for (const client of openClients) client.close();
    await server.stop();
  }
});

// ============================================================================
// Suite 5: src/remoteTunnel.ts (out/remoteTunnel.js)
// ============================================================================

test('remoteTunnel: LAN IP ranking, loopback warning, publicUrl, customCommand, mocked cloudflared ANSI, externalUri & crash error', async () => {
  const { TunnelManager, discoverLanIps, resolveLanDiscovery } = require('../out/remoteTunnel.js');

  // 1. LAN IP ranking: RFC 1918 before link-local 169.254.x.x, excluding internal/IPv6
  const ranked = discoverLanIps({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en5: [{ address: '169.254.10.20', family: 'IPv4', internal: false }],
    en0: [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '192.168.1.50', family: 'IPv4', internal: false }
    ],
    utun0: [{ address: '10.8.0.2', family: 'IPv4', internal: false }]
  });
  assert.equal(ranked[0], '192.168.1.50');
  assert.ok(ranked.includes('10.8.0.2'));
  assert.equal(ranked.at(-1), '169.254.10.20');
  assert.ok(!ranked.includes('127.0.0.1') && !ranked.includes('fe80::1'));

  // 2. Loopback bindHost warning & offline warning
  const lanLoopback = resolveLanDiscovery({
    bindHost: '127.0.0.1',
    port: 4000,
    token: 'tok',
    interfaces: { en0: [{ address: '192.168.1.50', family: 'IPv4', internal: false }] }
  });
  assert.ok(lanLoopback.lanWarning, 'Loopback bindHost must emit lanWarning');
  assert.equal(lanLoopback.lanUrl, 'http://127.0.0.1:4000/?token=tok');

  const lanOffline = resolveLanDiscovery({
    bindHost: '0.0.0.0',
    port: 4000,
    token: 'tok',
    interfaces: {}
  });
  assert.equal(lanOffline.selectedLanIp, '127.0.0.1');
  assert.ok(lanOffline.lanWarning, 'No non-internal IPv4 must emit lanWarning');

  // 3. Configured publicUrl with subpath
  const pubMgr = new TunnelManager({});
  const pubState = await pubMgr.start({
    port: 4000,
    token: 'tok123',
    publicUrl: 'https://host.example.com/orcal/'
  });
  assert.equal(pubState.status, 'connected');
  assert.equal(pubState.provider, 'publicUrl');
  assert.equal(pubState.url, 'https://host.example.com/orcal/?token=tok123');
  pubMgr.setToken('rotated456');
  assert.equal(pubMgr.getState().url, 'https://host.example.com/orcal/?token=rotated456');
  await pubMgr.stop();

  // 4. Custom tunnelCommand with {port} / {localUrl} substitution & ANSI output
  let customCmdArgs;
  const customMgr = new TunnelManager({
    spawnProcess: (cmd) => {
      customCmdArgs = cmd;
      const proc = makeFakeChildProcess();
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from('Forwarding \x1b[36mhttps://custom-tunnel.lhr.life\x1b[0m -> http://127.0.0.1:4000\n'));
      });
      return proc;
    }
  });
  const customState = await customMgr.start({
    port: 4000,
    token: 'tokcmd',
    tunnelCommand: 'ssh -R 80:127.0.0.1:{port} nokey@localhost.run # {localUrl}'
  });
  assert.equal(customState.status, 'connected');
  assert.equal(customState.provider, 'customCommand');
  assert.equal(customState.url, 'https://custom-tunnel.lhr.life/?token=tokcmd');
  assert.ok(customCmdArgs.includes('4000') && customCmdArgs.includes('http://127.0.0.1:4000'));
  await customMgr.stop();

  // Gate 2 regression: customCommand URL split across two stdout chunks resolves full URL
  const splitMgr = new TunnelManager({
    spawnProcess: () => {
      const proc = makeFakeChildProcess();
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from('Forwarding https://split-'));
        setTimeout(() => {
          proc.stdout.emit('data', Buffer.from('host.example.com\n'));
        }, 15);
      });
      return proc;
    }
  });
  const splitState = await splitMgr.start({
    port: 4000,
    token: 'toksplit',
    tunnelCommand: 'mock-split {port}'
  });
  assert.equal(splitState.status, 'connected');
  assert.equal(splitState.provider, 'customCommand');
  assert.equal(splitState.url, 'https://split-host.example.com/?token=toksplit');
  await splitMgr.stop();

  // 5. Mocked cloudflared with Homebrew path fallback, ANSI-wrapped URL, and post-connect crash -> error
  let spawnedProc;
  const cfMgr = new TunnelManager({
    existsSync: (p) => p === '/opt/homebrew/bin/cloudflared',
    env: { PATH: '/usr/bin' },
    spawnProcess: () => {
      spawnedProc = makeFakeChildProcess();
      setImmediate(() => {
        spawnedProc.stderr.emit('data', Buffer.from('\x1b[32mINF\x1b[0m |  \x1b[4mhttps://test-alpha-99.trycloudflare.com\x1b[0m  |\n'));
      });
      return spawnedProc;
    }
  });
  const stateChanges = [];
  cfMgr.onDidChangeState((s) => stateChanges.push(s));
  const cfState = await cfMgr.start({ port: 4000, token: 'tok456' });
  assert.equal(cfState.status, 'connected');
  assert.equal(cfState.provider, 'cloudflared');
  assert.equal(cfState.url, 'https://test-alpha-99.trycloudflare.com/?token=tok456');

  // Simulate post-connect tunnel crash
  spawnedProc.emit('exit', 1, null);
  await delay(20);
  const crashed = stateChanges.at(-1);
  assert.equal(crashed.status, 'error');
  assert.equal(crashed.url, undefined);
  await cfMgr.stop();

  // 6. Missing binary + loopback resolveExternalUri -> unavailable (no 127.0.0.1 fallback)
  const unavailMgr = new TunnelManager({
    existsSync: () => false,
    resolveExternalUri: async () => 'http://127.0.0.1:4000'
  });
  const unavail = await unavailMgr.start({ port: 4000, token: 'tok789' });
  assert.equal(unavail.status, 'unavailable');
  assert.equal(unavail.provider, 'none');
  assert.equal(unavail.url, undefined);
  await unavailMgr.stop();

  // 7. Non-loopback resolveExternalUri -> connected (vscodeExternalUri)
  const extMgr = new TunnelManager({
    existsSync: () => false,
    resolveExternalUri: async () => 'https://abc-4000.use.devtunnels.ms/'
  });
  const extState = await extMgr.start({ port: 4000, token: 'tokext' });
  assert.equal(extState.status, 'connected');
  assert.equal(extState.provider, 'vscodeExternalUri');
  assert.equal(extState.url, 'https://abc-4000.use.devtunnels.ms/?token=tokext');
  await extMgr.stop();

  // 8. Stubborn tunnel process ignores SIGTERM -> escalates to SIGKILL
  const stubbornProc = new EventEmitter();
  stubbornProc.stdout = new EventEmitter();
  stubbornProc.stderr = new EventEmitter();
  stubbornProc.killed = false;
  stubbornProc.exitCode = null;
  const signals = [];
  stubbornProc.kill = (sig = 'SIGTERM') => {
    signals.push(sig);
    if (sig === 'SIGKILL') {
      stubbornProc.killed = true;
      stubbornProc.exitCode = 137;
      setImmediate(() => stubbornProc.emit('exit', null, 'SIGKILL'));
    }
    return true;
  };
  const sigMgr = new TunnelManager({
    stopGraceMs: 40,
    spawnProcess: () => {
      setImmediate(() => stubbornProc.stdout.emit('data', 'https://sigkill-test.trycloudflare.com\n'));
      return stubbornProc;
    }
  });
  const sigState = await sigMgr.start({ port: 4000, token: 'toksig', tunnelCommand: 'mock-tunnel {port}' });
  assert.equal(sigState.status, 'connected');
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    await sigMgr.stop();
  } finally {
    clearTimeout(keepAlive);
  }
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

// ============================================================================
// Suite 6: src/cloudflaredInstaller.ts (out/cloudflaredInstaller.js)
// ============================================================================

test('cloudflaredInstaller & TunnelManager auto-install: asset mapping, download/extract, cache, abort cleanup, managed fallback', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const {
    getCloudflaredAssetSpec,
    getManagedCloudflaredPath,
    ensureManagedCloudflared
  } = require('../out/cloudflaredInstaller.js');
  const { resolveCloudflaredBinary, TunnelManager } = require('../out/remoteTunnel.js');

  // 1. Asset spec mapping across supported & unsupported platforms
  assert.deepEqual(getCloudflaredAssetSpec('darwin', 'arm64'), {
    url: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-arm64.tgz',
    archive: 'tgz',
    binaryName: 'cloudflared'
  });
  assert.deepEqual(getCloudflaredAssetSpec('darwin', 'x64'), {
    url: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-amd64.tgz',
    archive: 'tgz',
    binaryName: 'cloudflared'
  });
  assert.deepEqual(getCloudflaredAssetSpec('linux', 'x64'), {
    url: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
    archive: 'none',
    binaryName: 'cloudflared'
  });
  assert.deepEqual(getCloudflaredAssetSpec('linux', 'arm64'), {
    url: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64',
    archive: 'none',
    binaryName: 'cloudflared'
  });
  assert.deepEqual(getCloudflaredAssetSpec('win32', 'x64'), {
    url: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    archive: 'none',
    binaryName: 'cloudflared.exe'
  });
  assert.equal(getCloudflaredAssetSpec('freebsd', 'x64'), undefined);
  assert.equal(getCloudflaredAssetSpec('darwin', 'ia32'), undefined);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-cf-test-'));
  try {
    // 2. Raw binary download (linux/x64) + progress + chmod + cache hit
    const linuxStorage = path.join(tmpRoot, 'linux-store');
    const payload = Buffer.from('#!/bin/sh\necho mock-cloudflared\n', 'utf8');
    let fetchCalls = 0;
    const progressEvents = [];

    const makeStreamResponse = (chunks, totalLen) => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(totalLen) : null) },
      body: new ReadableStream({
        start(controller) {
          for (const c of chunks) {
            controller.enqueue(c);
          }
          controller.close();
        }
      })
    });

    const linuxPath = await ensureManagedCloudflared({
      storageDir: linuxStorage,
      platform: 'linux',
      arch: 'x64',
      onProgress: (p) => progressEvents.push(p),
      fetchFn: async (url) => {
        fetchCalls++;
        assert.equal(
          url,
          'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64'
        );
        return makeStreamResponse([payload.subarray(0, 10), payload.subarray(10)], payload.length);
      }
    });

    assert.equal(linuxPath, getManagedCloudflaredPath(linuxStorage, 'linux'));
    assert.equal(fs.readFileSync(linuxPath, 'utf8'), payload.toString('utf8'));
    assert.equal(fetchCalls, 1);
    assert.ok(progressEvents.length >= 2);
    assert.equal(progressEvents.at(-1).stage, 'downloading');
    assert.equal(progressEvents.at(-1).percent, 100);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(linuxPath).mode & 0o755, 0o755);
    }

    // Cache hit must not invoke fetchFn again
    const cachedPath = await ensureManagedCloudflared({
      storageDir: linuxStorage,
      platform: 'linux',
      arch: 'x64',
      fetchFn: async () => {
        throw new Error('fetchFn must not be called on cache hit');
      }
    });
    assert.equal(cachedPath, linuxPath);

    // 3. .tgz archive path (darwin/arm64) + extract stage + temp cleanup
    const darwinStorage = path.join(tmpRoot, 'darwin-store');
    const darwinProgress = [];
    const archiveBytes = Buffer.from('mock-tgz-archive-bytes');
    const extractedContent = '#!/bin/sh\necho darwin-cloudflared\n';

    const darwinPath = await ensureManagedCloudflared({
      storageDir: darwinStorage,
      platform: 'darwin',
      arch: 'arm64',
      onProgress: (p) => darwinProgress.push(p),
      fetchFn: async (url) => {
        assert.equal(
          url,
          'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-arm64.tgz'
        );
        return makeStreamResponse([archiveBytes], archiveBytes.length);
      },
      extractTgz: async (archivePath, destDir) => {
        assert.equal(fs.readFileSync(archivePath).toString('utf8'), 'mock-tgz-archive-bytes');
        fs.writeFileSync(path.join(destDir, 'cloudflared'), extractedContent, 'utf8');
      }
    });

    assert.equal(darwinPath, getManagedCloudflaredPath(darwinStorage, 'darwin'));
    assert.equal(fs.readFileSync(darwinPath, 'utf8'), extractedContent);
    assert.ok(darwinProgress.some((p) => p.stage === 'downloading'));
    assert.ok(darwinProgress.some((p) => p.stage === 'extracting' && p.percent === 100));
    assert.deepEqual(fs.readdirSync(path.dirname(darwinPath)), ['cloudflared']);

    // 4. Failure & AbortSignal cleanup leave zero temp files or partial binaries
    const errStorage = path.join(tmpRoot, 'err-store');
    await assert.rejects(
      () =>
        ensureManagedCloudflared({
          storageDir: errStorage,
          platform: 'linux',
          arch: 'x64',
          fetchFn: async () => ({
            ok: false,
            status: 500,
            headers: { get: () => null }
          })
        }),
      /HTTP 500/
    );
    assert.equal(fs.existsSync(getManagedCloudflaredPath(errStorage, 'linux')), false);
    assert.deepEqual(fs.readdirSync(path.join(errStorage, 'bin')), []);

    const abortStorage = path.join(tmpRoot, 'abort-store');
    const ac = new AbortController();
    await assert.rejects(
      () =>
        ensureManagedCloudflared({
          storageDir: abortStorage,
          platform: 'linux',
          arch: 'x64',
          signal: ac.signal,
          fetchFn: async (_url, init) => {
            ac.abort();
            assert.equal(init.signal.aborted, true);
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }
        }),
      /abort/i
    );
    assert.equal(fs.existsSync(getManagedCloudflaredPath(abortStorage, 'linux')), false);
    assert.deepEqual(fs.readdirSync(path.join(abortStorage, 'bin')), []);

    // 5. resolveCloudflaredBinary falls back to managedPath when system binary is absent
    assert.equal(
      resolveCloudflaredBinary('cloudflared', {
        existsSync: (p) => p === linuxPath,
        env: { PATH: '/usr/bin' },
        platform: 'linux',
        managedPath: linuxPath
      }),
      linuxPath
    );

    // 6. TunnelManager.start() auto-installs -> downloading -> connecting -> connected,
    //    and TunnelManager.stop() aborts an in-flight download cleanly.
    const autoStates = [];
    let usedCommand;
    let usedArgs;
    const autoMgr = new TunnelManager({
      existsSync: () => false,
      env: { PATH: '/usr/bin' },
      ensureManagedCloudflared: async (onProgress) => {
        onProgress({ stage: 'downloading', percent: 42 });
        onProgress({ stage: 'extracting', percent: 100 });
        return '/managed/bin/cloudflared';
      },
      spawnProcess: (cmd, args) => {
        usedCommand = cmd;
        usedArgs = args;
        const proc = makeFakeChildProcess();
        setImmediate(() => {
          proc.stderr.emit('data', Buffer.from('INF | https://auto-installed.trycloudflare.com |\n'));
        });
        return proc;
      }
    });
    autoMgr.onDidChangeState((s) => autoStates.push(s));
    const autoConnected = await autoMgr.start({
      port: 4123,
      token: 'tokauto',
      managedCloudflaredPath: '/managed/bin/cloudflared',
      autoInstallCloudflared: true
    });
    assert.equal(usedCommand, '/managed/bin/cloudflared');
    assert.ok(usedArgs.includes('--protocol') && usedArgs.includes('http2'), 'cloudflared spawned with --protocol http2');
    assert.equal(autoConnected.status, 'connected');
    assert.equal(autoConnected.provider, 'cloudflared');
    assert.equal(autoConnected.url, 'https://auto-installed.trycloudflare.com/?token=tokauto');
    assert.ok(autoStates.some((s) => s.status === 'downloading' && s.progress?.percent === 42));
    assert.ok(autoStates.some((s) => s.status === 'downloading' && s.progress?.stage === 'extracting'));
    assert.ok(autoStates.some((s) => s.status === 'connecting' && s.provider === 'cloudflared'));
    await autoMgr.stop();

    // 7. waitForCloudflaredReachable retries on Error 1033 (530) and network errors until 401
    const { waitForCloudflaredReachable } = require('../out/remoteTunnel.js');
    const probeResponses = [
      () => { throw new Error('ENOTFOUND'); },
      () => ({ status: 530 }),
      () => ({ status: 502 }),
      () => ({ status: 401 })
    ];
    let probeCalls = 0;
    const probeAc = new AbortController();
    await waitForCloudflaredReachable(
      'https://edge-check.trycloudflare.com',
      probeAc.signal,
      async (url) => {
        assert.equal(url, 'https://edge-check.trycloudflare.com/api/state');
        const next = probeResponses[probeCalls++];
        return next();
      },
      5
    );
    assert.equal(probeCalls, 4);

    // 8. TunnelManager waits for readiness before transitioning to connected, and stop() aborts readiness
    let releaseReady;
    const readyStates = [];
    const readyMgr = new TunnelManager({
      existsSync: (p) => p === '/opt/homebrew/bin/cloudflared',
      env: { PATH: '/usr/bin' },
      waitForTunnelReady: (baseUrl, signal) =>
        new Promise((resolve, reject) => {
          assert.equal(baseUrl, 'https://readiness-gate.trycloudflare.com');
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          releaseReady = resolve;
        }),
      spawnProcess: () => {
        const proc = makeFakeChildProcess();
        setImmediate(() => {
          proc.stderr.emit('data', Buffer.from('INF | https://readiness-gate.trycloudflare.com |\n'));
        });
        return proc;
      }
    });
    readyMgr.onDidChangeState((s) => readyStates.push(s));
    const readyStartPromise = readyMgr.start({ port: 4200, token: 'tokready' });
    await delay(25);
    assert.equal(readyMgr.getState().status, 'connecting');
    assert.equal(readyMgr.getState().url, undefined);
    assert.equal(readyMgr.getState().progress?.stage, 'connecting');
    releaseReady();
    const readyDone = await readyStartPromise;
    assert.equal(readyDone.status, 'connected');
    assert.equal(readyDone.url, 'https://readiness-gate.trycloudflare.com/?token=tokready');
    await readyMgr.stop();

    let readinessAborted = false;
    const abortReadyMgr = new TunnelManager({
      existsSync: (p) => p === '/opt/homebrew/bin/cloudflared',
      env: { PATH: '/usr/bin' },
      waitForTunnelReady: (_url, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              readinessAborted = true;
              const err = new Error('Operation aborted.');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        }),
      spawnProcess: () => {
        const proc = makeFakeChildProcess();
        setImmediate(() => {
          proc.stderr.emit('data', Buffer.from('INF | https://abort-ready.trycloudflare.com |\n'));
        });
        return proc;
      }
    });
    const abortReadyStart = abortReadyMgr.start({ port: 4201, token: 'tokabortready' });
    await delay(25);
    assert.equal(abortReadyMgr.getState().status, 'connecting');
    await abortReadyMgr.stop();
    const abortReadyDone = await abortReadyStart;
    assert.equal(readinessAborted, true);
    assert.equal(abortReadyDone.status, 'idle');

    // Abort in-flight download via TunnelManager.stop()
    let abortObserved = false;
    const abortMgr = new TunnelManager({
      existsSync: () => false,
      env: { PATH: '/usr/bin' },
      ensureManagedCloudflared: (_onProgress, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              abortObserved = true;
              const err = new Error('Download aborted.');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        })
    });
    const pendingStart = abortMgr.start({
      port: 4123,
      token: 'tokstop',
      autoInstallCloudflared: true
    });
    await delay(10);
    assert.equal(abortMgr.getState().status, 'downloading');
    await abortMgr.stop();
    const afterStop = await pendingStart;
    assert.equal(abortObserved, true);
    assert.equal(afterStop.status, 'idle');
    assert.equal(abortMgr.getState().status, 'idle');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite 7: Resilient Auto-Setup, URL Filtering, Self-Healing & SSH Fallback
// ============================================================================

test('remoteTunnel & cloudflaredInstaller: api.trycloudflare.com rejection, self-healing verify, force repair, retry, multi-waiter & SSH fallback', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const {
    ensureManagedCloudflared,
    getManagedCloudflaredPath,
    resetVerifiedCloudflaredCache
  } = require('../out/cloudflaredInstaller.js');
  const {
    TunnelManager,
    buildNonInteractiveSshArgs,
    extractSshTunnelUrl,
    formatOpenSshOptionPath,
    resolveSshBinary,
    waitForCloudflaredReachable
  } = require('../out/remoteTunnel.js');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-resilient-'));
  resetVerifiedCloudflaredCache();

  try {
    // 1. cloudflared error mentioning api.trycloudflare.com must NOT match as tunnel URL
    const apiUrlMgr = new TunnelManager({
      existsSync: (p) => p === '/opt/homebrew/bin/cloudflared',
      env: { PATH: '/usr/bin' },
      spawnProcess: () => {
        const proc = makeFakeChildProcess();
        setImmediate(() => {
          proc.stderr.emit(
            'data',
            Buffer.from(
              'ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": tls: failed to verify certificate: x509: certificate signed by unknown authority\n'
            )
          );
          setImmediate(() => proc.emit('exit', 1, null));
        });
        return proc;
      }
    });
    const apiErrState = await apiUrlMgr.start({ port: 4300, token: 'tokapi' });
    assert.equal(apiErrState.status, 'error');
    assert.equal(apiErrState.url, undefined);
    assert.match(apiErrState.error, /TLS certificate verification failed/i);
    await apiUrlMgr.stop();

    // 2. Self-healing: corrupt cached binary fails verifyBinary -> deleted & re-downloaded
    const healStorage = path.join(tmpRoot, 'heal-store');
    const healBinPath = getManagedCloudflaredPath(healStorage, 'linux');
    fs.mkdirSync(path.dirname(healBinPath), { recursive: true });
    fs.writeFileSync(healBinPath, 'CORRUPT_BINARY', 'utf8');

    const goodPayload = Buffer.from('#!/bin/sh\necho good-cloudflared\n', 'utf8');
    let verifyCalls = 0;
    let healDownloads = 0;
    const healProgress = [];
    const healedPath = await ensureManagedCloudflared({
      storageDir: healStorage,
      platform: 'linux',
      arch: 'x64',
      onProgress: (p) => healProgress.push(p),
      fetchFn: async () => {
        healDownloads++;
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(goodPayload.length) },
          body: new ReadableStream({
            start(c) {
              c.enqueue(goodPayload);
              c.close();
            }
          })
        };
      },
      verifyBinary: async (bin) => {
        verifyCalls++;
        const content = fs.readFileSync(bin, 'utf8');
        if (content === 'CORRUPT_BINARY') {
          throw new Error('Exec format error');
        }
      }
    });
    assert.equal(healedPath, healBinPath);
    assert.equal(healDownloads, 1);
    assert.equal(verifyCalls, 2);
    assert.equal(fs.readFileSync(healBinPath, 'utf8'), goodPayload.toString('utf8'));
    assert.ok(healProgress.some((p) => p.stage === 'verifying'));

    // 3. force: true replaces existing cached binary and runs verifyBinary
    const repairedPayload = Buffer.from('#!/bin/sh\necho repaired-cloudflared\n', 'utf8');
    const forceProgress = [];
    let forceDownloads = 0;
    const forcedPath = await ensureManagedCloudflared({
      storageDir: healStorage,
      platform: 'linux',
      arch: 'x64',
      force: true,
      onProgress: (p) => forceProgress.push(p),
      fetchFn: async () => {
        forceDownloads++;
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(repairedPayload.length) },
          body: new ReadableStream({
            start(c) {
              c.enqueue(repairedPayload);
              c.close();
            }
          })
        };
      },
      verifyBinary: async () => {}
    });
    assert.equal(forcedPath, healBinPath);
    assert.equal(forceDownloads, 1);
    assert.equal(fs.readFileSync(healBinPath, 'utf8'), repairedPayload.toString('utf8'));
    assert.ok(forceProgress.some((p) => p.stage === 'verifying'));

    // 4. Transient HTTP 502 on 1st attempt retries and succeeds on 2nd attempt
    const retryStorage = path.join(tmpRoot, 'retry-store');
    let retryAttempts = 0;
    const retryPath = await ensureManagedCloudflared({
      storageDir: retryStorage,
      platform: 'linux',
      arch: 'x64',
      retryDelayMs: 10,
      fetchFn: async () => {
        retryAttempts++;
        if (retryAttempts === 1) {
          return {
            ok: false,
            status: 502,
            headers: { get: () => null }
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(goodPayload.length) },
          body: new ReadableStream({
            start(c) {
              c.enqueue(goodPayload);
              c.close();
            }
          })
        };
      }
    });
    assert.equal(retryAttempts, 2);
    assert.equal(fs.readFileSync(retryPath, 'utf8'), goodPayload.toString('utf8'));

    // 5. Multi-waiter sharing: caller 2 receives progress & succeeds even if caller 1 aborts
    const sharedStorage = path.join(tmpRoot, 'shared-store');
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let releaseFetch;
    let sharedFetchCount = 0;
    const p2Progress = [];

    const p1 = ensureManagedCloudflared({
      storageDir: sharedStorage,
      platform: 'linux',
      arch: 'x64',
      signal: ac1.signal,
      fetchFn: () =>
        new Promise((resolve) => {
          sharedFetchCount++;
          releaseFetch = () =>
            resolve({
              ok: true,
              status: 200,
              headers: { get: () => String(goodPayload.length) },
              body: new ReadableStream({
                start(c) {
                  c.enqueue(goodPayload);
                  c.close();
                }
              })
            });
        })
    });
    await delay(10);
    const p2 = ensureManagedCloudflared({
      storageDir: sharedStorage,
      platform: 'linux',
      arch: 'x64',
      signal: ac2.signal,
      onProgress: (p) => p2Progress.push(p)
    });
    ac1.abort();
    await assert.rejects(() => p1, /abort/i);
    releaseFetch();
    const sharedPath = await p2;
    assert.equal(sharedFetchCount, 1);
    assert.equal(sharedPath, getManagedCloudflaredPath(sharedStorage, 'linux'));
    assert.ok(p2Progress.some((p) => p.stage === 'downloading' && p.percent === 100));

    // 6. System cloudflared failure auto-installs & falls back to managed cloudflared
    const spawnedCommands = [];
    const sysFallbackMgr = new TunnelManager({
      existsSync: (p) => p === '/opt/homebrew/bin/cloudflared',
      env: { PATH: '/usr/bin' },
      ensureManagedCloudflared: async () => '/managed/bin/cloudflared',
      spawnProcess: (cmd) => {
        spawnedCommands.push(cmd);
        const proc = makeFakeChildProcess();
        if (cmd === '/opt/homebrew/bin/cloudflared') {
          setImmediate(() => proc.emit('exit', 1, null));
        } else {
          setImmediate(() =>
            proc.stderr.emit('data', Buffer.from('INF | https://managed-healed.trycloudflare.com |\n'))
          );
        }
        return proc;
      }
    });
    const sysHealedState = await sysFallbackMgr.start({
      port: 4301,
      token: 'tokheal',
      managedCloudflaredPath: '/managed/bin/cloudflared',
      autoInstallCloudflared: true
    });
    assert.deepEqual(spawnedCommands, ['/opt/homebrew/bin/cloudflared', '/managed/bin/cloudflared']);
    assert.equal(sysHealedState.status, 'connected');
    assert.equal(sysHealedState.provider, 'cloudflared');
    assert.equal(sysHealedState.url, 'https://managed-healed.trycloudflare.com/?token=tokheal');
    await sysFallbackMgr.stop();

    // 7. buildNonInteractiveSshArgs & resolveSshBinary + automatic SSH fallback on cloudflared failure
    const sshArgs = buildNonInteractiveSshArgs(4567, '/tmp/orcal/ssh_known_hosts');
    assert.ok(sshArgs.includes('-T') && sshArgs.includes('-n'));
    assert.ok(sshArgs.includes('StrictHostKeyChecking=accept-new'));
    assert.ok(sshArgs.includes('UserKnownHostsFile=/tmp/orcal/ssh_known_hosts'));
    assert.ok(sshArgs.includes('NumberOfPasswordPrompts=0'));
    assert.ok(sshArgs.includes('ExitOnForwardFailure=yes'));
    assert.ok(sshArgs.includes('80:127.0.0.1:4567'));
    assert.equal(sshArgs.at(-1), 'nokey@localhost.run');

    assert.equal(
      resolveSshBinary({
        existsSync: (p) => p === '/usr/bin/ssh',
        env: { PATH: '/nonexistent' },
        platform: 'darwin'
      }),
      '/usr/bin/ssh'
    );

    let capturedSshArgs;
    const sshFallbackMgr = new TunnelManager({
      existsSync: (p) => p === '/opt/homebrew/bin/cloudflared' || p === '/usr/bin/ssh',
      env: { PATH: '/usr/bin' },
      spawnProcess: (cmd, args) => {
        const proc = makeFakeChildProcess();
        if (cmd.includes('cloudflared')) {
          setImmediate(() => {
            proc.stderr.emit('data', Buffer.from('ERR failed to dial tcp 198.41.192.7:7844: i/o timeout\n'));
            setImmediate(() => proc.emit('exit', 1, null));
          });
        } else {
          capturedSshArgs = args;
          setImmediate(() => {
            proc.stdout.emit(
              'data',
              Buffer.from(
                [
                  'Connect to http://localhost.run or https://localhost.run/docs/forever-free/',
                  'Manage tunnels at https://admin.localhost.run/',
                  'abc123xyz.lhr.life tunneled with tls termination, https://abc123xyz.lhr.life'
                ].join('\n') + '\n'
              )
            );
          });
        }
        return proc;
      }
    });
    const sshState = await sshFallbackMgr.start({
      port: 4302,
      token: 'tokssh',
      autoSshFallback: true,
      sshKnownHostsPath: '/tmp/orcal/ssh_known_hosts'
    });
    assert.equal(sshState.status, 'connected');
    assert.equal(sshState.provider, 'ssh');
    assert.equal(sshState.url, 'https://abc123xyz.lhr.life/?token=tokssh');
    assert.ok(capturedSshArgs.includes('StrictHostKeyChecking=accept-new'));
    assert.ok(capturedSshArgs.includes('UserKnownHostsFile=/tmp/orcal/ssh_known_hosts'));
    await sshFallbackMgr.stop();

    // 8. waitForCloudflaredReachable ignores 404/405 (e.g. api.trycloudflare.com) and resolves on 401
    const statusSeq = [405, 404, 530, 401];
    let statusIdx = 0;
    await waitForCloudflaredReachable(
      'https://status-filter.trycloudflare.com',
      new AbortController().signal,
      async () => ({ status: statusSeq[statusIdx++] }),
      5
    );
    assert.equal(statusIdx, 4);

    // 9. Space-safe UserKnownHostsFile, PubkeyAuthentication=no, banner-safe SSH URL extraction & port-443 fallback
    assert.equal(
      formatOpenSshOptionPath('/Users/test/Library/Application Support/Code/ssh_known_hosts'),
      '"/Users/test/Library/Application Support/Code/ssh_known_hosts"'
    );
    const spacedSshArgs = buildNonInteractiveSshArgs(
      4568,
      '/Users/test/Library/Application Support/Code/ssh_known_hosts'
    );
    assert.ok(spacedSshArgs.includes('PubkeyAuthentication=no'));
    assert.ok(
      spacedSshArgs.includes(
        'UserKnownHostsFile="/Users/test/Library/Application Support/Code/ssh_known_hosts"'
      )
    );

    const bannerOnly = [
      'Welcome to localhost.run!',
      'Follow your favourite https://twitter.com/localhost_run',
      '(If you get a permission denied error check the faq for how to connect with a key or',
      'see http://localhost.run/docs/forever-free/)'
    ].join('\n');
    assert.equal(extractSshTunnelUrl(bannerOnly), undefined);
    assert.equal(
      extractSshTunnelUrl(
        `${bannerOnly}\nrand99.lhr.rocks tunneled with tls termination, https://rand99.lhr.rocks`
      ),
      'https://rand99.lhr.rocks'
    );
    assert.equal(
      extractSshTunnelUrl('rand77.app.lhr.life tunneled with tls termination, https://rand77.app.lhr.life'),
      'https://rand77.app.lhr.life'
    );
    assert.equal(
      extractSshTunnelUrl('myid.lhrtunnel.link tunneled with tls termination, https://myid.lhrtunnel.link'),
      'https://myid.lhrtunnel.link'
    );
    assert.equal(
      extractSshTunnelUrl('{"type":"run.localhost.tunnel.registered","data":{"address":"json-123.app.lhr.life"}}'),
      'https://json-123.app.lhr.life'
    );

    // Primary localhost.run fails (and banner FAQ text must NOT be misreported as Permission denied)
    // -> automatically falls back to port-443 Pinggy SSH tunnel
    const sshAttempts = [];
    const dualSshMgr = new TunnelManager({
      existsSync: (p) => p === '/usr/bin/ssh',
      env: { PATH: '/usr/bin' },
      spawnProcess: (_cmd, args) => {
        sshAttempts.push(args);
        const proc = makeFakeChildProcess();
        if (args.includes('nokey@localhost.run')) {
          setImmediate(() => {
            proc.stdout.emit('data', Buffer.from(`${bannerOnly}\n`));
            setImmediate(() => proc.emit('exit', 255, null));
          });
        } else {
          setImmediate(() => {
            proc.stdout.emit(
              'data',
              Buffer.from('HTTP/HTTPS Tunnel:\nhttps://test-443.a.pinggy.link\n')
            );
          });
        }
        return proc;
      }
    });
    const dualSshState = await dualSshMgr.start({
      port: 4303,
      token: 'tokpinggy',
      autoSshFallback: true,
      sshKnownHostsPath: '/Users/test/Library/Application Support/Code/ssh_known_hosts'
    });
    assert.equal(sshAttempts.length, 2);
    assert.ok(sshAttempts[1].includes('-p') && sshAttempts[1].includes('443'));
    assert.equal(sshAttempts[1].at(-1), 'a.pinggy.io');
    assert.equal(dualSshState.status, 'connected');
    assert.equal(dualSshState.provider, 'ssh');
    assert.equal(dualSshState.url, 'https://test-443.a.pinggy.link/?token=tokpinggy');
    await dualSshMgr.stop();

    // Verify SSH banner FAQ line is not misreported when both SSH stages fail
    const bothSshFailMgr = new TunnelManager({
      existsSync: (p) => p === '/usr/bin/ssh',
      env: { PATH: '/usr/bin' },
      spawnProcess: () => {
        const proc = makeFakeChildProcess();
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(`${bannerOnly}\n`));
          setImmediate(() => proc.emit('exit', 255, null));
        });
        return proc;
      }
    });
    const bothFailState = await bothSshFailMgr.start({
      port: 4304,
      token: 'tokbothfail',
      autoSshFallback: true
    });
    assert.equal(bothFailState.status, 'error');
    assert.equal(bothFailState.provider, 'ssh');
    assert.ok(!bothFailState.error.includes('If you get a permission denied'));
    await bothSshFailMgr.stop();

    // 10. cloudflared exit code 1 with generic ERR line surfaces the ERR message
    const cfGenericErrMgr = new TunnelManager({
      existsSync: (p) => p === '/opt/homebrew/bin/cloudflared',
      env: { PATH: '/usr/bin' },
      spawnProcess: () => {
        const proc = makeFakeChildProcess();
        setImmediate(() => {
          proc.stderr.emit(
            'data',
            Buffer.from('2026-12-14T06:00:00Z ERR Cannot establish edge connection: stream canceled\n')
          );
          setImmediate(() => proc.emit('exit', 1, null));
        });
        return proc;
      }
    });
    const cfGenericErr = await cfGenericErrMgr.start({ port: 4305, token: 'tokcferr' });
    assert.equal(cfGenericErr.status, 'error');
    assert.match(cfGenericErr.error, /Cannot establish edge connection: stream canceled/);
    await cfGenericErrMgr.stop();
  } finally {
    resetVerifiedCloudflaredCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Runner
// ============================================================================

async function runAll() {
  let passed = 0;
  for (const { name, fn } of suites) {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  }
  console.log(`Orcal remote unit tests passed (${passed}/${suites.length}).`);
}

if (require.main === module) {
  let completed = false;
  process.on('beforeExit', () => {
    if (!completed) {
      console.error('Test runner drained event loop before completing all suites!');
      process.exitCode = 1;
    }
  });
  runAll()
    .then(() => {
      completed = true;
    })
    .catch((error) => {
      completed = true;
      console.error(error);
      process.exitCode = 1;
    });
}

module.exports = { decodeQrSvg, decodeQrMatrix, extractMatrixFromQrSvg, runAll };
