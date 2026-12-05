/**
 * Pure TypeScript ISO/IEC 18004 QR Code encoder (Byte mode, UTF-8, ECC L/M, Versions 1-15).
 * Zero external requests, renders crisp inline SVG suitable for offline CSP-strict MCP Apps.
 */

export type QrEccLevel = 'L' | 'M';

interface EcSpec {
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
}

// ISO/IEC 18004 Table 9 for Versions 1..15 at ECC L and ECC M
const EC_SPECS: Record<QrEccLevel, ReadonlyArray<EcSpec>> = {
  L: [
    { ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0 }, // V1
    { ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0 }, // V2
    { ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0 }, // V3
    { ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0 }, // V4
    { ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0 }, // V5
    { ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0 }, // V6
    { ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0 }, // V7
    { ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0 }, // V8
    { ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0 }, // V9
    { ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69 }, // V10
    { ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0 }, // V11
    { ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93 }, // V12
    { ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0 }, // V13
    { ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116 }, // V14
    { ecPerBlock: 22, g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88 }, // V15
  ],
  M: [
    { ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0 }, // V1
    { ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0 }, // V2
    { ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0 }, // V3
    { ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0 }, // V4
    { ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0 }, // V5
    { ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0 }, // V6
    { ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0 }, // V7
    { ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39 }, // V8
    { ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37 }, // V9
    { ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44 }, // V10
    { ecPerBlock: 30, g1Blocks: 1, g1Data: 50, g2Blocks: 4, g2Data: 51 }, // V11
    { ecPerBlock: 22, g1Blocks: 6, g1Data: 36, g2Blocks: 2, g2Data: 37 }, // V12
    { ecPerBlock: 22, g1Blocks: 8, g1Data: 37, g2Blocks: 1, g2Data: 38 }, // V13
    { ecPerBlock: 24, g1Blocks: 4, g1Data: 40, g2Blocks: 5, g2Data: 41 }, // V14
    { ecPerBlock: 24, g1Blocks: 5, g1Data: 41, g2Blocks: 5, g2Data: 42 }, // V15
  ],
};

// Alignment pattern center positions for Versions 1..15 (ISO/IEC 18004 Annex E)
const ALIGNMENT_CENTERS: ReadonlyArray<ReadonlyArray<number>> = [
  [], // V1
  [6, 18], // V2
  [6, 22], // V3
  [6, 26], // V4
  [6, 30], // V5
  [6, 34], // V6
  [6, 22, 38], // V7
  [6, 24, 42], // V8
  [6, 26, 46], // V9
  [6, 28, 50], // V10
  [6, 30, 54], // V11
  [6, 32, 58], // V12
  [6, 34, 62], // V13
  [6, 26, 46, 66], // V14
  [6, 26, 48, 70], // V15
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = buildRsGenerator(ecLen);
  const work = new Uint8Array(data.length + ecLen);
  work.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const factor = work[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        work[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return work.slice(data.length);
}

function pushBits(bits: number[], val: number, len: number): void {
  for (let i = len - 1; i >= 0; i -= 1) {
    bits.push((val >>> i) & 1);
  }
}

function chooseVersion(byteLen: number, ecc: QrEccLevel): { version: number; spec: EcSpec } {
  const specs = EC_SPECS[ecc];
  for (let idx = 0; idx < specs.length; idx += 1) {
    const version = idx + 1;
    const spec = specs[idx];
    const totalDataCw = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
    const countBits = version >= 10 ? 16 : 8;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= totalDataCw * 8) {
      return { version, spec };
    }
  }
  throw new Error(`输入内容过长（${byteLen} 字节），超出二维码容量上限`);
}

function encodeDataCodewords(bytes: Uint8Array, version: number, spec: EcSpec): Uint8Array {
  const totalDataCw = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
  const maxBits = totalDataCw * 8;
  const bits: number[] = [];

  // Mode indicator: Byte (0100)
  pushBits(bits, 0b0100, 4);
  // Character count indicator
  pushBits(bits, bytes.length, version >= 10 ? 16 : 8);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bits, bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i += 1) bits.push(0);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  // Pad codewords alternating 0xEC, 0x11
  const out = new Uint8Array(totalDataCw);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i += 1) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) {
      b = (b << 1) | bits[i * 8 + k];
    }
    out[i] = b;
  }
  const padBytes = [0xec, 0x11];
  for (let i = byteCount; i < totalDataCw; i += 1) {
    out[i] = padBytes[(i - byteCount) % 2];
  }
  return out;
}

function buildFinalBitStream(dataCw: Uint8Array, spec: EcSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.g1Blocks; i += 1) {
    const block = dataCw.slice(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i += 1) {
    const block = dataCw.slice(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecPerBlock));
  }

  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  const totalBytes = dataCw.length + (spec.g1Blocks + spec.g2Blocks) * spec.ecPerBlock;
  const interleaved = new Uint8Array(totalBytes);
  let pos = 0;

  for (let col = 0; col < maxDataLen; col += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      if (col < dataBlocks[b].length) {
        interleaved[pos] = dataBlocks[b][col];
        pos += 1;
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (let b = 0; b < ecBlocks.length; b += 1) {
      interleaved[pos] = ecBlocks[b][col];
      pos += 1;
    }
  }
  return interleaved;
}

