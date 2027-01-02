import { crc32, deflateRawSync } from "node:zlib";

export const file = (rel_path: string, text: string) => ({ rel_path, content_base64: Buffer.from(text).toString("base64") });

// Tiny, deterministic deflated ZIPs. Keep control of names and attributes for invalid inputs.
export function zip(entries: ReturnType<typeof file>[], mode = 0x81a4) {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.rel_path), content = Buffer.from(entry.content_base64,"base64");
    const compressed = deflateRawSync(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(8,8);
    header.writeUInt32LE(crc32(content),14);
    header.writeUInt32LE(compressed.length,18);
    header.writeUInt32LE(content.length,22);
    header.writeUInt16LE(name.length,26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50);
    dir.writeUInt16LE(0x314,4);
    header.copy(dir,6,4,30);
    dir.writeUInt16LE(mode,40);
    dir.writeUInt32LE(offset,42);
    central.push(dir,name);
    local.push(header,name,compressed);
    offset += header.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length,8);
  end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(Buffer.concat(central).length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,...central,end]);
}
