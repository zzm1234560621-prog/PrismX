import path from 'node:path';

const MULTI_PART_EXTENSIONS = ['.tar.gz', '.tar.xz', '.tar.bz2', '.tar.zst'];
const ILLEGAL_FILENAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/g;

function extractSafeExtension(basename: string): { stem: string; ext: string } {
  const lower = basename.toLowerCase();
  for (const multiExt of MULTI_PART_EXTENSIONS) {
    if (lower.endsWith(multiExt) && basename.length > multiExt.length) {
      return {
        stem: basename.slice(0, -multiExt.length),
        ext: basename.slice(-multiExt.length),
      };
    }
  }
  const dotIdx = basename.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < basename.length - 1 && basename.length - dotIdx <= 12) {
    return {
      stem: basename.slice(0, dotIdx),
      ext: basename.slice(dotIdx),
    };
  }
  return { stem: basename, ext: '' };
}

/**
 * Sanitizes a browser download filename and bounds its length so long web titles
 * never exceed Windows MAX_PATH (260 chars) inside the Downloads folder.
 */
export function sanitizeDownloadFilename(rawName: string, maxLength = 120): string {
  const normalized = (rawName ?? '').trim();
  const base = normalized.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const cleaned = base
    .replace(ILLEGAL_FILENAME_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  const safeBase = !cleaned || cleaned === '.' || cleaned === '..' ? 'download' : cleaned;
  const bound = Math.max(16, maxLength);
  if (safeBase.length <= bound) return safeBase;

  const { stem, ext } = extractSafeExtension(safeBase);
  const maxStemLen = Math.max(8, bound - ext.length);
  const clippedStem = stem.slice(0, maxStemLen).replace(/[. ]+$/g, '').trim() || 'download';
  return `${clippedStem}${ext}`;
}

/**
 * Allocates a non-colliding file path in `dir`, skipping any path whose final
 * target or `.crdownload` staging file already exists.
 */
export function allocateUniqueFilePath(
  dir: string,
  filename: string,
  exists: (candidate: string) => boolean,
): string {
  const safe = sanitizeDownloadFilename(filename);
  const { stem, ext } = extractSafeExtension(safe);

  for (let index = 0; index < 10_000; index += 1) {
    const candidateName = index === 0 ? safe : `${stem} (${index})${ext}`;
    const candidatePath = path.join(dir, candidateName);
    if (!exists(candidatePath) && !exists(`${candidatePath}.crdownload`)) {
      return candidatePath;
    }
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}