function createFunctionMatrix(version: number): {
  size: number;
  modules: Uint8Array;
  isFunc: Uint8Array;
} {
  const size = 17 + 4 * version;
  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    isFunc[idx] = 1;
  };

  // Finder patterns + 1-module white separator
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version - 1];
  for (const cr of centers) {
    for (const cc of centers) {
      const overlapsFinder =
        (cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 9) || (cr >= size - 9 && cc <= 8);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i <= size - 9; i += 1) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Reserve format info areas
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }

  // Version info (V7+)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const verBits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((verBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { size, modules, isFunc };
}

function drawFormatInfo(modules: Uint8Array, size: number, ecc: QrEccLevel, mask: number): void {
  const eccBits = ecc === 'L' ? 1 : 0; // L=01, M=00
  const data = (eccBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  const setBit = (r: number, c: number, bitIdx: number) => {
    modules[r * size + c] = (bits >>> bitIdx) & 1;
  };

  // Copy 1 around top-left finder (bit 0 at (0,8) .. bit 14 at (8,0))
  for (let i = 0; i <= 5; i += 1) setBit(i, 8, i);
  setBit(7, 8, 6);
  setBit(8, 8, 7);
  setBit(8, 7, 8);
  for (let i = 9; i < 15; i += 1) setBit(8, 14 - i, i);

  // Copy 2 around bottom-left & top-right finders
  for (let i = 0; i <= 7; i += 1) setBit(8, size - 1 - i, i);
  for (let i = 8; i < 15; i += 1) setBit(size - 15 + i, 8, i);
  modules[(size - 8) * size + 8] = 1; // Ensure dark module stays dark
}

function placeCodewords(modules: Uint8Array, isFunc: Uint8Array, size: number, codewords: Uint8Array): void {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = right - dc;
        const idx = r * size + c;
        if (isFunc[idx] === 0) {
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx += 1;
          }
          modules[idx] = bit;
        }
      }
    }
    upward = !upward;
  }
}

function maskMatches(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function countFinderPenaltyInLine(getBit: (i: number) => number, len: number): number {
  let score = 0;
  // Look for 1:1:3:1:1 pattern (1,0,1,1,1,0,1) preceded or followed by 4 zeros
  const checkAt = (start: number): boolean =>
    getBit(start) === 1 &&
    getBit(start + 1) === 0 &&
    getBit(start + 2) === 1 &&
    getBit(start + 3) === 1 &&
    getBit(start + 4) === 1 &&
    getBit(start + 5) === 0 &&
    getBit(start + 6) === 1;

  for (let i = 0; i <= len - 7; i += 1) {
    if (!checkAt(i)) continue;
    const before4 = i >= 4 && getBit(i - 1) === 0 && getBit(i - 2) === 0 && getBit(i - 3) === 0 && getBit(i - 4) === 0;
    const after4 =
      i + 10 < len && getBit(i + 7) === 0 && getBit(i + 8) === 0 && getBit(i + 9) === 0 && getBit(i + 10) === 0;
    if (before4 || after4) score += 40;
  }
  return score;
}

function evaluatePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;

  // N1: 5+ consecutive same-color modules in rows and columns
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const color = modules[r * size + c];
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const color = modules[r * size + c];
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // N2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // N3: finder-like patterns in rows & columns
  for (let r = 0; r < size; r += 1) {
    penalty += countFinderPenaltyInLine((i) => modules[r * size + i], size);
  }
  for (let c = 0; c < size; c += 1) {
    penalty += countFinderPenaltyInLine((i) => modules[i * size + c], size);
  }

  // N4: dark module balance around 50%
  let darkCount = 0;
  for (let i = 0; i < modules.length; i += 1) darkCount += modules[i];
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  ecc: QrEccLevel;
  modules: Uint8Array;
}

export function encodeQrMatrix(text: string, ecc: QrEccLevel = 'M'): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const { version, spec } = chooseVersion(bytes.length, ecc);
  const dataCw = encodeDataCodewords(bytes, version, spec);
  const codewords = buildFinalBitStream(dataCw, spec);

  const { size, modules: baseModules, isFunc } = createFunctionMatrix(version);
  placeCodewords(baseModules, isFunc, size, codewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(baseModules);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c;
        if (isFunc[idx] === 0 && maskMatches(mask, r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    drawFormatInfo(candidate, size, ecc, mask);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return { version, size, mask: bestMask, ecc, modules: bestModules };
}

/**
 * Generates an inline SVG string for the given payload.
 * Always keeps a light quiet zone (#ffffff) and dark foreground (#111827) for reliable phone camera scanning in any theme.
 */
export function renderQrSvg(
  text: string,
  opts?: { ecc?: QrEccLevel; quietZone?: number; className?: string },
): string {
  const ecc = opts?.ecc ?? 'M';
  const quiet = opts?.quietZone ?? 4;
  const qr = encodeQrMatrix(text, ecc);
  const total = qr.size + quiet * 2;

  const paths: string[] = [];
  for (let r = 0; r < qr.size; r += 1) {
    let runStart = -1;
    for (let c = 0; c <= qr.size; c += 1) {
      const dark = c < qr.size && qr.modules[r * qr.size + c] === 1;
      if (dark && runStart === -1) {
        runStart = c;
      } else if (!dark && runStart !== -1) {
        const len = c - runStart;
        paths.push(`M${runStart + quiet},${r + quiet}h${len}v1h-${len}z`);
        runStart = -1;
      }
    }
  }

  const safeClass = opts?.className ? opts.className.replace(/[^A-Za-z0-9_\-\s]/g, '').trim() : '';
  const cls = safeClass ? ` class="${safeClass}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg"${cls} viewBox="0 0 ${total} ${total}" role="img" aria-label="局域网预览二维码" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${paths.join('')}" fill="#111827"/></svg>`;
}
