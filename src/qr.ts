/**
 * Zero-dependency pure TypeScript ISO/IEC 18004 QR Code Model 2 encoder.
 *
 * Supports Byte mode (UTF-8), Error Correction Level M, and automatic minimum
 * version selection across Versions 1–20 (up to 666 UTF-8 bytes).
 *
 * Zero `vscode` imports so it works in both VS Code and standalone Node.
 */

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

export interface QrSvgOptions {
  margin?: number;
  moduleSize?: number;
}

interface VersionSpecM {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  alignmentCoords: readonly number[];
}

// ISO/IEC 18004 Table 9 (EC Level M) & Table E.1 (Alignment Pattern Centers)
const VERSION_SPECS_M: readonly VersionSpecM[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, alignmentCoords: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, alignmentCoords: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, alignmentCoords: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, alignmentCoords: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecPerBlock: 30, g1Blocks: 1, g1Data: 50, g2Blocks: 4, g2Data: 51, alignmentCoords: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecPerBlock: 22, g1Blocks: 6, g1Data: 36, g2Blocks: 2, g2Data: 37, alignmentCoords: [6, 32, 58] },
  { version: 13, totalCodewords: 532, ecPerBlock: 22, g1Blocks: 8, g1Data: 37, g2Blocks: 1, g2Data: 38, alignmentCoords: [6, 34, 62] },
  { version: 14, totalCodewords: 581, ecPerBlock: 24, g1Blocks: 4, g1Data: 40, g2Blocks: 5, g2Data: 41, alignmentCoords: [6, 26, 46, 66] },
  { version: 15, totalCodewords: 655, ecPerBlock: 24, g1Blocks: 5, g1Data: 41, g2Blocks: 5, g2Data: 42, alignmentCoords: [6, 26, 48, 70] },
  { version: 16, totalCodewords: 733, ecPerBlock: 28, g1Blocks: 7, g1Data: 45, g2Blocks: 3, g2Data: 46, alignmentCoords: [6, 26, 50, 74] },
  { version: 17, totalCodewords: 815, ecPerBlock: 28, g1Blocks: 10, g1Data: 46, g2Blocks: 1, g2Data: 47, alignmentCoords: [6, 30, 54, 78] },
  { version: 18, totalCodewords: 901, ecPerBlock: 26, g1Blocks: 9, g1Data: 43, g2Blocks: 4, g2Data: 44, alignmentCoords: [6, 30, 56, 82] },
  { version: 19, totalCodewords: 991, ecPerBlock: 26, g1Blocks: 3, g1Data: 44, g2Blocks: 11, g2Data: 45, alignmentCoords: [6, 30, 58, 86] },
  { version: 20, totalCodewords: 1085, ecPerBlock: 26, g1Blocks: 3, g1Data: 41, g2Blocks: 13, g2Data: 42, alignmentCoords: [6, 34, 62, 90] },
];

export const MAX_QR_UTF8_BYTES = 666;

// GF(256) lookup tables with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const generatorCache = new Map<number, Uint8Array>();

function getRsGeneratorPoly(ecCount: number): Uint8Array {
  const cached = generatorCache.get(ecCount);
  if (cached) return cached;

  // Polynomial represented from highest degree to lowest degree: [1, g_{ec-1}, ..., g_0]
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  generatorCache.set(ecCount, poly);
  return poly;
}

function computeRsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = getRsGeneratorPoly(ecCount);
  const work = new Uint8Array(data.length + ecCount);
  work.set(data, 0);

  for (let i = 0; i < data.length; i++) {
    const factor = work[i];
    if (factor !== 0) {
      for (let j = 1; j < gen.length; j++) {
        work[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return work.subarray(data.length);
}

function dataCapacityCodewords(spec: VersionSpecM): number {
  return spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
}

function maxByteCapacity(spec: VersionSpecM): number {
  const charCountBits = spec.version <= 9 ? 8 : 16;
  const totalDataBits = dataCapacityCodewords(spec) * 8;
  return Math.floor((totalDataBits - 4 - charCountBits) / 8);
}

function selectVersionSpec(byteLength: number): VersionSpecM {
  for (const spec of VERSION_SPECS_M) {
    if (byteLength <= maxByteCapacity(spec)) {
      return spec;
    }
  }
  throw new Error(
    `QR payload exceeds maximum Version 20-M capacity (${MAX_QR_UTF8_BYTES} UTF-8 bytes, got ${byteLength} bytes).`
  );
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpecM): Uint8Array {
  const dataCodewords = dataCapacityCodewords(spec);
  const totalDataBits = dataCodewords * 8;
  const charCountBits = spec.version <= 9 ? 8 : 16;
  const bits: number[] = [];

  const pushBits = (value: number, bitCount: number): void => {
    for (let i = bitCount - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };

  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  // Character count indicator (8 bits for V1-9, 16 bits for V10-20)
  pushBits(bytes.length, charCountBits);
  // UTF-8 payload bytes
  for (const byte of bytes) {
    pushBits(byte, 8);
  }
  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) {
    bits.push(0);
  }
  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const out = new Uint8Array(dataCodewords);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let b = 0;
    for (let bit = 0; bit < 8; bit++) {
      b = (b << 1) | bits[i * 8 + bit];
    }
    out[i] = b;
  }

  // Pad codewords alternating 0xEC and 0x11
  let padIdx = 0;
  for (let i = byteCount; i < dataCodewords; i++) {
    out[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx++;
  }

  return out;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: VersionSpecM): number[] {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i++) {
    const block = dataCodewords.subarray(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const block = dataCodewords.subarray(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecPerBlock));
  }

  const interleaved: number[] = [];
  const maxDataLen = spec.g2Blocks > 0 ? spec.g2Data : spec.g1Data;
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        interleaved.push(block[i]);
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      interleaved.push(ec[i]);
    }
  }

  // Convert codewords to MSB-first bit stream
  const allBits: number[] = [];
  for (const cw of interleaved) {
    for (let bit = 7; bit >= 0; bit--) {
      allBits.push((cw >>> bit) & 1);
    }
  }
  return allBits;
}

