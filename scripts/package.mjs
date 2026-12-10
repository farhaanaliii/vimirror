import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist_extension = join(root, "dist", "extension");
const zip_path = join(root, "dist", "vimirror-extension.zip");

const crc_table = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crc_table[n] = c >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = crc_table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collect_files(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collect_files(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files.sort();
}

if (!existsSync(join(dist_extension, "manifest.json"))) {
  throw new Error("dist/extension/manifest.json not found, run node scripts/build.mjs first");
}

const files = collect_files(dist_extension);
if (files.length === 0) {
  throw new Error("dist/extension is empty, run node scripts/build.mjs first");
}

const local_parts = [];
const central_parts = [];
let offset = 0;

for (const file of files) {
  const name = relative(dist_extension, file).split(sep).join("/");
  const name_buffer = Buffer.from(name, "utf8");
  const data = readFileSync(file);
  const compressed = deflateRawSync(data, { level: 9 });
  const use_deflate = compressed.length < data.length;
  const stored = use_deflate ? compressed : data;
  const method = use_deflate ? 8 : 0;
  const crc = crc32(data);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0x21, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(stored.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name_buffer.length, 26);
  local.writeUInt16LE(0, 28);
  local_parts.push(local, name_buffer, stored);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(stored.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name_buffer.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  central.writeUInt32LE(offset, 42);
  central_parts.push(central, name_buffer);

  offset += local.length + name_buffer.length + stored.length;
}

const central_size = central_parts.reduce((total, part) => total + part.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(central_size, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

mkdirSync(dirname(zip_path), { recursive: true });
writeFileSync(zip_path, Buffer.concat([...local_parts, ...central_parts, end]));

console.log(`packaged ${files.length} files into dist/vimirror-extension.zip (${statSync(zip_path).size} bytes)`);
