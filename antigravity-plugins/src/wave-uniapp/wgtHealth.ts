import * as fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { parseJsonc } from './manifestVersion';
import {
  WgtFileEntry,
  WgtHealthReport,
  formatBytes,
  formatDeltaBytes,
} from './types';

export type { WgtFileEntry, WgtHealthReport };
export { formatBytes, formatDeltaBytes };

const execFileAsync = promisify(execFile);

export const SIZE_SURGE_THRESHOLD_BYTES = 1024 * 1024; // 1 MB

/**
 * Inspects a generated .wgt archive in a single `unzip -ZlT` (fallback `unzip -Zl`) invocation:
 * 1. Verifies `manifest.json` sits directly at archive root (not nested in `app-plus/`).
 * 2. Validates `manifest.json` inside the archive is valid JSON with a non-empty `id` (appid).
 * 3. Counts files and extracts Top 5 largest entries by compressed size.
 * 4. Computes size delta against the previous successful build of the same project & env.
 */
export async function inspectWgtArchive(
  wgtPath: string,
  prevSizeBytes?: number | null,
): Promise<WgtHealthReport> {
  const stat = fs.statSync(wgtPath);
  const sizeBytes = stat.size;
  const sizeDeltaBytes =
    typeof prevSizeBytes === 'number' && Number.isFinite(prevSizeBytes) ? sizeBytes - prevSizeBytes : null;
  const sizeSurgeWarning = sizeDeltaBytes !== null && sizeDeltaBytes > SIZE_SURGE_THRESHOLD_BYTES;

  const env = { ...process.env, LC_ALL: 'C' };

  // 1. Single unzip call to get both file list and per-file sizes
  let detailOut: string;
  try {
    const res = await execFileAsync('unzip', ['-ZlT', wgtPath], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30000,
      env,
    });
    detailOut = res.stdout;
  } catch {
    const res = await execFileAsync('unzip', ['-Zl', wgtPath], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30000,
      env,
    });
    detailOut = res.stdout;
  }

  const parsed: WgtFileEntry[] = [];
  const lineRegex =
    /^\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+(\d+)\s+\S+\s+(?:\d{8}\.\d{6}|(?:\d{2}-\w{3}-\d{2}|\d{4}\w{3}\d{2})\s+\d{2}:\d{2})\s+(.+)$/;
  for (const rawLine of detailOut.split(/\r?\n/)) {
    const m = rawLine.match(lineRegex);
    if (!m) continue;
    const entryPath = m[3].trim().replace(/^\.\//, '');
    if (!entryPath || entryPath.endsWith('/') || rawLine.startsWith('d')) continue;
    const uncompressed = Number.parseInt(m[1], 10);
    const compressed = Number.parseInt(m[2], 10);
    parsed.push({
      path: entryPath,
      sizeBytes: uncompressed,
      compressedBytes: compressed,
      sizeLabel: formatBytes(uncompressed),
      compressedLabel: formatBytes(compressed),
    });
  }

  const fileEntries = parsed.map((e) => e.path);
  const hasRootManifest = fileEntries.includes('manifest.json');
  const fileCount = fileEntries.length;

  parsed.sort((a, b) => b.compressedBytes - a.compressedBytes || b.sizeBytes - a.sizeBytes);
  const topFiles = parsed.slice(0, 5);

  const warnings: string[] = [];
  let manifestValid = hasRootManifest;
  if (!hasRootManifest) {
    const nestedManifest = fileEntries.find((e) => e.endsWith('/manifest.json'));
    warnings.push(
      nestedManifest
        ? `压缩包根目录缺少 manifest.json（检测到 ${nestedManifest}，可能误套了外层目录，会导致热更安装失败）`
        : '压缩包根目录缺少 manifest.json，可能导致客户端热更校验失败',
    );
  } else {
    try {
      const { stdout: manifestRaw } = await execFileAsync('unzip', ['-p', wgtPath, 'manifest.json'], {
        maxBuffer: 2 * 1024 * 1024,
        timeout: 10000,
        env,
      });
      const manifestObj = parseJsonc(manifestRaw);
      const idVal =
        manifestObj && typeof manifestObj === 'object' && typeof manifestObj.id === 'string'
          ? manifestObj.id.trim()
          : '';
      if (!idVal) {
        manifestValid = false;
        warnings.push('压缩包内 manifest.json 缺少有效的 id (appid) 字段，客户端热更安装将被拒绝');
      }
    } catch (err) {
      manifestValid = false;
      warnings.push(
        `压缩包内 manifest.json JSON 校验失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (sizeSurgeWarning && sizeDeltaBytes !== null) {
    warnings.push(`WGT 体积较上次暴涨 ${formatDeltaBytes(sizeDeltaBytes)}（超过 1 MB），建议检查是否误打入大图或视频`);
  }

  return {
    hasRootManifest,
    manifestValid,
    fileCount,
    sizeBytes,
    sizeDeltaBytes,
    sizeSurgeWarning,
    topFiles,
    warnings,
  };
}
