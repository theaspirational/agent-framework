import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

/** What a file of this folder is called: its label, then the start of its text's SHA-256. */
const OWN = /-[0-9a-f]{12}\.txt$/;
/** One that is still being written, or that a host which ended was writing. */
const PARTIAL = /-[0-9a-f]{12}\.txt\.partial$/;
const IGNORE_ALL = '*\n';
const MB = 1024 * 1024;

/** The most the files of the folder take together, unless the host says otherwise. */
export const DEFAULT_TOOL_RESULT_FILES_MAX_BYTES = 200 * MB;

/**
 * Whole tool results as plain files, for agents without a writable workspace mount that read files with a shell
 * (FrameworkConfig.toolResultFiles).
 *
 * The folder and its files are the account's alone (0700 and 0600), since a result can hold a secret, and its
 * `.gitignore` keeps them out of a repository around it. A name ends in the digest of its text, so two results whose
 * labels sanitize to one name never replace each other, and the name is known before the write. Past `maxTotalBytes`
 * the oldest files go, never the newest; files that something else put there are neither counted nor removed.
 */
export class ToolResultFiles {
  readonly directory: string;
  private readonly maxTotalBytes: number;
  /** The bytes of the files, once counted; undefined before the first write and after a removal that failed. */
  private total: number | undefined;
  /** One write at a time, so the count holds. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(options: { directory: string; maxTotalBytes?: number }) {
    if (typeof options.directory !== 'string' || !isAbsolute(options.directory) || /[\r\n\0]/.test(options.directory)) {
      throw new Error('FrameworkConfig.toolResultFiles.directory must be an absolute path on one line');
    }
    const most = options.maxTotalBytes ?? DEFAULT_TOOL_RESULT_FILES_MAX_BYTES;
    if (!Number.isFinite(most) || most < MB) throw new Error(`FrameworkConfig.toolResultFiles.maxTotalBytes must be a number >= ${MB}`);
    this.directory = resolve(options.directory);
    this.maxTotalBytes = most;
  }

  /** Where `content` goes under `label`, before it is written and after. */
  path(label: string, content: string): string {
    const safe = label.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    return join(this.directory, `${safe}-${createHash('sha256').update(content).digest('hex').slice(0, 12)}.txt`);
  }

  /** Writes it, whole or not at all. Rejects when it can't. */
  write(label: string, content: string): Promise<string> {
    const written = this.turn.then(() => this.put(this.path(label, content), content));
    this.turn = written.catch(() => {});
    return written;
  }

  private async put(path: string, content: string): Promise<string> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    // One that was there may be open to others.
    await chmod(this.directory, 0o700);
    // Before any result, and mended where an earlier write of it was cut.
    const ignore = join(this.directory, '.gitignore');
    if (await readFile(ignore, 'utf8').catch(() => '') !== IGNORE_ALL) await writeFile(ignore, IGNORE_ALL, { mode: 0o600 });
    if (this.total === undefined) {
      await this.removePartials();
      this.total = (await this.files()).reduce((sum, file) => sum + file.size, 0);
    }
    const before = await lstat(path).then((stat) => stat.size, () => 0);
    const partial = `${path}.partial`;
    try {
      await rm(partial, { force: true });
      await writeFile(partial, content, { mode: 0o600, flag: 'wx' });
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      throw error;
    }
    this.total += Buffer.byteLength(content) - before;
    if (this.total > this.maxTotalBytes) await this.removeOldest(path);
    return path;
  }

  /** What a host that ended was writing. Another host over the same folder may be writing one now, so none of the last hour. */
  private async removePartials(): Promise<void> {
    for (const name of await readdir(this.directory)) {
      if (!PARTIAL.test(name)) continue;
      const path = join(this.directory, name);
      const stat = await lstat(path).catch(() => null);
      if (stat?.isFile() && Date.now() - stat.mtimeMs > 3_600_000) await rm(path, { force: true }).catch(() => {});
    }
  }

  /** The text is written by now, so a removal that fails is said in the log, and tried again after the next one. */
  private async removeOldest(newest: string): Promise<void> {
    try {
      const files = await this.files();
      let total = files.reduce((sum, file) => sum + file.size, 0);
      for (const file of files.sort((a, b) => a.at - b.at)) {
        if (total <= this.maxTotalBytes) break;
        if (file.path === newest) continue;
        await rm(file.path, { force: true });
        total -= file.size;
      }
      this.total = total;
    } catch (error) {
      this.total = undefined;
      console.error(`[spill] removing the oldest files of ${this.directory} failed:`, error);
    }
  }

  private async files(): Promise<Array<{ path: string; size: number; at: number }>> {
    const found: Array<{ path: string; size: number; at: number }> = [];
    for (const name of await readdir(this.directory)) {
      if (!OWN.test(name)) continue;
      const path = join(this.directory, name);
      const stat = await lstat(path).catch(() => null);
      if (stat?.isFile()) found.push({ path, size: stat.size, at: stat.mtimeMs });
    }
    return found;
  }
}

/** How a shell reads the bytes `from` to `to` of the file, in parts that come back whole within `cap` characters. */
export function shellReadAdvice(path: string, cap: number, from: number, to: number): string {
  // A shell tool answers with its text escaped and with fields of its own.
  const part = Math.min(to - from, Math.max(1, Math.floor(cap * 2 / 3)));
  const quoted = `'${path.replaceAll("'", `'\\''`)}'`;
  return `Read them in your shell: tail -c +${from + 1} ${quoted} | head -c ${part}`
    + (part < to - from ? ` gives the first ${part} bytes; add ${part} to the number after + for each next part, until it passes ${to}.` : '.');
}
