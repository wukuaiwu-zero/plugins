import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteFileSync } from '../shared/workspace';

export type VersionBumpPart = 'patch' | 'minor';

export interface ManifestBumpResult {
  manifestPath: string;
  prevVersionName: string;
  prevVersionCode: string;
  nextVersionName: string;
  nextVersionCode: string;
}

interface ValueSpan {
  start: number;
  end: number;
  value: string;
  quoted: boolean;
}

/**
 * Parses JSONC (supports UTF-8 BOM, // line comments, /* block comments * /, and trailing commas).
 */
export function parseJsonc(raw: string): Record<string, unknown> {
  const input = raw.replace(/^\uFEFF/, '');
  let result = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    result += ch;
    i += 1;
  }

  let out = '';
  inString = false;
  escaped = false;
  for (let k = 0; k < result.length; k += 1) {
    const ch = result[k];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = k + 1;
      while (j < result.length && /\s/.test(result[j])) j += 1;
      if (result[j] === '}' || result[j] === ']') continue;
    }
    out += ch;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

export function resolveManifestPath(projectDir: string): string | undefined {
  const srcManifest = path.join(projectDir, 'src', 'manifest.json');
  if (fs.existsSync(srcManifest)) return srcManifest;
  const rootManifest = path.join(projectDir, 'manifest.json');
  if (fs.existsSync(rootManifest)) return rootManifest;
  return undefined;
}

export function computeNextVersionName(current: string, part: VersionBumpPart): string {
  const trimmed = current.trim();
  const match = trimmed.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/);
  if (!match) {
    throw new Error(`无法解析当前 versionName "${current}"，请检查 manifest.json 格式（如 1.8.0）。`);
  }
  const major = Number.parseInt(match[1], 10);
  const minor = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;

  if (part === 'minor') {
    return `${major}.${minor + 1}.0`;
  }
  return `${major}.${minor}.${patch + 1}`;
}

function readJsonString(input: string, startQuoteIdx: number): { value: string; endQuoteIdx: number } {
  let i = startQuoteIdx + 1;
  let value = '';
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\\' && i + 1 < input.length) {
      value += ch + input[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value, endQuoteIdx: i };
    }
    value += ch;
    i += 1;
  }
  throw new Error('manifest.json 中存在未闭合的字符串引号。');
}

function skipWsAndComments(input: string, startIdx: number): number {
  let i = startIdx;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Finds exact raw character spans of top-level "versionName" and "versionCode" values
 * while ignoring comments, nested objects, and string contents.
 */
function findTopLevelVersionSpans(raw: string): {
  versionName?: ValueSpan;
  versionCode?: ValueSpan;
} {
  let i = raw.startsWith('\uFEFF') ? 1 : 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let expectingKey = false;
  let versionName: ValueSpan | undefined;
  let versionCode: ValueSpan | undefined;

  while (i < raw.length) {
    i = skipWsAndComments(raw, i);
    if (i >= raw.length) break;

    const ch = raw[i];
    if (ch === '{') {
      braceDepth += 1;
      expectingKey = braceDepth === 1 && bracketDepth === 0;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      expectingKey = false;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      expectingKey = false;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      expectingKey = false;
      i += 1;
      continue;
    }
    if (ch === ',') {
      expectingKey = braceDepth === 1 && bracketDepth === 0;
      i += 1;
      continue;
    }

    if (ch === '"') {
      const str = readJsonString(raw, i);
      if (expectingKey && braceDepth === 1 && bracketDepth === 0) {
        const afterKey = skipWsAndComments(raw, str.endQuoteIdx + 1);
        if (raw[afterKey] === ':') {
          const valStart = skipWsAndComments(raw, afterKey + 1);
          if (str.value === 'versionName' && raw[valStart] === '"') {
            const valStr = readJsonString(raw, valStart);
            versionName = {
              start: valStart + 1,
              end: valStr.endQuoteIdx,
              value: valStr.value,
              quoted: true,
            };
            i = valStr.endQuoteIdx + 1;
            expectingKey = false;
            continue;
          }
          if (str.value === 'versionCode') {
            if (raw[valStart] === '"') {
              const valStr = readJsonString(raw, valStart);
              versionCode = {
                start: valStart + 1,
                end: valStr.endQuoteIdx,
                value: valStr.value,
                quoted: true,
              };
              i = valStr.endQuoteIdx + 1;
              expectingKey = false;
              continue;
            }
            const numMatch = raw.slice(valStart).match(/^-?\d+(?:\.\d+)?/);
            if (numMatch) {
              versionCode = {
                start: valStart,
                end: valStart + numMatch[0].length,
                value: numMatch[0],
                quoted: false,
              };
              i = valStart + numMatch[0].length;
              expectingKey = false;
              continue;
            }
          }
        }
      }
      expectingKey = false;
      i = str.endQuoteIdx + 1;
      continue;
    }

    expectingKey = false;
    i += 1;
  }

  return { versionName, versionCode };
}

/**
 * Surgically increments top-level versionName (patch or minor) and versionCode (+1)
 * in manifest.json without modifying any JSONC comments, indentation, or formatting.
 */
export function bumpManifestVersion(projectDir: string, part: VersionBumpPart = 'patch'): ManifestBumpResult {
  const manifestPath = resolveManifestPath(projectDir);
  if (!manifestPath) {
    throw new Error(`未找到 manifest.json（检查了 ${projectDir}）`);
  }

  const raw = fs.readFileSync(manifestPath, 'utf8');
  const spans = findTopLevelVersionSpans(raw);

  if (!spans.versionName) {
    throw new Error('manifest.json 中未找到顶层 "versionName" 字段，无法自动递增版本号。');
  }
  if (!spans.versionCode) {
    throw new Error('manifest.json 中未找到顶层 "versionCode" 数字字段，无法自动递增 versionCode。');
  }
  if (!/^\d+$/.test(spans.versionCode.value.trim())) {
    throw new Error(`manifest.json 中的 versionCode ("${spans.versionCode.value}") 不是纯数字，无法自动 +1。`);
  }

  const prevVersionName = spans.versionName.value;
  const prevVersionCode = spans.versionCode.value.trim();
  const nextVersionName = computeNextVersionName(prevVersionName, part);
  const nextVersionCode = String(Number.parseInt(prevVersionCode, 10) + 1);

  const replacements: Array<{ start: number; end: number; text: string }> = [
    { start: spans.versionName.start, end: spans.versionName.end, text: nextVersionName },
    { start: spans.versionCode.start, end: spans.versionCode.end, text: nextVersionCode },
  ];

  // Apply from back to front so earlier indices stay exact
  replacements.sort((a, b) => b.start - a.start);
  let nextRaw = raw;
  for (const rep of replacements) {
    nextRaw = nextRaw.slice(0, rep.start) + rep.text + nextRaw.slice(rep.end);
  }

  // Verify the resulting JSONC still parses cleanly and reflects expected versions
  let verified: Record<string, unknown>;
  try {
    verified = parseJsonc(nextRaw);
  } catch (err) {
    throw new Error(
      `更新后的 manifest.json JSONC 校验失败，已中止写入：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (String(verified.versionName) !== nextVersionName || String(verified.versionCode) !== nextVersionCode) {
    throw new Error('版本号替换后解析校验不一致，已中止写入。');
  }

  atomicWriteFileSync(manifestPath, nextRaw);
  return {
    manifestPath,
    prevVersionName,
    prevVersionCode,
    nextVersionName,
    nextVersionCode,
  };
}
