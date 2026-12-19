/**
 * Pure TypeScript ISO/IEC 18004 QR Code encoder (Byte mode, EC Level M, Versions 1-10).
 * Zero external dependencies — emits crisp scannable SVG and data URLs for PromptPay payloads.
 */

interface VersionSpec {
  version: number;
  size: number;
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  numBlocksG1: number;
  dataCodewordsG1: number;
  numBlocksG2: number;
  dataCodewordsG2: number;
  alignmentCoords: readonly number[];
  maxBytes: number;
}

const VERSION_SPECS_M: readonly VersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, ecCodewordsPerBlock: 10, numBlocksG1: 1, dataCodewordsG1: 16, numBlocksG2: 0, dataCodewordsG2: 0, alignmentCoords: [], maxBytes: 14 },
  { version: 2, size: 25, totalCodewords: 44, ecCodewordsPerBlock: 16, numBlocksG1: 1, dataCodewordsG1: 28, numBlocksG2: 0, dataCodewordsG2: 0, alignmentCoords: [6, 18], maxBytes: 26 },
  { version: 3, size: 29, totalCodewords: 70, ecCodewordsPerBlock: 26, numBlocksG1: 1, dataCodewordsG1: 44, numBlocksG2: 0, dataCodewordsG2: 0, alignmentCoords: [6, 22], maxBytes: 42 },
  { version: 4, size: 33, totalCodewords: 100, ecCodewordsPerBlock: 18, numBlocksG1: 2, dataCodewordsG1: 32, numBlocksG2: 0, dataCodewordsG2: 0, alignmentCoords: [6, 26], maxBytes: 62 },
  { version: 5, size: 37, totalCodewords: 134, ecCodewordsPerBlock: 24, numBlocksG1: 2, dataCodewordsG1: 43, numBlocksG2: 0, dataCodewordsG2: 0, alignmentCoords: [6, 30], maxBytes: 84 },
  { version: 6, size: 41, totalCodewords: 172, ecCodewordsPerBlock: 16, numBlocksG1: 4, dataCodewordsG1: 27, numBlocksG2: 0, dataCodewordsG2: 0, alignmentCoords: [6, 34], maxBytes: 106 },
  { version: 7, size: 45, totalCodewords: 196, ecCodewordsPerBlock: 18, numBlocksG1: 4, dataCodewordsG1: 31, numBlocksG2: 0, dataCodewordsG2: 0, alignmentCoords: [6, 22, 38], maxBytes: 122 },
  { version: 8, size: 49, totalCodewords: 242, ecCodewordsPerBlock: 22, numBlocksG1: 2, dataCodewordsG1: 38, numBlocksG2: 2, dataCodewordsG2: 39, alignmentCoords: [6, 24, 42], maxBytes: 152 },
  { version: 9, size: 53, totalCodewords: 292, ecCodewordsPerBlock: 22, numBlocksG1: 3, dataCodewordsG1: 36, numBlocksG2: 2, dataCodewordsG2: 37, alignmentCoords: [6, 26, 46], maxBytes: 180 },
  { version: 10, size: 57, totalCodewords: 346, ecCodewordsPerBlock: 26, numBlocksG1: 4, dataCodewordsG1: 43, numBlocksG2: 1, dataCodewordsG2: 44, alignmentCoords: [6, 28, 50], maxBytes: 213 },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D).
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
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j++) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function pushBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalDataCodewords =
    spec.numBlocksG1 * spec.dataCodewordsG1 +
    spec.numBlocksG2 * spec.dataCodewordsG2;
  const maxBits = totalDataCodewords * 8;
  const bits: number[] = [];

  // Byte mode indicator: 0100
  pushBits(bits, 0b0100, 4);
  const countBits = spec.version >= 10 ? 16 : 8;
  pushBits(bits, bytes.length, countBits);
  for (const b of bytes) {
    pushBits(bits, b, 8);
  }

  // Terminator (up to 4 zero bits)
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(bits, 0, terminator);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(totalDataCodewords);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | bits[i + j]!;
    }
    codewords[idx++] = byte;
  }

  // Alternating pad bytes 0xEC, 0x11
  let padToggle = true;
  while (idx < totalDataCodewords) {
    codewords[idx++] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }
  return codewords;
}

