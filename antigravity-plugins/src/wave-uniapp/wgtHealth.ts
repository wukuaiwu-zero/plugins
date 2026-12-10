import * as fs from 'fs';
import { parseJsonc } from './manifestVersion';
import { listZipEntries, readZipEntryText } from '../shared/zipUtil';
import {
  WgtFileEntry,
  WgtHealthReport,
  formatBytes,
  formatDeltaBytes,
} from './types';

export type { WgtFileEntry, WgtHealthReport };
export { formatBytes, formatDeltaBytes };

export const SIZE_SURGE_THRESHOLD_BYTES = 1024 * 1024; // 1 MB

/**
 * Inspects a generated .wgt archive using our pure-Node ZIP parser (works on macOS, Windows, Linux without `unzip`):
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

  const rawEntries = listZipEntries(wgtPath);
  const parsed: WgtFileEntry[] = [];

  for (const entry of rawEntries) {
    if (!entry.path || entry.isDirectory) continue;
    parsed.push({
      path: entry.path,
      sizeBytes: entry.sizeBytes,
      compressedBytes: entry.compressedBytes,
      sizeLabel: formatBytes(entry.sizeBytes),
      compressedLabel: formatBytes(entry.compressedBytes),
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
      const manifestRaw = readZipEntryText(wgtPath, 'manifest.json');
      if (manifestRaw === undefined) {
        throw new Error('未能从压缩包读取 manifest.json');
      }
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
