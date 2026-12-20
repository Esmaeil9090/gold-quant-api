import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

export interface LocalAssetServerHandle {
  origin: string;
  port: number;
  close: () => Promise<void>;
}

export function resolveSafeStaticPath(rootDir: string, rawRequestUrl: string): string | null {
  const normalizedRoot = path.resolve(rootDir);
  const pathPart = (rawRequestUrl || '/').split('?')[0].split('#')[0];

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    return null;
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return null;
  }

  const mappedPath = decodedPath === '/' ? '/index.html' : decodedPath;
  const segments = mappedPath.split('/').filter(Boolean);
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.startsWith('.')) {
      return null;
    }
  }

  const resolvedPath = path.resolve(normalizedRoot, ...segments);
  const rootWithSep = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  if (!resolvedPath.startsWith(rootWithSep)) {
    return null;
  }

  return resolvedPath;
}

export const PREFERRED_LOOPBACK_PORTS: readonly number[] = [
  47123, 47124, 47125, 47126, 47127, 47128, 47129, 47130, 47131, 47132,
];

function listenOnPort(server: http.Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export async function startLocalAssetServer(
  rendererDistDir: string,
  preferredPorts: readonly number[] = PREFERRED_LOOPBACK_PORTS,
): Promise<LocalAssetServerHandle> {
  const rootDir = path.resolve(rendererDistDir);
  if (!fs.existsSync(path.join(rootDir, 'index.html'))) {
    throw new Error(
      `[localAssetServer] Missing production frontend bundle at ${rootDir}. Run "npm run prepare:frontend" first.`
    );
  }

  const server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const safeFilePath = resolveSafeStaticPath(rootDir, req.url || '/');
    if (!safeFilePath) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    fs.stat(safeFilePath, (statErr, stats) => {
      if (statErr || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(safeFilePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(stats.size),
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Permissions-Policy':
          'display-capture=(self), autoplay=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), encrypted-media=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), picture-in-picture=(self "https://www.youtube.com" "https://www.youtube-nocookie.com")',
      });

      if (method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(safeFilePath);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end();
      });
      stream.pipe(res);
    });
  });

  // Try deterministic loopback ports first so origin-keyed localStorage & partitioned cookies persist across restarts
  let bound = false;
  let lastErr: unknown = null;
  for (const candidatePort of [...preferredPorts, 0]) {
    try {
      await listenOnPort(server, candidatePort);
      bound = true;
      break;
    } catch (err: any) {
      lastErr = err;
      if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES') && candidatePort !== 0) {
        continue;
      }
      throw err;
    }
  }
  if (!bound) {
    throw lastErr || new Error('[localAssetServer] Failed to bind any loopback port.');
  }

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address.port !== 'number') {
    server.close();
    throw new Error('[localAssetServer] Failed to resolve bound loopback port.');
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      }),
  };
}
