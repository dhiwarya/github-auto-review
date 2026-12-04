import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const extensions = new Set(['.js', '.css', '.html', '.svg', '.json']);

async function precompress(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const filename = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await precompress(filename);
    } else if (entry.isFile() && extensions.has(path.extname(entry.name)) && (await stat(filename)).size >= 1024) {
      const data = await readFile(filename);
      const [br, gz] = await Promise.all([
        brotliAsync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
        gzipAsync(data, { level: 9 }),
      ]);
      await Promise.all([writeFile(`${filename}.br`, br), writeFile(`${filename}.gz`, gz)]);
    }
  }
}

await precompress(path.join(import.meta.dirname, '../web/dist'));
