/** Minimal, dependency-free Protobuf wire encoder/decoder for Steam GC messages. */

export interface ProtoField {
  fieldNumber: number;
  wireType: number;
  varint?: bigint;
  fixed32?: number;
  fixed64?: bigint;
  bytes?: Buffer;
}

export const encodeVarint = (value: number | bigint): Buffer => {
  let v = typeof value === 'bigint' ? value : BigInt(value >>> 0);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v & 0x7fn));
  return Buffer.from(out);
};

export const encodeVarintField = (fieldNumber: number, value: number): Buffer => {
  const tag = encodeVarint((fieldNumber << 3) | 0);
  const val = encodeVarint(value);
  return Buffer.concat([tag, val]);
};

export const decodeProtoFields = (buf: Buffer): ProtoField[] => {
  const fields: ProtoField[] = [];
  let offset = 0;

  const readVarint = (): bigint | null => {
    let result = 0n;
    let shift = 0n;
    while (offset < buf.length && shift < 70n) {
      const byte = buf[offset++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    return null;
  };

  while (offset < buf.length) {
    const tag = readVarint();
    if (tag === null) break;
    const wireType = Number(tag & 0x7n);
    const fieldNumber = Number(tag >> 3n);
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      const v = readVarint();
      if (v === null) break;
      fields.push({ fieldNumber, wireType, varint: v });
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) break;
      const v = buf.readBigUInt64LE(offset);
      offset += 8;
      fields.push({ fieldNumber, wireType, fixed64: v });
    } else if (wireType === 2) {
      const lenBig = readVarint();
      if (lenBig === null) break;
      const len = Number(lenBig);
      if (len < 0 || offset + len > buf.length) break;
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      fields.push({ fieldNumber, wireType, bytes: slice });
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) break;
      const v = buf.readUInt32LE(offset);
      offset += 4;
      fields.push({ fieldNumber, wireType, fixed32: v });
    } else {
      // Deprecated group wire types or malformed buffer — stop safely.
      break;
    }
  }

  return fields;
};

export const getUint32 = (fields: readonly ProtoField[], fieldNumber: number): number | null => {
  for (const f of fields) {
    if (f.fieldNumber === fieldNumber) {
      if (f.varint !== undefined) return Number(f.varint & 0xffffffffn);
      if (f.fixed32 !== undefined) return f.fixed32;
    }
  }
  return null;
};

export const getAllBytes = (fields: readonly ProtoField[], fieldNumber: number): Buffer[] => {
  const out: Buffer[] = [];
  for (const f of fields) {
    if (f.fieldNumber === fieldNumber && f.bytes) out.push(f.bytes);
  }
  return out;
};
