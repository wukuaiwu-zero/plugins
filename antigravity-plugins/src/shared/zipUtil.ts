import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

export interface ZipEntryMeta {
  path: string;
  sizeBytes: number;
  compressedBytes: number;
  compressionMethod: number;
  localHeaderOffset: number;
  isDirectory: boolean;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function collectFilesRecursive(rootDir: string, currentDir: string, out: Array<{ absPath: string; relPosix: string }>): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, absPath, out);
    } else if (entry.isFile()) {
      const relPosix = path.relative(rootDir, absPath).split(path.sep).join('/');
      out.push({ absPath, relPosix });
    }
  }
}

/**
 * Pure-Node zero-dependency ZIP writer.
 * Always writes POSIX forward-slash entry paths and UTF-8 flags (0x0800),
 * ensuring valid `.wgt` packages on Windows, macOS, and Linux without external `zip`.
 */
export async function createZipFromDir(
  srcDir: string,
  destZipPath: string,
  opts?: { shouldCancel?: () => boolean },
): Promise<{ fileCount: number; totalBytes: number }> {
  const resolvedSrc = path.resolve(srcDir);
  const files: Array<{ absPath: string; relPosix: string }> = [];
  collectFilesRecursive(resolvedSrc, resolvedSrc, files);

  fs.mkdirSync(path.dirname(destZipPath), { recursive: true });
  const fd = fs.openSync(destZipPath, 'w');
  let offset = 0;

  interface CentralRecord {
    nameBuf: Buffer;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
    method: number;
    dosTime: number;
    dosDate: number;
    localOffset: number;
  }
  const centralRecords: CentralRecord[] = [];

  try {
    for (let idx = 0; idx < files.length; idx += 1) {
      if (opts?.shouldCancel?.()) {
        throw new Error('ZIP_CANCELLED');
      }
      // Yield occasionally so cancel/poll events stay responsive on large projects
      if (idx > 0 && idx % 64 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const item = files[idx];
      const stat = fs.statSync(item.absPath);
      const rawData = fs.readFileSync(item.absPath);
      const nameBuf = Buffer.from(item.relPosix, 'utf8');
      const checksum = crc32(rawData);
      const { dosTime, dosDate } = toDosTimeDate(stat.mtime);

      let method = 8; // DEFLATE
      let payload: Buffer = zlib.deflateRawSync(rawData, { level: 6 });
      if (payload.length >= rawData.length) {
        method = 0; // STORE when deflation does not shrink
        payload = rawData;
      }

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
      localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
      localHeader.writeUInt16LE(0x0800, 6); // General purpose flag: UTF-8
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(checksum, 14);
      localHeader.writeUInt32LE(payload.length, 18);
      localHeader.writeUInt32LE(rawData.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28); // Extra field length

      const localOffset = offset;
      fs.writeSync(fd, localHeader);
      fs.writeSync(fd, nameBuf);
      if (payload.length > 0) {
        fs.writeSync(fd, payload);
      }
      offset += localHeader.length + nameBuf.length + payload.length;

      centralRecords.push({
        nameBuf,
        crc: checksum,
        compressedSize: payload.length,
        uncompressedSize: rawData.length,
        method,
        dosTime,
        dosDate,
        localOffset,
      });
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;

    for (const rec of centralRecords) {
      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
      cdHeader.writeUInt16LE(0x0314, 4); // Version made by (UNIX, 2.0)
      cdHeader.writeUInt16LE(20, 6); // Version needed
      cdHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
      cdHeader.writeUInt16LE(rec.method, 10);
      cdHeader.writeUInt16LE(rec.dosTime, 12);
      cdHeader.writeUInt16LE(rec.dosDate, 14);
      cdHeader.writeUInt32LE(rec.crc, 16);
      cdHeader.writeUInt32LE(rec.compressedSize, 20);
      cdHeader.writeUInt32LE(rec.uncompressedSize, 24);
      cdHeader.writeUInt16LE(rec.nameBuf.length, 28);
      cdHeader.writeUInt16LE(0, 30); // Extra length
      cdHeader.writeUInt16LE(0, 32); // Comment length
      cdHeader.writeUInt16LE(0, 34); // Disk number start
      cdHeader.writeUInt16LE(0, 36); // Internal file attributes
      cdHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External file attributes
      cdHeader.writeUInt32LE(rec.localOffset, 42);

      fs.writeSync(fd, cdHeader);
      fs.writeSync(fd, rec.nameBuf);
      centralDirSize += cdHeader.length + rec.nameBuf.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(centralRecords.length & 0xffff, 8);
    eocd.writeUInt16LE(centralRecords.length & 0xffff, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(centralDirOffset, 16);
    eocd.writeUInt16LE(0, 20);

    fs.writeSync(fd, eocd);
    offset += centralDirSize + eocd.length;
  } finally {
    fs.closeSync(fd);
  }

  return { fileCount: centralRecords.length, totalBytes: offset };
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Pure-Node ZIP central directory reader (no external `unzip` required).
 */
export function listZipEntries(zipPath: string): ZipEntryMeta[] {
  const buf = fs.readFileSync(zipPath);
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error('无效的 ZIP/WGT 压缩包（未找到 EOCD 目录尾）');
  }

  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const end = Math.min(buf.length, centralDirOffset + centralDirSize);

  const entries: ZipEntryMeta[] = [];
  let cursor = centralDirOffset;

  while (cursor + 46 <= end) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      break;
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedBytes = buf.readUInt32LE(cursor + 20);
    const sizeBytes = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const rawName = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const normalizedPath = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
    const isDirectory = normalizedPath.endsWith('/');

    entries.push({
      path: normalizedPath,
      sizeBytes,
      compressedBytes,
      compressionMethod,
      localHeaderOffset,
      isDirectory,
    });

    cursor = nameStart + nameLen + extraLen + commentLen;
  }

  return entries;
}

/**
 * Reads a single entry from a ZIP archive as UTF-8 text (supports STORE & DEFLATE).
 */
export function readZipEntryText(zipPath: string, targetEntryPath: string): string | undefined {
  const buf = fs.readFileSync(zipPath);
  const entries = listZipEntries(zipPath);
  const cleanTarget = targetEntryPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const match = entries.find((e) => !e.isDirectory && e.path === cleanTarget);
  if (!match) return undefined;

  const lh = match.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`ZIP 条目头损坏：${cleanTarget}`);
  }
  const nameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + nameLen + extraLen;
  const compressedSlice = buf.subarray(dataStart, dataStart + match.compressedBytes);

  if (match.compressionMethod === 0) {
    return compressedSlice.toString('utf8');
  }
  if (match.compressionMethod === 8) {
    return zlib.inflateRawSync(compressedSlice).toString('utf8');
  }
  throw new Error(`不支持的 ZIP 压缩算法 (${match.compressionMethod})：${cleanTarget}`);
}
