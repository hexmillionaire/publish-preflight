// Read-only access to the repository being checked. Paths are walked one
// component at a time with lstat, so a symlink anywhere on the way is
// reported instead of followed, and nothing larger than MAX_BYTES is read.
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';

export const MAX_BYTES = 1024 * 1024;

function splitRelative(relative) {
  if (typeof relative !== 'string' || relative === '' || relative.includes('\0') || relative.includes('\\')) return null;
  if (relative.startsWith('/') || /^[A-Za-z]:/.test(relative)) return null;
  const parts = relative.split('/').filter((part) => part !== '');
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) return null;
  return parts;
}

// Returns the lstat of the last component, or a status that says why not.
async function walk(root, parts) {
  let current = root;
  let stats = null;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    try {
      stats = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { status: 'missing' };
      return { status: 'error', reason: String(error.code || 'error') };
    }
    if (stats.isSymbolicLink()) return { status: 'symlink' };
    if (index < parts.length - 1 && !stats.isDirectory()) return { status: 'missing' };
  }
  return { status: 'ok', stats, absolute: current };
}

// status: ok | missing | symlink | not-file | too-large | unsafe | error
export async function readRepoFile(root, relative, maxBytes = MAX_BYTES) {
  const parts = splitRelative(relative);
  if (!parts) return { status: 'unsafe' };
  const found = await walk(root, parts);
  if (found.status !== 'ok') return found;
  if (!found.stats.isFile()) return { status: 'not-file' };
  if (found.stats.size > maxBytes) return { status: 'too-large' };
  let handle;
  try {
    handle = await open(found.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) return { status: 'too-large' };
    return { status: 'ok', buffer: buffer.subarray(0, length) };
  } catch (error) {
    if (error.code === 'ELOOP') return { status: 'symlink' };
    if (error.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', reason: String(error.code || 'error') };
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Lists regular files below a directory, as repo-relative POSIX paths.
// Symlinks are never entered; they are returned in `skipped`.
export async function listRepoFiles(root, relative, { maxFiles = 2000, maxDepth = 8 } = {}) {
  const parts = splitRelative(relative);
  const result = { status: 'ok', files: [], skipped: [], truncated: false };
  if (!parts) return { ...result, status: 'unsafe' };
  const found = await walk(root, parts);
  if (found.status !== 'ok') return { ...result, status: found.status };
  if (!found.stats.isDirectory()) return { ...result, status: 'missing' };
  const queue = [{ relative: parts.join('/'), depth: 0 }];
  while (queue.length > 0) {
    const directory = queue.shift();
    let entries;
    try {
      entries = await readdir(path.join(root, ...directory.relative.split('/')), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = `${directory.relative}/${entry.name}`;
      if (entry.isSymbolicLink()) result.skipped.push(child);
      else if (entry.isDirectory()) {
        if (directory.depth + 1 <= maxDepth && entry.name !== 'node_modules' && entry.name !== '.git') queue.push({ relative: child, depth: directory.depth + 1 });
      } else if (entry.isFile()) {
        if (result.files.length >= maxFiles) { result.truncated = true; return result; }
        result.files.push(child);
      }
    }
  }
  return result;
}
