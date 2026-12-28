import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Include lazy chunks (QR decoder, crypto worker, markdown) even before first use.
// Only static build outputs are eligible, never runtime URLs or application data.
// A build made with `vite build --outDir <folder>` passes the same folder here.
const dist = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../dist/', import.meta.url);
const assets = readdirSync(new URL('assets/', dist))
  .filter((name) => /^[\w.-]+\.(?:js|mjs|css|woff2|wasm|svg|png)$/.test(name))
  .sort()
  .map((name) => '/assets/' + name);
if (!assets.some((path) => path.endsWith('.js'))) throw new Error('Missing mobile application bundle');
const worker = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const version = createHash('sha256').update(worker).update(JSON.stringify(assets))
  .update(readFileSync(new URL('index.html', dist))).digest('hex').slice(0, 16);
const manifest = JSON.stringify({ version, assets });
writeFileSync(new URL('sw.js', dist), 'self.__CLIORA_SHELL = ' + manifest + ';\n' + worker);
