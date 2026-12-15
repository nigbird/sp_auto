/**
 * A small, non-validating XML tokenizer for the parts of an .xlsx file.
 *
 * Uploaded files are untrusted, so this deliberately does less than a full
 * XML parser: a DOCTYPE is rejected (no DTDs, so no external entities and no
 * entity expansion), only the five predefined entities and numeric character
 * references are decoded, and the scan is a single linear pass with no
 * backtracking regular expressions. Attributes are kept in null-prototype
 * objects, so attribute names such as "__proto__" are just keys.
 */

export type XmlAttrs = Record<string, string>;
export type XmlToken =
  | { type: 'open'; name: string; attrs: XmlAttrs; selfClosing: boolean }
  | { type: 'close'; name: string }
  | { type: 'text'; text: string };

export class XmlError extends Error {}

const localName = (qname: string) => {
  const i = qname.indexOf(':');
  return i >= 0 ? qname.slice(i + 1) : qname;
};

const ENTITY = /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g;
const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(ENTITY, (m, e: string) => {
    if (e[0] !== '#') return NAMED[e];
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

function parseAttrs(src: string): XmlAttrs {
  const attrs: XmlAttrs = Object.create(null);
  let i = 0;
  const n = src.length;
  while (i < n) {
    while (i < n && /\s/.test(src[i])) i++;
    const nameStart = i;
    while (i < n && src[i] !== '=' && !/\s/.test(src[i])) i++;
    const name = src.slice(nameStart, i);
    while (i < n && /\s/.test(src[i])) i++;
    if (!name || src[i] !== '=') { i++; continue; }
    i++;
    while (i < n && /\s/.test(src[i])) i++;
    const quote = src[i];
    if (quote !== '"' && quote !== "'") break;
    const end = src.indexOf(quote, i + 1);
    if (end < 0) throw new XmlError('Unterminated attribute value');
    const value = decodeEntities(src.slice(i + 1, end));
    attrs[name] = value;
    // Also reachable by local name (r:id → id) unless that name is taken.
    const local = localName(name);
    if (local !== name && !(local in attrs)) attrs[local] = value;
    i = end + 1;
  }
  return attrs;
}

/** Yields the tokens of `xml` in document order. Element names are returned without their namespace prefix. */
export function* tokenize(xml: string): Generator<XmlToken> {
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) { yield { type: 'text', text: decodeEntities(xml.slice(i)) }; return; }
    if (lt > i) yield { type: 'text', text: decodeEntities(xml.slice(i, lt)) };

    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError('Unterminated processing instruction');
      i = end + 2;
    } else if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError('Unterminated comment');
      i = end + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlError('Unterminated CDATA section');
      yield { type: 'text', text: xml.slice(lt + 9, end) };
      i = end + 3;
    } else if (xml[lt + 1] === '!') {
      throw new XmlError('DOCTYPE and other declarations are not allowed');
    } else if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt + 2);
      if (end < 0) throw new XmlError('Unterminated end tag');
      yield { type: 'close', name: localName(xml.slice(lt + 2, end).trim()) };
      i = end + 1;
    } else {
      // Find the closing '>' outside quoted attribute values ('>' is legal inside them).
      let j = lt + 1;
      let quote = '';
      for (; j < n; j++) {
        const ch = xml[j];
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
      }
      if (j >= n) throw new XmlError('Unterminated start tag');
      const selfClosing = xml[j - 1] === '/';
      const body = xml.slice(lt + 1, selfClosing ? j - 1 : j);
      let k = 0;
      while (k < body.length && !/\s/.test(body[k])) k++;
      yield { type: 'open', name: localName(body.slice(0, k)), attrs: parseAttrs(body.slice(k)), selfClosing };
      i = j + 1;
    }
  }
}

/** Escapes text for element content or a double-quoted attribute, dropping characters XML 1.0 can't hold. */
export function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
