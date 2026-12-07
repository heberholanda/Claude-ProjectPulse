// @ts-check
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Minimal fs surface used by the cache layer. Injectable so tests can simulate failures.
 * @typedef {Pick<typeof fsp, 'mkdir' | 'open' | 'rename' | 'unlink' | 'readFile' | 'readdir' | 'stat' | 'rm'>} FsImpl
 */

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `op`, retrying a few times on the transient Windows errors (EPERM/EBUSY/EACCES)
 * that antivirus / indexers / readers cause while a file is briefly locked.
 * @template T
 * @param {() => Promise<T>} op
 * @param {{ retries?: number, delayMs?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withRetry(op, { retries = 8, delayMs = 15 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (/** @type {any} */ err) {
      if (attempt >= retries || !RETRYABLE.has(err?.code)) throw err;
      await sleep(delayMs * (attempt + 1));
    }
  }
}

/**
 * Atomic write: `<target>.<rand>.tmp` in the SAME directory + fsync + rename.
 * On any failure the temp file is removed and the previous target content is untouched.
 * @param {string} target
 * @param {string | Buffer} data
 * @param {{ fsImpl?: FsImpl, retries?: number, delayMs?: number }} [opts]
 */
export async function writeFileAtomic(target, data, opts = {}) {
  const fsImpl = opts.fsImpl ?? fsp;
  const dir = path.dirname(target);
  await fsImpl.mkdir(dir, { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fsImpl.open(tmp, 'w');
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await withRetry(() => fsImpl.rename(tmp, target), opts);
  } catch (err) {
    await fsImpl.unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Removes a file, tolerating ENOENT and transient Windows errors.
 * @param {string} file @param {FsImpl} [fsImpl]
 */
export async function removeFile(file, fsImpl = fsp) {
  try {
    await withRetry(() => fsImpl.unlink(file));
  } catch (/** @type {any} */ err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}
