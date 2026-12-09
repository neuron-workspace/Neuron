export function validPdfExport(name: unknown, pages: unknown): pages is string[] {
  if (typeof name !== 'string' || !name || name.length > 255 || /[\\/\x00-\x1f]/.test(name)) return false;
  if (!Array.isArray(pages) || pages.length < 1 || pages.length > 100) return false;
  let size = 0;
  for (const page of pages) {
    if (typeof page !== 'string') return false;
    size += page.length; if (size > 40_000_000 || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(page)) return false;
    const header = Buffer.from(page.slice(22, 66), 'base64');
    if (header.length < 24 || header.readUInt32BE(8) !== 13 || header.toString('ascii', 12, 16) !== 'IHDR') return false;
    const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
    if (!width || !height || width > 4096 || height > 4096 || width * height > 16_000_000) return false;
  }
  return true;
}

