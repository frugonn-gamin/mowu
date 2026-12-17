// Reading the library's files for the model: text files as text, images as
// images, PDFs (as a document for Claude, else their extracted text), Word,
// Excel and PowerPoint files as their text. No libraries: the browser's
// DecompressionStream unpacks zip and PDF streams.

import { toBase64 } from './store.js';

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|html?|css|js|ts|py|ya?ml|ini|log|sql|svg|rtf|ics|vcf)$/i;

export function kindOfFile(f) {
  const n = f.name || '';
  const m = (f.mime || '').toLowerCase();
  if (m.startsWith('image/') && m !== 'image/svg+xml') return 'image';
  if (m === 'application/pdf' || /\.pdf$/i.test(n)) return 'pdf';
  if (/\.docx$/i.test(n) || m.includes('wordprocessingml')) return 'docx';
  if (/\.xlsx$/i.test(n) || m.includes('spreadsheetml')) return 'xlsx';
  if (/\.pptx$/i.test(n) || m.includes('presentationml')) return 'pptx';
  if (m.startsWith('text/') || /json|xml|javascript|csv/.test(m) || TEXT_EXT.test(n)) return 'text';
  return 'binary';
}

async function inflate(bytes, format) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// The entries of a zip file (docx, xlsx, pptx are zips of XML files).
async function unzip(buffer, wanted) {
  const b = new Uint8Array(buffer);
  const v = new DataView(buffer);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('fichier zip illisible');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = {};
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!wanted(name)) continue;
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const raw = b.subarray(start, start + size);
    out[name] = new TextDecoder().decode(method === 0 ? raw : await inflate(raw, 'deflate-raw'));
  }
  return out;
}

const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

async function docxText(buffer) {
  const files = await unzip(buffer, (n) => n === 'word/document.xml');
  const xml = files['word/document.xml'] || '';
  return unxml(xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<[^>]+>/g, ''))
    .replace(/\n{3,}/g, '\n\n').trim();
}

async function xlsxText(buffer) {
  const files = await unzip(buffer, (n) => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n) || n === 'xl/workbook.xml');
  const shared = [...(files['xl/sharedStrings.xml'] || '').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => unxml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const names = [...(files['xl/workbook.xml'] || '').matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => unxml(m[1]));
  const sheets = Object.keys(files).filter((n) => n.startsWith('xl/worksheets/')).sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/)));
  const parts = [];
  sheets.forEach((n, i) => {
    const rows = [...files[n].matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
      [...r[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
        const attrs = c[1];
        const inner = c[2] || '';
        const val = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        if (/t="s"/.test(attrs) && val != null) return shared[Number(val)] ?? '';
        if (/t="inlineStr"/.test(attrs)) return unxml((inner.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || '');
        return val != null ? unxml(val) : '';
      }).join('\t'));
    parts.push(`## Feuille ${names[i] || i + 1}\n${rows.join('\n')}`);
  });
  return parts.join('\n\n');
}

async function pptxText(buffer) {
  const files = await unzip(buffer, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  return Object.keys(files)
    .sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/)))
    .map((n, i) => `## Diapositive ${i + 1}\n` + [...files[n].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => unxml(m[1])).join(' '))
    .join('\n\n');
}

// Rough text of a PDF: the text operators of its (deflated) content
// streams. Good enough for most simple documents; not for scans.
async function pdfText(buffer) {
  const raw = new Uint8Array(buffer);
  const latin = new TextDecoder('latin1').decode(raw);
  const chunks = [];
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(latin))) {
    const start = m.index + m[0].length;
    const end = latin.indexOf('endstream', start);
    if (end < 0) break;
    const dict = latin.slice(Math.max(0, m.index - 300), m.index);
    let data = raw.subarray(start, end);
    if (/FlateDecode/.test(dict)) {
      try {
        data = await inflate(data, 'deflate');
      } catch {
        continue;
      }
    } else if (/\/Filter/.test(dict)) {
      continue; // images and other encodings
    }
    const s = new TextDecoder('latin1').decode(data);
    if (!/\b(Tj|TJ)\b/.test(s)) continue;
    const lit = (x) => x.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) => ({ n: '\n', r: '', t: '\t', b: '', f: '', '(': '(', ')': ')', '\\': '\\' }[e] ?? String.fromCharCode(parseInt(e, 8))));
    const lines = [];
    for (const op of s.matchAll(/\[((?:\([^)]*(?:\\\)[^)]*)*\)|[^\]])*)\]\s*TJ|\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")|(T\*|Td|TD|ET)/g)) {
      if (op[1] != null) lines.push([...op[1].matchAll(/\(((?:\\.|[^\\)])*)\)/g)].map((x) => lit(x[1])).join(''));
      else if (op[2] != null) lines.push(lit(op[2]));
      else lines.push('\n');
    }
    chunks.push(lines.join('').replace(/[ \t]*\n[ \t]*/g, '\n'));
  }
  return chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// The content blocks read_file returns.
export async function readForModel(f, { offset = 0, maxChars = 60000, provider = '' } = {}) {
  if (!f.data) {
    return [{ type: 'text', text: `« ${f.name} » est sur le disque (${f.path || 'emplacement inconnu'}) mais Mowu n'en a pas le contenu : il peut seulement le déposer dans un formulaire (upload_file).` }];
  }
  const kind = kindOfFile(f);
  const buffer = await f.data.arrayBuffer();
  const clipText = (t, what) => {
    const part = t.slice(offset, offset + maxChars);
    const more = t.length > offset + maxChars ? `\n\n[… ${t.length - offset - maxChars} caractères de plus : read_file avec offset=${offset + maxChars}]` : '';
    return [{ type: 'text', text: `${what} « ${f.name} » (${t.length} caractères)${offset ? `, à partir du caractère ${offset}` : ''} :\n\n${part}${more}` }];
  };
  if (kind === 'image') {
    if (f.size > 5 * 1024 * 1024) return [{ type: 'text', text: `Image « ${f.name} » trop grande pour être montrée au modèle (plus de 5 Mo).` }];
    return [{ type: 'image', data: toBase64(buffer), mimeType: f.mime }, { type: 'text', text: `Image « ${f.name} ».` }];
  }
  if (kind === 'pdf') {
    let text = '';
    try {
      text = await pdfText(buffer);
    } catch {}
    if (provider === 'anthropic' && f.size <= 20 * 1024 * 1024 && !offset) {
      return [{ type: 'document', mimeType: 'application/pdf', data: toBase64(buffer), name: f.name, fallbackText: text }];
    }
    if (!text) return [{ type: 'text', text: `PDF « ${f.name} » : aucun texte extractible (document scanné ?).` }];
    return clipText(text, 'Texte extrait (approximatif) du PDF');
  }
  if (kind === 'docx') return clipText(await docxText(buffer), 'Texte du document Word');
  if (kind === 'xlsx') return clipText(await xlsxText(buffer), 'Contenu du classeur Excel');
  if (kind === 'pptx') return clipText(await pptxText(buffer), 'Texte de la présentation');
  if (kind === 'text') return clipText(new TextDecoder().decode(buffer), 'Contenu du fichier');
  return [{ type: 'text', text: `« ${f.name} » (${f.mime || 'type inconnu'}) n'est pas un fichier que Mowu sait lire ; il peut le déposer dans un formulaire (upload_file).` }];
}