function createGrid<T>(size: number, fill: T): T[][] {
  return Array.from({ length: size }, () => Array<T>(size).fill(fill));
}

function placeFinderAndSeparator(
  modules: boolean[][],
  isFunction: boolean[][],
  top: number,
  left: number,
  size: number
): void {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      isFunction[r][c] = true;
      if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        modules[r][c] = dist !== 2;
      } else {
        modules[r][c] = false;
      }
    }
  }
}

function placeAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number
): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const r = centerRow + dr;
      const c = centerCol + dc;
      isFunction[r][c] = true;
      modules[r][c] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
    }
  }
}

function drawFunctionPatterns(spec: VersionSpecM): {
  modules: boolean[][];
  isFunction: boolean[][];
} {
  const size = 17 + 4 * spec.version;
  const modules = createGrid(size, false);
  const isFunction = createGrid(size, false);

  // Finder patterns + 1-module separators
  placeFinderAndSeparator(modules, isFunction, 0, 0, size);
  placeFinderAndSeparator(modules, isFunction, 0, size - 7, size);
  placeFinderAndSeparator(modules, isFunction, size - 7, 0, size);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    modules[6][i] = dark;
    isFunction[6][i] = true;
    modules[i][6] = dark;
    isFunction[i][6] = true;
  }

  // Alignment patterns
  const coords = spec.alignmentCoords;
  for (const r of coords) {
    for (const c of coords) {
      const overlapsFinder =
        (r === 6 && c === 6) ||
        (r === 6 && c === size - 7) ||
        (r === size - 7 && c === 6);
      if (!overlapsFinder) {
        placeAlignmentPattern(modules, isFunction, r, c);
      }
    }
  }

  // Dark module at (4 * version + 9, 8)
  modules[4 * spec.version + 9][8] = true;
  isFunction[4 * spec.version + 9][8] = true;

  // Reserve Format Information areas
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      isFunction[8][i] = true;
      isFunction[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunction[8][size - 1 - i] = true;
    if (i < 7) {
      isFunction[size - 1 - i][8] = true;
    }
  }

  // Draw Version Information (Golay(18, 6)) for Versions 7–20
  if (spec.version >= 7) {
    let rem = spec.version << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) {
        rem ^= 0x1f25 << (i - 12);
      }
    }
    const versionBits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((versionBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      modules[a][b] = bit;
      isFunction[a][b] = true;
      modules[b][a] = bit;
      isFunction[b][a] = true;
    }
  }

  return { modules, isFunction };
}

function placeDataBits(
  modules: boolean[][],
  isFunction: boolean[][],
  allBits: readonly number[]
): void {
  const size = modules.length;
  let bitIdx = 0;
  let dir = -1; // -1 = upward, +1 = downward

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) {
      rightCol--;
    }
    for (let step = 0; step < size; step++) {
      const row = dir === -1 ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = rightCol - dx;
        if (!isFunction[row][col]) {
          modules[row][col] = bitIdx < allBits.length ? allBits[bitIdx] === 1 : false;
          bitIdx++;
        }
      }
    }
    dir = -dir;
  }
}

function isMaskBitSet(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: throw new RangeError(`Invalid QR mask pattern: ${mask}`);
  }
}

