import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun } from 'docx';
import { GET, HEAD } from '../src/app/api/preview/route';
import { GET as getLegacyPreview } from '../src/app/api/preview/[...path]/route';
import { GET as getPdfAsset } from '../src/app/api/pdf-assets/[...asset]/route';
import { GET as getWordPreview } from '../src/app/api/document-preview/route';
import pdfPackage from 'pdfjs-dist/package.json';
import { buildFilePreviewUrl } from '../src/lib/path-utils';

function request(filename: string, init?: ConstructorParameters<typeof NextRequest>[1], download = false) {
  return new NextRequest(new URL(buildFilePreviewUrl(filename, { download }), 'http://localhost'), init);
}

async function checkPdfAssets() {
  const requestAsset = (group: string, name: string) => getPdfAsset(new Request('http://localhost/api/pdf-assets'), {
    params: Promise.resolve({ asset: [pdfPackage.version, group, name] }),
  });
  const worker = await requestAsset('build', 'pdf.worker.min.mjs');
  assert.equal(worker.status, 200);
  assert.equal(worker.headers.get('content-type'), 'text/javascript');
  assert.match(await worker.text(), /WorkerMessageHandler/);
  const wasm = await requestAsset('wasm', 'openjpeg.wasm');
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.deepEqual([...new Uint8Array(await wasm.arrayBuffer()).slice(0, 4)], [0, 97, 115, 109]);
  assert.equal((await requestAsset('build', '../package.json')).status, 404);
}

async function checkWordPreview(directory: string) {
  const file = path.join(directory, 'Meeting notes – résumé #1.docx');
  const cell = (text: string) => new TableCell({ children: [new Paragraph(text)] });
  const document = new Document({ sections: [{ children: [
    new Paragraph({ text: 'Project update', heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ children: [new TextRun('Progress & next steps'), new TextRun({ text: 'Unicode ✓', break: 1 })] }),
    new Table({ rows: [new TableRow({ children: [cell('Owner'), cell('Design')] })] }),
  ] }] });
  await writeFile(file, await Packer.toBuffer(document));
  const read = (target: string) => getWordPreview(new NextRequest(`http://localhost/api/document-preview?path=${encodeURIComponent(target)}`));
  const response = await read(file);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    blocks: [
      { kind: 'paragraph', text: 'Project update', heading: 1, list: false },
      { kind: 'paragraph', text: 'Progress & next steps\nUnicode ✓', list: false },
      { kind: 'table', rows: [['Owner', 'Design']] },
    ],
    truncated: false,
  });

  assert.equal((await read(path.join(directory, 'Missing.docx'))).status, 404);
  assert.equal((await read(path.join(directory, 'Unsupported.doc'))).status, 400);
  const damaged = path.join(directory, 'Damaged.docx');
  await writeFile(damaged, 'This is not a Word archive.');
  assert.equal((await read(damaged)).status, 422);
}

async function main() {
  await checkPdfAssets();
  const directory = await mkdtemp(path.join(tmpdir(), 'eterx-file-preview-test-'));
  try {
    await checkWordPreview(directory);
    const pdf = path.join(directory, 'Résumé 100% #1.pdf');
    const contents = '%PDF-1.7\npreview bytes\n';
    await writeFile(pdf, contents);

    const metadata = await HEAD(request(pdf, { method: 'HEAD', headers: { Range: 'bytes=0-4' } }));
    assert.equal(metadata.status, 200);
    assert.equal(metadata.body, null);
    assert.equal(metadata.headers.get('accept-ranges'), 'bytes');
    assert.equal(metadata.headers.get('content-type'), 'application/pdf');
    assert.equal(metadata.headers.get('content-length'), String(contents.length));
    assert.match(metadata.headers.get('etag') || '', /^W\/".+"$/);
    assert.match(metadata.headers.get('content-disposition') || '', /filename\*=UTF-8''R%C3%A9sum%C3%A9%20100%25%20%231\.pdf$/);

    const start = await GET(request(pdf, { headers: { Range: 'bytes=0-4' } }));
    assert.equal(start.status, 206);
    assert.equal(start.headers.get('content-range'), `bytes 0-4/${contents.length}`);
    assert.equal(start.headers.get('content-length'), '5');
    assert.equal(start.headers.get('etag'), metadata.headers.get('etag'));
    assert.equal(await start.text(), contents.slice(0, 5));

    const tail = await GET(request(pdf, { headers: { Range: 'bytes=-6' } }));
    assert.equal(tail.status, 206);
    assert.equal(await tail.text(), contents.slice(-6));

    const invalid = await GET(request(pdf, { headers: { Range: 'bytes=500-' } }));
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('content-range'), `bytes */${contents.length}`);
    assert.equal(invalid.headers.get('content-length'), '0');
    assert.equal(invalid.body, null);

    const root = path.parse(pdf).root;
    const parts = pdf.slice(root.length).split(path.sep);
    if (process.platform === 'win32') parts.unshift(root.slice(0, -1));
    const legacy = await getLegacyPreview(new NextRequest('http://localhost/api/preview/legacy'), { params: Promise.resolve({ path: parts }) });
    assert.equal(legacy.status, 200);
    assert.equal(await legacy.text(), contents);
    await writeFile(pdf, contents + 'updated');
    const updated = await HEAD(request(pdf, { method: 'HEAD' }));
    assert.notEqual(updated.headers.get('etag'), metadata.headers.get('etag'));

    const html = path.join(directory, 'preview.html');
    const markup = '<html><head></head><body>Original</body></html>';
    await writeFile(html, markup);
    const inline = await GET(request(html));
    assert.equal(inline.headers.get('accept-ranges'), null);
    const rendered = await inline.text();
    assert.match(rendered, /<base href="\/api\/preview\//);
    assert.match(rendered, /preview-console/);

    const download = await GET(request(html, undefined, true));
    assert.match(download.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(await download.text(), markup);

    const missing = await HEAD(request(path.join(directory, 'missing.pdf'), { method: 'HEAD' }));
    assert.equal(missing.status, 404);
    assert.equal(missing.body, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

main().then(() => console.log('file preview integration tests passed')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
