/** Remove metadata containers while preserving encoded image bytes. Reject truncated containers. */
export function stripImageMetadata(name: string, bytes: Buffer): Buffer {
  if (/\.png$/i.test(name)) {
    const signature = Buffer.from('89504e470d0a1a0a', 'hex');
    if (!bytes.subarray(0, 8).equals(signature)) throw new Error('Invalid PNG image.');
    const parts: Buffer[] = [signature]; let offset = 8, ended = false;
    while (offset < bytes.length) {
      if (bytes.length - offset < 12) throw new Error('Invalid PNG image.');
      const length = bytes.readUInt32BE(offset), end = offset + 12 + length;
      if (end > bytes.length) throw new Error('Invalid PNG image.');
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      if (!['tEXt', 'iTXt', 'zTXt', 'eXIf'].includes(type)) parts.push(bytes.subarray(offset, end));
      offset = end;
      if (type === 'IEND') { ended = true; break; }
    }
    if (!ended || offset !== bytes.length) throw new Error('Invalid PNG image.');
    return Buffer.concat(parts);
  }
  if (!/\.jpe?g$/i.test(name)) return bytes;
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('Invalid JPEG image.');
  const parts = [bytes.subarray(0, 2)]; let offset = 2, scan = false, ended = false;
  while (offset < bytes.length) {
    const start = offset;
    if (scan) {
      while (offset < bytes.length) {
        if (bytes[offset++] !== 0xff) continue;
        while (offset < bytes.length && bytes[offset] === 0xff) offset++;
        if (offset >= bytes.length) throw new Error('Invalid JPEG image.');
        if (bytes[offset] === 0 || (bytes[offset] >= 0xd0 && bytes[offset] <= 0xd7)) { offset++; continue; }
        offset--; break;
      }
      parts.push(bytes.subarray(start, offset)); scan = false;
      if (offset >= bytes.length) throw new Error('Invalid JPEG image.');
    }
    const markerStart = offset;
    if (bytes[offset++] !== 0xff) throw new Error('Invalid JPEG image.');
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) throw new Error('Invalid JPEG image.');
    const marker = bytes[offset++];
    if (marker === 0xd9) { parts.push(bytes.subarray(markerStart, offset)); ended = true; break; }
    if (marker === 0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) throw new Error('Invalid JPEG image.');
    if (marker === 1) { parts.push(bytes.subarray(markerStart, offset)); continue; }
    if (offset + 2 > bytes.length) throw new Error('Invalid JPEG image.');
    const length = bytes.readUInt16BE(offset), end = offset + length;
    if (length < 2 || end > bytes.length) throw new Error('Invalid JPEG image.');
    if (marker !== 0xe1 && marker !== 0xed) parts.push(bytes.subarray(markerStart, end));
    offset = end;
    if (marker === 0xda) scan = true;
  }
  if (!ended || offset !== bytes.length) throw new Error('Invalid JPEG image.');
  return Buffer.concat(parts);
}
