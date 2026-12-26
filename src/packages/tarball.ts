import { Gunzip } from "fflate";
import { maxFileBytes } from "../files";
import { toBase64 } from "../shared/base64";

/** How many more bytes of tarballs an install may hold. Its downloads share one. */
export class TarballBudget {
  left = maxTarballBytes;
  private stopped = false;

  /** Counts bytes that arrived. Returns whether the download may go on. */
  take(bytes: number): boolean {
    this.left -= bytes;
    return !this.stopped && this.left >= 0;
  }

  /** Makes every download that's still running give up as its next bytes arrive. */
  stop(): void {
    this.stopped = true;
  }
}

/** A Package's tarball, compressed, once it has matched the registry's integrity value. */
export interface Tarball {
  bytes: Uint8Array<ArrayBuffer>;
  /** Where it came from: the shared Package cache, or npm. */
  source: "cache" | "npm";
}

/** A file of a kept type, by its path from the Package's root (the tarball's first folder stripped). */
export interface PackageFile {
  path: string;
  /** Its text, or null when it's too large to keep. */
  text: string | null;
}

// The file types the Checker and the Builder read. Everything else in a
// tarball, including `.ts` sources that aren't declarations, is dropped.
const keptSuffixes = [".js", ".mjs", ".cjs", ".json", ".d.ts", ".d.mts", ".d.cts", ".css"];

// Limits that keep an install from exhausting the isolate's 128 MB, whether a
// tarball is simply huge or a compression bomb. An install holds all its
// tarballs compressed, and unpacks them a slice at a time.
const maxTarballBytes = 32 * 1024 * 1024;
const maxUnpackedBytes = 64 * 1024 * 1024;
const downloadTimeoutMs = 60_000;

/**
 * Gets a Package's tarball, from the shared Package cache when it holds a
 * copy and from npm otherwise, and checks it against the registry's integrity
 * value either way. A tarball from npm is copied into the cache. The cache
 * only saves a download: the version was already chosen, by `resolve`, so the
 * minimum age is never its to decide.
 */
export async function downloadTarball(
  tarballUrl: string,
  integrity: { integrity?: string; shasum?: string },
  options: { fetch?: typeof fetch; cache?: R2Bucket; budget?: TarballBudget } = {},
): Promise<Tarball> {
  const { cache, budget = new TarballBudget() } = options;
  const key = cacheKey(tarballUrl);
  const cached = cache && (await fromCache(cache, key, tarballUrl, integrity, budget));
  if (cached) return { bytes: cached, source: "cache" };
  const bytes = await fromNpm(tarballUrl, options.fetch ?? fetch, budget);
  await checkIntegrity(tarballUrl, bytes, integrity);
  // A copy that can't be kept costs the next install a download, nothing more.
  await cache?.put(key, bytes).catch((error) => logCacheError("put", key, error));
  return { bytes, source: "npm" };
}

/** The cache's key for a tarball: its URL's host and path, as `registry.npmjs.org/hono/-/hono-4.13.13.tgz`. */
export function cacheKey(tarballUrl: string): string {
  const url = new URL(tarballUrl);
  return `${url.host}${url.pathname}`;
}

/**
 * The cached tarball, once it matches the registry's integrity value. Null
 * when there's none, it doesn't match, or the cache can't be read, so the
 * caller downloads it from npm and replaces the copy.
 */
async function fromCache(
  cache: R2Bucket,
  key: string,
  tarballUrl: string,
  integrity: { integrity?: string; shasum?: string },
  budget: TarballBudget,
): Promise<Uint8Array<ArrayBuffer> | null> {
  let taken = 0;
  const counted = {
    take: (bytes: number) => {
      taken += bytes;
      return budget.take(bytes);
    },
  };
  try {
    const object = await cache.get(key);
    if (!object) return null;
    const tarball = await readAll(object.body, counted, tarballUrl);
    await checkIntegrity(tarballUrl, tarball, integrity);
    return tarball;
  } catch (error) {
    // What was read is let go, and npm's copy takes its place.
    budget.left += taken;
    logCacheError("get", key, error);
    return null;
  }
}

async function fromNpm(tarballUrl: string, fetcher: typeof fetch, budget: TarballBudget): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetcher(tarballUrl, { signal: AbortSignal.timeout(downloadTimeoutMs) });
  if (!response.ok || !response.body) {
    // An unread body holds its connection open.
    await response.body?.cancel();
    throw new Error(`Couldn't download ${tarballUrl}: HTTP ${response.status}`);
  }
  return readAll(response.body, budget, tarballUrl);
}

function logCacheError(action: "get" | "put", key: string, error: unknown): void {
  console.log(JSON.stringify({ event: "package-cache-failed", action, key, error: String(error) }));
}

