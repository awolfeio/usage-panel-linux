import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererOut = path.join(root, 'dist', 'renderer');
fs.mkdirSync(rendererOut, { recursive: true });

for (const file of ['index.html', 'styles.css']) {
  fs.copyFileSync(path.join(root, 'src', 'renderer', file), path.join(rendererOut, file));
}

// Copy sql.js wasm file beside dist/core so packaged builds can load it reliably
const wasmSrc = path.join(root, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
if (fs.existsSync(wasmSrc)) {
  const coreOut = path.join(root, 'dist', 'core');
  fs.mkdirSync(coreOut, { recursive: true });
  fs.copyFileSync(wasmSrc, path.join(coreOut, 'sql-wasm.wasm'));
}
