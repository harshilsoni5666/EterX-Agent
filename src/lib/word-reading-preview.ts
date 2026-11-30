import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';
import { DOMParser } from '@xmldom/xmldom';
import type { WordPreviewBlock, WordReadingPreview } from './document-preview-types';

const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_BLOCKS = 1200;
const MAX_TABLE_ROWS = 400;
const MAX_TABLE_COLUMNS = 64;
const MAX_TABLE_CELLS = 8000;
const MAX_CHARACTERS = 300_000;
const WORD_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const inflateEntry = promisify(inflateRaw);

type ZipEntry = {
  header: { size: number; method: number; crc: number; flags: number };
  getCompressedData(): Buffer;
};

const AdmZip = require('adm-zip') as new (bytes: Buffer) => { getEntry(name: string): ZipEntry | null };

export class WordPreviewError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

async function readDocument(source: string, signal: AbortSignal) {
  const file = await open(source, 'r');
  try {
    const stats = await file.stat();
    if (!stats.isFile()) throw new WordPreviewError('This document is unavailable.', 404);
    if (stats.size > MAX_DOCUMENT_BYTES) throw new WordPreviewError('This document is too large for reading view.', 413);
    const bytes = Buffer.allocUnsafe(stats.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new WordPreviewError('This document changed while it was being read.', 409);
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function elements(parent: Element, name?: string) {
  return Array.from(parent.childNodes).filter((node): node is Element => node.nodeType === 1
    && (node as Element).namespaceURI === parent.namespaceURI
    && (name === undefined || (node as Element).localName === name));
}

function paragraphText(paragraph: Element) {
  const text: string[] = [];
  const visit = (element: Element) => {
    if (element.localName === 't') text.push(element.textContent || '');
    else if (element.localName === 'tab') text.push('\t');
    else if (element.localName === 'br' || element.localName === 'cr') text.push('\n');
    else if (!['del', 'moveFrom', 'drawing', 'pict', 'pPr', 'rPr'].includes(element.localName)) elements(element).forEach(visit);
  };
  visit(paragraph);
  return text.join('');
}

function documentBlocks(body: Element): WordReadingPreview {
  const blocks: WordPreviewBlock[] = [];
  let characters = 0;
  let tableCells = 0;
  let truncated = false;
  const visit = (container: Element) => {
    for (const element of elements(container)) {
      if (blocks.length >= MAX_BLOCKS || characters >= MAX_CHARACTERS) { truncated = true; break; }
      if (element.localName === 'p') {
        const text = paragraphText(element).slice(0, MAX_CHARACTERS - characters);
        if (!text.trim()) continue;
        const properties = elements(element, 'pPr')[0];
        const style = properties && elements(properties, 'pStyle')[0]?.getAttributeNS(element.namespaceURI, 'val');
        const heading = style === 'Title' ? 1 : Number(style?.match(/^heading\s*([1-9])$/i)?.[1]) || undefined;
        const list = Boolean(properties && elements(properties, 'numPr').length);
        blocks.push({ kind: 'paragraph', text, heading, list });
        characters += text.length;
        if (characters >= MAX_CHARACTERS) truncated = true;
      } else if (element.localName === 'tbl') {
        const rows = elements(element, 'tr');
        const table: string[][] = [];
        for (const row of rows.slice(0, MAX_TABLE_ROWS)) {
          if (tableCells >= MAX_TABLE_CELLS || characters >= MAX_CHARACTERS) { truncated = true; break; }
          const rowCells = elements(row, 'tc');
          const cells: string[] = [];
          for (const cell of rowCells.slice(0, MAX_TABLE_COLUMNS)) {
            if (tableCells >= MAX_TABLE_CELLS || characters >= MAX_CHARACTERS) { truncated = true; break; }
            const text = elements(cell, 'p').map(paragraphText).join('\n').slice(0, MAX_CHARACTERS - characters);
            cells.push(text);
            characters += text.length;
            tableCells++;
          }
          if (rowCells.length > MAX_TABLE_COLUMNS) truncated = true;
          table.push(cells);
        }
        if (rows.length > MAX_TABLE_ROWS) truncated = true;
        if (table.length) blocks.push({ kind: 'table', rows: table });
      } else if (element.localName === 'sdt' || element.localName === 'sdtContent' || element.localName === 'customXml') visit(element);
    }
  };
  visit(body);
  return { blocks, truncated };
}

export async function readWordPreview(source: string, signal: AbortSignal): Promise<WordReadingPreview> {
  const input = await readDocument(source, signal);
  signal.throwIfAborted();
  const entry = new AdmZip(input).getEntry('word/document.xml');
  if (!entry || (entry.header.flags & 1) !== 0 || ![0, 8].includes(entry.header.method)) throw new WordPreviewError('This file could not be read as a Word document.');
  if (entry.header.size > MAX_XML_BYTES) throw new WordPreviewError('This document is too large for reading view.', 413);
  const compressed = entry.getCompressedData();
  const bytes = entry.header.method === 0 ? compressed : await inflateEntry(compressed, { maxOutputLength: MAX_XML_BYTES });
  if (bytes.length !== entry.header.size || crc32(bytes) !== entry.header.crc) throw new WordPreviewError('This Word document is incomplete or damaged.');
  signal.throwIfAborted();

  const xml = bytes.toString('utf8');
  if (/<!DOCTYPE\b/i.test(xml)) throw new WordPreviewError('This document uses an unsupported XML format.');
  const malformed = () => { throw new WordPreviewError('This Word document is incomplete or damaged.'); };
  const document = new DOMParser({ errorHandler: { warning() {}, error: malformed, fatalError: malformed } }).parseFromString(xml, 'application/xml');
  const root = document.documentElement;
  const body = root && root.localName === 'document' && WORD_NAMESPACES.has(root.namespaceURI || '') && elements(root, 'body')[0];
  if (!body) throw new WordPreviewError('This file could not be read as a Word document.');
  return documentBlocks(body);
}
