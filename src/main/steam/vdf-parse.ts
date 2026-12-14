import { m } from '../i18n';

export type VdfValue = string | VdfObject;
export interface VdfObject {
  [key: string]: VdfValue;
}

const emptyObject = (): VdfObject => Object.create(null) as VdfObject;

type Token = '{' | '}' | { text: string };
const escapeCharacters: Record<string, string> = { n: '\n', t: '\t', r: '\r' };

const tokenize = (src: string, strict: boolean): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') {
      let end = i + 1;
      let value = '';
      while (end < src.length && src[end] !== '"') {
        if (src[end] === '\\' && end + 1 < src.length) {
          const next = src[end + 1]!;
          if (strict && !['n', 't', 'r', '\\', '"'].includes(next)) {
            throw new Error('Unsupported VDF escape sequence');
          }
          value += next === 'r' && !strict ? next : (escapeCharacters[next] ?? next);
          end += 2;
        } else {
          value += src[end];
          end += 1;
        }
      }
      if (strict && end === src.length) throw new Error('Unterminated VDF string');
      tokens.push({ text: value });
      i = end + 1;
    } else if (c === '{' || c === '}') {
      tokens.push(c);
      i += 1;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (strict && !/\s/.test(c)) {
      if (c === '#' || c === '[' || c === ']' || c === '\0') throw new Error('Unsupported VDF syntax');
      let end = i + 1;
      while (end < src.length && !/[\s"{}\[\]\0]/.test(src[end]!)) end += 1;
      tokens.push({ text: src.slice(i, end) });
      i = end;
    } else {
      i += 1;
    }
  }
  return tokens;
};

const parseBlock = (
  tokens: Token[],
  start: number,
  strict: boolean,
): { value: VdfObject; next: number } => {
  const obj = emptyObject();
  let i = start;
  while (i < tokens.length) {
    const key = tokens[i++]!;
    if (key === '}') return { value: obj, next: i };
    const entry = tokens[i++];
    if (typeof key === 'string' || entry === undefined || entry === '}') {
      if (strict) throw new Error('Invalid VDF key or value');
      break;
    }
    if (strict && Object.hasOwn(obj, key.text)) throw new Error('Duplicate VDF key');
    if (entry === '{') {
      const sub = parseBlock(tokens, i, strict);
      obj[key.text] = sub.value;
      i = sub.next;
    } else {
      obj[key.text] = entry.text;
    }
  }
  if (strict) throw new Error('Unterminated VDF block');
  return { value: obj, next: i };
};

export const parseVdf = (src: string, strict = false): VdfObject => {
  const tokens = tokenize(src, strict);
  const root = emptyObject();
  const rootKey = tokens[0];
  if (typeof rootKey !== 'object' || tokens[1] !== '{') {
    if (strict) throw new Error('Invalid VDF root');
    return root;
  }
  const parsed = parseBlock(tokens, 2, strict);
  if (strict && parsed.next !== tokens.length) throw new Error('Unexpected tokens after VDF root');
  root[rootKey.text] = parsed.value;
  return root;
};

export const findVdfKey = (obj: VdfObject, name: string): string | undefined => {
  const lower = name.toLowerCase();
  const keys = Object.keys(obj).filter((key) => key.toLowerCase() === lower);
  if (keys.length > 1) throw new Error(m('Неоднозначный ключ VDF: ', 'Ambiguous VDF key: ') + name);
  return keys[0];
};

export const findVdfObject = (root: VdfObject | null, ...path: string[]): VdfObject | null => {
  let obj = root;
  for (const name of path) {
    if (!obj) return null;
    const key = findVdfKey(obj, name);
    if (key === undefined) return null;
    const child: VdfValue = obj[key]!;
    if (typeof child !== 'object') throw new Error(m('Ожидался раздел VDF: ', 'Expected a VDF section: ') + name);
    obj = child;
  }
  return obj;
};

export const emptyVdf = (): VdfObject => emptyObject();

const escapeValue = (s: string): string =>
  s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r');

const stringify = (obj: VdfObject, indent: number): string => {
  const tab = '\t'.repeat(indent);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      lines.push(`${tab}"${escapeValue(key)}"\t\t"${escapeValue(value)}"`);
    } else {
      lines.push(`${tab}"${escapeValue(key)}"`);
      lines.push(`${tab}{`);
      lines.push(stringify(value, indent + 1));
      lines.push(`${tab}}`);
    }
  }
  return lines.join('\n');
};

export const writeVdfString = (root: VdfObject): string => {
  const entries = Object.entries(root);
  if (entries.length === 0) return '';
  const [key, value] = entries[0]!;
  if (typeof value === 'string') return `"${escapeValue(key)}"\t\t"${escapeValue(value)}"\n`;
  return `"${escapeValue(key)}"\n{\n${stringify(value, 1)}\n}\n`;
};

export const getObj = (parent: VdfObject, key: string): VdfObject => {
  const cur = parent[key];
  if (cur && typeof cur === 'object') return cur;
  const fresh = emptyObject();
  parent[key] = fresh;
  return fresh;
};
