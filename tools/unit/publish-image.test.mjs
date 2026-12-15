import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/main/ipc/publish/image-metadata.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const file = 'tools/.publish-image-test.cjs';
fs.writeFileSync(file, outputFiles[0].text);
const { stripImageMetadata } = createRequire(import.meta.url)('../.publish-image-test.cjs');
fs.rmSync(file);
const chunk = (type, data = '') => { const b = Buffer.from(data); const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, Buffer.from(type), b, Buffer.alloc(4)]); };
const sig = Buffer.from('89504e470d0a1a0a', 'hex');
const png = Buffer.concat([sig, chunk('IHDR'), ...['tEXt', 'iTXt', 'zTXt', 'eXIf'].map(t => chunk(t, 'private')), chunk('IDAT', 'pixels'), chunk('IEND')]);
assert.deepEqual(stripImageMetadata('image.png', png), Buffer.concat([sig, chunk('IHDR'), chunk('IDAT', 'pixels'), chunk('IEND')]));
const seg = (marker, data) => Buffer.concat([Buffer.from([255, marker, 0, data.length + 2]), Buffer.from(data)]);
const jpeg = Buffer.concat([Buffer.from([255, 216]), seg(0xe1, 'exif'), seg(0xed, 'iptc'), seg(0xe0, 'keep'), seg(0xda, ''), Buffer.from([1, 255, 0, 2, 255, 208, 3, 255, 217])]);
assert.deepEqual(stripImageMetadata('image.jpg', jpeg), Buffer.concat([Buffer.from([255, 216]), seg(0xe0, 'keep'), seg(0xda, ''), Buffer.from([1, 255, 0, 2, 255, 208, 3, 255, 217])]));
assert.throws(() => stripImageMetadata('x.png', png.subarray(0, -1)), /Invalid/);
assert.throws(() => stripImageMetadata('x.jpg', jpeg.subarray(0, -1)), /Invalid/);
