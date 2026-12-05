import { createHash } from 'node:crypto';

// SIMULATED OMR. We have no real scanner images, so a "sheet image" is a
// binary blob that carries what an OMR engine would extract plus padding so
// that it has image-like size:
//
//   "PHSH" | u8 version | u32 headerLen | header JSON | u32 padLen | padding | 32-byte sha256(all before)
//
// header = { serial, applicantId, shift, centreId, bubbles }
// bubbles: 150 chars; A-D marked, '-' blank, '?' smudged/double-marked
// (cannot be read by machine -> manual review).
// A failed checksum or bad magic means the image is corrupt.

export interface SheetHeader {
  serial: string; // pre-printed OMR serial number: the sheet's identity
  applicantId: string;
  shift: string;
  centreId: string;
  bubbles: string;
}

const MAGIC = Buffer.from('PHSH');

export function encodeSheet(h: SheetHeader, padBytes = 2048, padSeed = 0): Buffer {
  const header = Buffer.from(JSON.stringify(h));
  const pad = Buffer.alloc(padBytes);
  for (let i = 0; i < padBytes; i++) pad[i] = (i * 31 + padSeed) & 0xff;
  const body = Buffer.concat([MAGIC, Buffer.from([1]), u32(header.length), header, u32(pad.length), pad]);
  return Buffer.concat([body, createHash('sha256').update(body).digest()]);
}

export class CorruptSheetError extends Error {
  readonly permanent = true;
}

export function decodeSheet(buf: Buffer): SheetHeader & { readable: boolean } {
  if (buf.length < 41 || !buf.subarray(0, 4).equals(MAGIC)) throw new CorruptSheetError('bad magic');
  const body = buf.subarray(0, buf.length - 32);
  const sum = buf.subarray(buf.length - 32);
  if (!createHash('sha256').update(body).digest().equals(sum)) throw new CorruptSheetError('checksum mismatch');
  const hl = body.readUInt32BE(5);
  const h = JSON.parse(body.subarray(9, 9 + hl).toString()) as SheetHeader;
  if (!/^[ABCD\-?]+$/.test(h.bubbles)) throw new CorruptSheetError('bad bubble data');
  return { ...h, readable: !h.bubbles.includes('?') };
}

/** Batch container uploaded by hubs: u32 count | (u32 len | sheet)* */
export function encodeBatch(sheets: Buffer[]): Buffer {
  return Buffer.concat([u32(sheets.length), ...sheets.flatMap((s) => [u32(s.length), s])]);
}
export function decodeBatch(buf: Buffer): Buffer[] {
  const n = buf.readUInt32BE(0);
  const out: Buffer[] = [];
  let off = 4;
  for (let i = 0; i < n; i++) {
    const len = buf.readUInt32BE(off);
    out.push(buf.subarray(off + 4, off + 4 + len));
    off += 4 + len;
  }
  if (off !== buf.length) throw new Error('batch length mismatch');
  return out;
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function u32(n: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** Deterministic PRNG so demo data, simulators and the scenario runner repeat from a seed. */
export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}
