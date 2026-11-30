import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.argv[2] ?? 8765);
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.wasm': 'application/wasm', '.wav': 'audio/wav', '.gz': 'application/gzip',
  '.zip': 'application/zip', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '': 'text/plain; charset=utf-8' };
const allowed = new Set(['index.html', 'styles.css', 'LICENSE', 'THIRD_PARTY_LICENSES.md', 'src', 'workers', 'models', 'audio', 'vendor', 'tests']);
const replayAsset = /^replay\/(?:manifest\.json|(?:clean|pause|correction|unfinished|interruption)-\d{2}\.wav)$/;

const server = createServer(async (request, response) => {
  try {
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname.slice(1)) || 'index.html';
    const parts = path.split('/');
    const isReplay = replayAsset.test(path);
    if (path.includes('\\') || path.includes(':') || (!allowed.has(parts[0]) && !isReplay) || parts.some(part => part.startsWith('.'))) {
      response.writeHead(404).end(); return;
    }
    const file = isReplay ? resolve(root, '.deps', ...parts) : resolve(root, ...parts);
    const info = await stat(file);
    if (!info.isFile()) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache',
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Resource-Policy': 'same-origin' });
    if (request.method === 'HEAD') response.end();
    else createReadStream(file).on('error', () => response.destroy()).pipe(response);
  } catch { response.writeHead(404).end(); }
});
server.listen(port, '127.0.0.1', () => console.log(`TinyDuplex: http://127.0.0.1:${server.address().port}`));