function drawFormatInfo(modules: boolean[][], mask: number): void {
  const size = modules.length;
  // EC Level M = 00 (2 bits) + 3-bit mask pattern
  const data = (0b00 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  const formatBits = ((data << 10) | rem) ^ 0x5412;

  const bitAt = (bitIndex: number): boolean => ((formatBits >>> bitIndex) & 1) === 1;

  // Copy 1 (around top-left finder): bit 14 at (8, 0) .. bit 0 at (0, 8)
  for (let i = 0; i <= 5; i++) modules[8][i] = bitAt(14 - i);
  modules[8][7] = bitAt(8);
  modules[8][8] = bitAt(7);
  modules[7][8] = bitAt(6);
  for (let i = 0; i <= 5; i++) modules[5 - i][8] = bitAt(5 - i);

  // Copy 2 (bottom-left and top-right)
  for (let i = 0; i <= 6; i++) modules[size - 1 - i][8] = bitAt(14 - i);
  for (let i = 0; i <= 7; i++) modules[8][size - 8 + i] = bitAt(7 - i);
}

function applyMask(
  baseModules: boolean[][],
  isFunction: boolean[][],
  mask: number
): boolean[][] {
  const size = baseModules.length;
  const masked = baseModules.map((row, r) =>
    row.map((val, c) => (isFunction[r][c] ? val : val !== isMaskBitSet(mask, r, c)))
  );
  drawFormatInfo(masked, mask);
  return masked;
}

function scoreLinePenaltyN1AndN3(line: readonly boolean[]): number {
  const len = line.length;
  let penalty = 0;

  // N1: runs of 5 or more same-colored modules
  let runColor = line[0];
  let runLen = 1;
  for (let i = 1; i < len; i++) {
    if (line[i] === runColor) {
      runLen++;
    } else {
      if (runLen >= 5) {
        penalty += 3 + (runLen - 5);
      }
      runColor = line[i];
      runLen = 1;
    }
  }
  if (runLen >= 5) {
    penalty += 3 + (runLen - 5);
  }

  // N3: finder-like 1:1:3:1:1 ratio with 4 light modules on either side
  // Patterns: 10111010000 and 00001011101
  for (let i = 0; i <= len - 11; i++) {
    const matchA =
      line[i] &&
      !line[i + 1] &&
      line[i + 2] &&
      line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      !line[i + 7] &&
      !line[i + 8] &&
      !line[i + 9] &&
      !line[i + 10];
    const matchB =
      !line[i] &&
      !line[i + 1] &&
      !line[i + 2] &&
      !line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      line[i + 7] &&
      line[i + 8] &&
      !line[i + 9] &&
      line[i + 10];
    if (matchA || matchB) {
      penalty += 40;
    }
  }

  return penalty;
}

function computePenaltyScore(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let penalty = 0;

  // N1 & N3 on rows and columns
  const colLine = new Array<boolean>(size);
  for (let r = 0; r < size; r++) {
    penalty += scoreLinePenaltyN1AndN3(modules[r]);
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) {
      colLine[r] = modules[r][c];
    }
    penalty += scoreLinePenaltyN1AndN3(colLine);
  }

  // N2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c];
      if (
        modules[r][c + 1] === color &&
        modules[r + 1][c] === color &&
        modules[r + 1][c + 1] === color
      ) {
        penalty += 3;
      }
    }
  }

  // N4: proportion of dark modules relative to 50%
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 200 - total * 100) / (total * 10));
  penalty += k * 10;

  return penalty;
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 QR Code Model 2 matrix
 * using Byte mode and Error Correction Level M (Versions 1–20).
 */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersionSpec(bytes.length);
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const bitStream = interleaveBlocks(dataCodewords, spec);
  const { modules: baseModules, isFunction } = drawFunctionPatterns(spec);
  placeDataBits(baseModules, isFunction, bitStream);

  let bestModules = applyMask(baseModules, isFunction, 0);
  let bestPenalty = computePenaltyScore(bestModules);

  for (let mask = 1; mask < 8; mask++) {
    const candidate = applyMask(baseModules, isFunction, mask);
    const penalty = computePenaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size: baseModules.length,
    modules: bestModules,
  };
}

/**
 * Renders a UTF-8 string as a crisp high-contrast SVG QR code
 * (`#ffffff` quiet-zone background and a single `#000000` `<path>`).
 */
export function renderQrSvg(text: string, options: QrSvgOptions = {}): string {
  const margin =
    typeof options.margin === 'number' && Number.isFinite(options.margin) && options.margin >= 0
      ? Math.floor(options.margin)
      : 4;
  const moduleSize =
    typeof options.moduleSize === 'number' && Number.isFinite(options.moduleSize) && options.moduleSize > 0
      ? options.moduleSize
      : 6;

  const { size, modules } = encodeQrMatrix(text);
  const totalSize = (size + margin * 2) * moduleSize;
  const pathParts: string[] = [];

  for (let r = 0; r < size; r++) {
    const y = (r + margin) * moduleSize;
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        const x = (c + margin) * moduleSize;
        pathParts.push(`M${x} ${y}h${moduleSize}v${moduleSize}h-${moduleSize}z`);
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}" width="${totalSize}" height="${totalSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<path fill="#000000" d="${pathParts.join('')}"/>`,
    `</svg>`,
  ].join('');
}
