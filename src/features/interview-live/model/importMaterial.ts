import { unzipSync, strFromU8 } from 'fflate';

// Extract only the main document. Never load relationships, macros, images or tracked deletions.
export async function importMaterial(file: File) {
  if (!/\.docx$/i.test(file.name)) {
    if (file.size > 128000) throw new Error('Choose a text file under 128 KB.');
    return file.text();
  }
  if (file.size > 5_000_000) throw new Error('Choose a Word document under 5 MB.');
  const path = 'word/document.xml';
  const xml = unzipSync(new Uint8Array(await file.arrayBuffer()), {
    filter: entry => entry.name === path && entry.originalSize <= 8_000_000,
  })[path];
  if (!xml) throw new Error('Cannot read the Word document body.');
  const source = strFromU8(xml);
  if (/<!DOCTYPE/i.test(source)) throw new Error('Unsupported document.');
  const document = new DOMParser().parseFromString(source, 'application/xml');
  if (document.querySelector('parsererror')) throw new Error('Invalid Word document.');
  const ns = document.documentElement.namespaceURI;
  return Array.from(document.getElementsByTagNameNS(ns, 'p'), p =>
    Array.from(p.getElementsByTagNameNS(ns, 't'), node => node.textContent).join('').trim()
  ).filter(Boolean).join('\n');
}
