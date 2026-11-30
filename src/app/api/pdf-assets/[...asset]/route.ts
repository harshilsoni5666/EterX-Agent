import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pdfPackage from 'pdfjs-dist/package.json';

export const runtime = 'nodejs';

const assets = {
  build: { directory: 'build', names: /^pdf\.worker\.min\.mjs$/, mime: 'text/javascript' },
  cmaps: { directory: 'cmaps', names: /^[\w-]+\.bcmap$/, mime: 'application/octet-stream' },
  iccs: { directory: 'iccs', names: /^[\w-]+\.icc$/, mime: 'application/octet-stream' },
  standard_fonts: { directory: 'standard_fonts', names: /^[\w-]+\.(?:pfb|ttf)$/, mime: 'application/octet-stream' },
  wasm: { directory: 'wasm', names: /^[\w-]+\.wasm$/, mime: 'application/wasm' },
  images: { directory: 'web/images', names: /^annotation-[\w-]+\.svg$/, mime: 'image/svg+xml' },
} as const;

export async function GET(request: Request, { params }: { params: Promise<{ asset: string[] }> }) {
  const [version, group, name, ...rest] = (await params).asset;
  const entry = Object.hasOwn(assets, group) ? assets[group as keyof typeof assets] : undefined;
  const fallback = group === 'wasm' && name === 'openjpeg_nowasm_fallback.js';
  if (version !== pdfPackage.version || rest.length || !entry || !name || (!fallback && !entry.names.test(name))) {
    return new Response(null, { status: 404 });
  }

  try {
    // The packaged launcher exposes its dependency archive through this path.
    const modules = process.env.ETERX_RUNTIME_MODULES || path.join(process.cwd(), 'node_modules');
    const bytes = await readFile(path.join(modules, 'pdfjs-dist', entry.directory, name), { signal: request.signal });
    return new Response(bytes, {
      headers: {
        'Content-Type': fallback ? 'text/javascript' : entry.mime,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
