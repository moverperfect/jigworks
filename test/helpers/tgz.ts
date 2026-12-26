// Tarballs as `npm pack` or another tool might write them, the odd and the malformed included.

const encoder = new TextEncoder();

const typeflags = {
  file: "0",
  "old-file": "\0",
  "hard-link": "1",
  symlink: "2",
  directory: "5",
  pax: "x",
  "pax-global": "g",
};

/** One tar entry, as `npm pack` or another tool might write it. */
export interface Entry {
  path: string;
  type?: keyof typeof typeflags;
  content?: string | Uint8Array;
  /** Where a path too long for the name field goes: a PAX header, a GNU `L` header, or ustar's prefix field. */
  long?: "pax" | "gnu" | "prefix";
  /** Writes the size field in base-256, as tar does for files over 8 GB. */
  base256Size?: boolean;
  /** The size field, a character a byte, in place of the real size. */
  sizeField?: string;
}

/** A gzipped tar archive of the entries. */
export async function tgz(entries: Entry[]): Promise<ArrayBuffer> {
  const blocks: Uint8Array[] = [];
  const add = (fields: HeaderFields, data: Uint8Array) =>
    blocks.push(header({ ...fields, size: data.length }), data, new Uint8Array((512 - (data.length % 512)) % 512));

  for (const { path, type = "file", content = "", long, base256Size, sizeField } of entries) {
    let name = path;
    let prefix = "";
    if (long === "pax") {
      add({ name: "PaxHeader", type: "x" }, encoder.encode(paxRecord("mtime", "1700000000.5") + paxRecord("path", path)));
      name = path.slice(0, 100);
    } else if (long === "gnu") {
      add({ name: "././@LongLink", type: "L" }, encoder.encode(`${path}\0`));
      name = path.slice(0, 100);
    } else if (long === "prefix") {
      const cut = path.indexOf("/", path.length - 101);
      [prefix, name] = [path.slice(0, cut), path.slice(cut + 1)];
    }
    const data = typeof content === "string" ? encoder.encode(content) : content;
    add({ name, prefix, type: typeflags[type], base256Size, sizeField }, data);
  }
  blocks.push(new Uint8Array(1024));
  return gzip(blocks);
}

export function gzip(parts: Uint8Array[]): Promise<ArrayBuffer> {
  return new Response(new Blob(parts).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

interface HeaderFields {
  name: string;
  type: string;
  prefix?: string;
  base256Size?: boolean;
  sizeField?: string;
}

/** A ustar header block. */
function header({ name, type, prefix = "", base256Size, sizeField, size }: HeaderFields & { size: number }): Uint8Array {
  const block = new Uint8Array(512);
  const put = (offset: number, length: number, value: string) =>
    block.set(encoder.encode(value).subarray(0, length), offset);
  put(0, 100, name);
  put(100, 8, "0000644\0");
  put(108, 8, "0000000\0");
  put(116, 8, "0000000\0");
  if (sizeField === undefined) put(124, 12, `${size.toString(8).padStart(11, "0")}\0`);
  else block.set([...sizeField].map((char) => char.charCodeAt(0)), 124);
  if (base256Size) {
    block.fill(0, 124, 136);
    block[124] = 0x80;
    for (let i = 135, rest = size; rest > 0; i--, rest = Math.floor(rest / 256)) block[i] = rest % 256;
  }
  put(136, 12, "00000000000\0");
  put(148, 8, "        ");
  put(156, 1, type);
  put(257, 8, "ustar\u000000");
  put(345, 155, prefix);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  put(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

/** A PAX record, whose length counts its own digits. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = encoder.encode(body).length;
  for (let digits = 1; ; digits++) {
    if (String(bodyBytes + digits).length === digits) return `${bodyBytes + digits}${body}`;
  }
}

export async function hash(algorithm: string, data: ArrayBuffer): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(algorithm, data));
}
export const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** A tarball's integrity value, as the registry gives it. */
export const sha512 = async (tarball: ArrayBuffer) => `sha512-${base64(await hash("SHA-512", tarball))}`;