const inMb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** Reads a stream into memory, giving up once the install's tarballs pass their limit together. */
async function readAll(stream: ReadableStream<Uint8Array>, budget: Pick<TarballBudget, "take">, url: string): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (!budget.take(value.length)) {
      await reader.cancel();
      throw new Error(`The Packages to download are larger than the platform installs at once (${inMb(maxTarballBytes)}). It stopped at ${url}`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

// SRI algorithms, strongest first, with Web Crypto's names for them. npm's
// oldest tarballs have only sha1.
const sriAlgorithms = [
  ["sha512", "SHA-512"],
  ["sha384", "SHA-384"],
  ["sha256", "SHA-256"],
  ["sha1", "SHA-1"],
] as const;

/**
 * Throws unless the tarball matches the strongest hash in the SRI string, or
 * the sha1 `shasum` when the SRI string has no hash we know. A tarball with
 * neither is refused: npm always sends at least a shasum.
 */
async function checkIntegrity(
  url: string,
  tarball: Uint8Array<ArrayBuffer>,
  { integrity = "", shasum }: { integrity?: string; shasum?: string },
): Promise<void> {
  const hashes = integrity.trim().split(/\s+/);
  for (const [prefix, algorithm] of sriAlgorithms) {
    const expected = hashes.filter((hash) => hash.startsWith(`${prefix}-`)).map((hash) => hash.slice(prefix.length + 1));
    if (expected.length === 0) continue;
    // SRI passes when any hash of the strongest algorithm matches.
    if (expected.includes(toBase64(await digest(algorithm, tarball)))) return;
    throw new Error(`${url} doesn't match its ${prefix} integrity value`);
  }
  if (!shasum) throw new Error(`${url} has no integrity value to check it against`);
  if (hex(await digest("SHA-1", tarball)) !== shasum.toLowerCase()) {
    throw new Error(`${url} doesn't match its sha1 shasum`);
  }
}

async function digest(algorithm: string, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(algorithm, data));
}

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/**
 * The files of the kept types in the tarball from `url`, below the package
 * root, one at a time. Leaves out files that aren't UTF-8. A path the tarball
 * holds twice comes twice, and the last one counts.
 */
export function* unpack({ bytes }: Tarball, url: string): Generator<PackageFile> {
  const tar = new TarReader(bytes, url);
  for (const { path: entryPath, size, read } of tarFiles(tar)) {
    const path = packagePath(entryPath);
    if (!path || !keptSuffixes.some((suffix) => path.endsWith(suffix))) continue;
    if (size > maxFileBytes) {
      yield { path, text: null };
      continue;
    }
    const data = read();
    if (!data) break;
    let text: string;
    try {
      text = strictUtf8.decode(data);
    } catch {
      continue;
    }
    yield { path, text };
  }
  // To the end, so what follows the archive counts towards the limit too, and one cut short is refused.
  tar.skip(Infinity);
}

/**
 * An entry's path below the package root. Like npm, strips the first segment
 * whatever it's called: usually `package/`, but not always. Null for a path
 * that is absolute after that, climbs out with `..`, or is the root itself.
 */
function packagePath(entryPath: string): string | null {
  const rest = entryPath.replace(/\\/g, "/").split("/").slice(1).join("/");
  if (rest.startsWith("/") || /^[a-z]:/i.test(rest)) return null;
  const parts = rest.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
}

const blockSize = 512;
const headerText = new TextDecoder();

// How much of a tarball is decompressed at a time, which can't come to more than about 17 MB.
const sliceBytes = 16 * 1024;

/**
 * Reads the tar archive in the tarball from `url` from start to end, a slice
 * at a time as it's asked for. Workers' own DecompressionStream unpacks all
 * it's given at once, whether or not anyone reads it, so it would hold the lot.
 */
class TarReader {
  private fed = 0;
  private total = 0;
  private readonly unpacked: Uint8Array[] = [];
  private chunk: Uint8Array = new Uint8Array();
  private readonly gunzip = new Gunzip((data) => {
    this.total += data.length;
    if (this.total > maxUnpackedBytes) throw new Error(`${this.url} is larger than the platform installs (${inMb(maxUnpackedBytes)})`);
    this.unpacked.push(data);
  });

  constructor(
    private readonly tarball: Uint8Array,
    readonly url: string,
  ) {}

  /** The next `length` bytes, or null when the archive ends before them. */
  read(length: number): Uint8Array | null {
    if (this.chunk.length >= length) return this.next(length);
    const bytes = new Uint8Array(length);
    for (let filled = 0; filled < length; ) {
      if (this.chunk.length === 0 && !this.more()) return null;
      const part = this.next(length - filled);
      bytes.set(part, filled);
      filled += part.length;
    }
    return bytes;
  }

  /** Passes over the next `length` bytes, or what's left of the archive. */
  skip(length: number): void {
    for (let left = length; left > 0; ) {
      if (this.chunk.length === 0 && !this.more()) return;
      left -= this.next(left).length;
    }
  }

  private next(length: number): Uint8Array {
    const part = this.chunk.subarray(0, length);
    this.chunk = this.chunk.subarray(length);
    return part;
  }

  private more(): boolean {
    while (this.unpacked.length === 0) {
      if (this.fed >= this.tarball.length) {
        // A gzip ends with its unpacked size, which fflate doesn't check.
        const { buffer, byteOffset, length } = this.tarball;
        if (this.total === 0 || new DataView(buffer, byteOffset + length - 4).getUint32(0, true) !== this.total) throw new Error(`${this.url} isn't a whole gzip file`);
        return false;
      }
      const slice = this.tarball.subarray(this.fed, (this.fed += sliceBytes));
      this.gunzip.push(slice, this.fed >= this.tarball.length);
    }
    this.chunk = this.unpacked.shift()!;
    return true;
  }
}

/**
 * The regular files in a tar archive, with their full paths. A file's data is
 * read only if the caller asks for it, before the next file. Reads ustar
 * headers, GNU long names and PAX paths. Skips directories, links and every
 * other kind of entry, and stops at the end-of-archive blocks or at an entry
 * cut short. Throws on a size that isn't a whole number of 0 or more.
 */
function* tarFiles(tar: TarReader): Generator<{ path: string; size: number; read: () => Uint8Array | null }> {
  // A path from a GNU `L` or PAX `x` header, and a size from a PAX one, for the entry that follows it.
  let longPath: string | undefined;
  let paxSize: string | undefined;
  let zeroBlocks = 0;
  for (;;) {
    const header = tar.read(blockSize);
    if (!header) return;
    // Two zero blocks end the archive.
    if (isZero(header)) {
      if (++zeroBlocks === 2) return;
      continue;
    }
    zeroBlocks = 0;
    const size = paxSize === undefined ? sizeOf(header.subarray(124, 136)) : wholeNumber(paxSize, 10);
    paxSize = undefined;
    // NaN too.
    if (!(size >= 0)) throw new Error(`${tar.url} holds a file whose size isn't a whole number of 0 or more`);
    let left = Math.ceil(size / blockSize) * blockSize;
    const read = () => {
      left -= size;
      return tar.read(size);
    };

    const type = String.fromCharCode(header[156]!);
    if (type === "L" || type === "x") {
      if (size > maxFileBytes) throw new Error(`${tar.url} holds a header too large to read`);
      const data = read();
      if (!data) return;
      if (type === "L") longPath = cString(data);
      else {
        const records = paxRecords(data);
        longPath = records.get("path") ?? longPath;
        paxSize = records.get("size");
      }
    } else {
      // Everything else, including PAX `g` global headers, uses up the long path.
      const path = longPath ?? ustarPath(header);
      longPath = undefined;
      if (type === "0" || type === "\0") yield { path, size, read };
    }
    tar.skip(left);
  }
}

/** The name field, after the prefix field when the header is POSIX ustar. GNU headers keep other things there. */
function ustarPath(header: Uint8Array): string {
  const name = cString(header.subarray(0, 100));
  const prefix = cString(header.subarray(257, 263)) === "ustar" ? cString(header.subarray(345, 500)) : "";
  return prefix ? `${prefix}/${name}` : name;
}

/** A size field: octal text, or a base-256 number when its first byte's high bit is set. NaN if it's neither, or below zero. */
function sizeOf(field: Uint8Array): number {
  if (field[0]! >= 0xc0) return NaN;
  if (field[0]! & 0x80) return field.subarray(1).reduce((size, byte) => size * 256 + byte, field[0]! & 0x7f);
  return wholeNumber(cString(field).trim() || "0", 8);
}

function wholeNumber(digits: string, radix: 8 | 10): number {
  return (radix === 8 ? /^[0-7]+$/ : /^[0-9]+$/).test(digits) ? Number.parseInt(digits, radix) : NaN;
}

/** The records of a PAX extended header, which read `<bytes> <key>=<value>\n`. */
function paxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(headerText.decode(data.subarray(offset, space)), 10);
    if (!(length > space - offset) || offset + length > data.length) break;
    const record = headerText.decode(data.subarray(space + 1, offset + length - 1));
    const equals = record.indexOf("=");
    if (equals !== -1) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

/** Text up to the first NUL. */
function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return headerText.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

const isZero = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);