function interleaveCodewords(
  dataCodewords: Uint8Array,
  spec: VersionSpec,
): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let b = 0; b < spec.numBlocksG1; b++) {
    const block = dataCodewords.subarray(offset, offset + spec.dataCodewordsG1);
    offset += spec.dataCodewordsG1;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecCodewordsPerBlock));
  }
  for (let b = 0; b < spec.numBlocksG2; b++) {
    const block = dataCodewords.subarray(offset, offset + spec.dataCodewordsG2);
    offset += spec.dataCodewordsG2;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecCodewordsPerBlock));
  }

  const out = new Uint8Array(spec.totalCodewords);
  let outIdx = 0;
  const maxDataLen = Math.max(spec.dataCodewordsG1, spec.dataCodewordsG2);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out[outIdx++] = block[i]!;
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i++) {
    for (const block of eccBlocks) {
      out[outIdx++] = block[i]!;
    }
  }
  return out;
}

function setModule(
  modules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  x: number,
  y: number,
  dark: boolean,
): void {
  const idx = y * size + x;
  modules[idx] = dark ? 1 : 0;
  reserved[idx] = 1;
}

function drawFinderPattern(
  modules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  cx: number,
  cy: number,
): void {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const dark = dist !== 2 && dist !== 4;
      setModule(modules, reserved, size, x, y, dark);
    }
  }
}

function drawAlignmentPattern(
  modules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  cx: number,
  cy: number,
): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setModule(modules, reserved, size, cx + dx, cy + dy, dist !== 1);
    }
  }
}

function buildFormatBits(mask: number): number {
  // EC Level M = 00
  const data = (0b00 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function buildVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function drawFormatInfo(
  modules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  mask: number,
): void {
  const bits = buildFormatBits(mask);
  // First copy around top-left finder
  for (let i = 0; i <= 5; i++) setModule(modules, reserved, size, 8, i, ((bits >>> i) & 1) === 1);
  setModule(modules, reserved, size, 8, 7, ((bits >>> 6) & 1) === 1);
  setModule(modules, reserved, size, 8, 8, ((bits >>> 7) & 1) === 1);
  setModule(modules, reserved, size, 7, 8, ((bits >>> 8) & 1) === 1);
  for (let i = 9; i < 15; i++) setModule(modules, reserved, size, 14 - i, 8, ((bits >>> i) & 1) === 1);

  // Second copy across bottom-left and top-right
  for (let i = 0; i < 8; i++) setModule(modules, reserved, size, size - 1 - i, 8, ((bits >>> i) & 1) === 1);
  for (let i = 8; i < 15; i++) setModule(modules, reserved, size, 8, size - 15 + i, ((bits >>> i) & 1) === 1);
}

function drawVersionInfo(
  modules: Uint8Array,
  reserved: Uint8Array,
  spec: VersionSpec,
): void {
  if (spec.version < 7) return;
  const bits = buildVersionBits(spec.version);
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = spec.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setModule(modules, reserved, spec.size, a, b, dark);
    setModule(modules, reserved, spec.size, b, a, dark);
  }
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return false;
  }
}

function computePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;
  // Rule 1: runs of 5+ same color in rows and cols
  for (let y = 0; y < size; y++) {
    let run = 1;
    for (let x = 1; x < size; x++) {
      if (modules[y * size + x] === modules[y * size + x - 1]) {
        run++;
      } else {
        if (run >= 5) penalty += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) penalty += 3 + (run - 5);
  }
  for (let x = 0; x < size; x++) {
    let run = 1;
    for (let y = 1; y < size; y++) {
      if (modules[y * size + x] === modules[(y - 1) * size + x]) {
        run++;
      } else {
        if (run >= 5) penalty += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) penalty += 3 + (run - 5);
  }
  // Rule 2: 2x2 blocks of same color
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y * size + x];
      if (
        c === modules[y * size + x + 1] &&
        c === modules[(y + 1) * size + x] &&
        c === modules[(y + 1) * size + x + 1]
      ) {
        penalty += 3;
      }
    }
  }
  // Rule 4: dark module balance
  let darkCount = 0;
  for (let i = 0; i < modules.length; i++) {
    if (modules[i] === 1) darkCount++;
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;
  return penalty;
}

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS_M.find((s) => bytes.length <= s.maxBytes);
  if (!spec) {
    throw new RangeError(
      `QR payload too long for Versions 1-10 (EC-M): ${bytes.length} bytes`,
    );
  }

  const size = spec.size;
  const baseModules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);

  drawFinderPattern(baseModules, reserved, size, 3, 3);
  drawFinderPattern(baseModules, reserved, size, size - 4, 3);
  drawFinderPattern(baseModules, reserved, size, 3, size - 4);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setModule(baseModules, reserved, size, i, 6, i % 2 === 0);
    setModule(baseModules, reserved, size, 6, i, i % 2 === 0);
  }

  // Alignment patterns (skip corners overlapping finder patterns)
  const coords = spec.alignmentCoords;
  for (let i = 0; i < coords.length; i++) {
    for (let j = 0; j < coords.length; j++) {
      const isCorner =
        (i === 0 && j === 0) ||
        (i === 0 && j === coords.length - 1) ||
        (i === coords.length - 1 && j === 0);
      if (!isCorner) {
        drawAlignmentPattern(baseModules, reserved, size, coords[i]!, coords[j]!);
      }
    }
  }

  // Dark module
  setModule(baseModules, reserved, size, 8, size - 8, true);

  // Reserve format info + draw version info
  drawFormatInfo(baseModules, reserved, size, 0);
  drawVersionInfo(baseModules, reserved, spec);

  // Place codeword bits in zigzag scan
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const fullCodewords = interleaveCodewords(dataCodewords, spec);
  const totalBits = fullCodewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (let colOffset = 0; colOffset < 2; colOffset++) {
        const x = rightCol - colOffset;
        const idx = y * size + x;
        if (reserved[idx] === 1) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const byte = fullCodewords[bitIdx >>> 3]!;
          dark = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1;
        }
        baseModules[idx] = dark ? 1 : 0;
        bitIdx++;
      }
    }
    upward = !upward;
  }

  // Evaluate masks 0..7 and select lowest penalty
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(baseModules);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const idx = y * size + x;
        if (reserved[idx] === 0 && maskBit(mask, x, y)) {
          candidate[idx] = candidate[idx]! ^ 1;
        }
      }
    }
    const fmtReserved = new Uint8Array(reserved);
    drawFormatInfo(candidate, fmtReserved, size, mask);
    const penalty = computePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  void bestMask;
  return { version: spec.version, size, modules: bestModules };
}

export function renderQrSvg(
  payload: string,
  options?: { quietZone?: number; moduleSize?: number },
): string {
  const quietZone = options?.quietZone ?? 4;
  const moduleSize = options?.moduleSize ?? 6;
  const matrix = encodeQrMatrix(payload);
  const viewSize = (matrix.size + quietZone * 2) * moduleSize;

  const rects: string[] = [];
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (matrix.modules[y * matrix.size + x] === 1) {
        const px = (x + quietZone) * moduleSize;
        const py = (y + quietZone) * moduleSize;
        rects.push(`M${px},${py}h${moduleSize}v${moduleSize}h-${moduleSize}z`);
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" ` +
    `width="${viewSize}" height="${viewSize}" shape-rendering="crispEdges">` +
    `<rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/>` +
    `<path d="${rects.join("")}" fill="#000000"/></svg>`
  );
}

export function renderQrSvgDataUrl(payload: string): string {
  const svg = renderQrSvg(payload);
  const b64 = Buffer.from(svg, "utf8").toString("base64");
  return `data:image/svg+xml;base64,${b64}`;
}
