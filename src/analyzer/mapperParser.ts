/** MyBatis Mapper XML の軽量パーサ */
import { attr, decodeXmlEntities, lineOf, lineStarts, maskXmlComments } from './text';

export type StatementType = 'select' | 'insert' | 'update' | 'delete';

export interface MapperStatement {
  id: string;
  type: StatementType;
  file: string;
  namespace: string;
  line: number;
  body: string; // 生の XML 本文
}

export interface SqlFragment {
  id: string;
  file: string;
  line: number;
  body: string;
}

export interface MapperFile {
  file: string;
  namespace: string;
  line: number;
  statements: MapperStatement[];
  fragments: Map<string, SqlFragment>;
}

export function looksLikeMapper(text: string): boolean {
  return /<mapper\b[^>]*\bnamespace\s*=/.test(text);
}

export function parseMapperXml(file: string, text: string): MapperFile | undefined {
  const masked = maskXmlComments(text);
  const starts = lineStarts(text);
  const mm = /<mapper\b([^>]*)>/.exec(masked);
  if (!mm) return undefined;
  const namespace = attr(mm[1], 'namespace');
  if (!namespace) return undefined;
  const result: MapperFile = {
    file,
    namespace,
    line: lineOf(starts, mm.index),
    statements: [],
    fragments: new Map(),
  };
  const stRe = /<(select|insert|update|delete)\b([^>]*)>([\s\S]*?)<\/\1\s*>/g;
  let m: RegExpExecArray | null;
  while ((m = stRe.exec(masked))) {
    const id = attr(m[2], 'id');
    if (!id) continue;
    result.statements.push({
      id,
      type: m[1] as StatementType,
      file,
      namespace,
      line: lineOf(starts, m.index),
      body: m[3],
    });
  }
  const frRe = /<sql\b([^>]*)>([\s\S]*?)<\/sql\s*>/g;
  while ((m = frRe.exec(masked))) {
    const id = attr(m[1], 'id');
    if (!id) continue;
    result.fragments.set(id, { id, file, line: lineOf(starts, m.index), body: m[2] });
  }
  return result;
}

export type FragmentResolver = (refid: string, currentNs: string) => SqlFragment | undefined;

/**
 * 動的 SQL を「読める SQL」に展開する。
 * - <include refid> はフラグメントで置換 (<property> による ${} 置換にも対応)
 * - <where>/<set>/<trim>/<foreach> は prefix/open/close を補完
 * - <if>/<choose> 等の条件は全分岐を残す
 */
export function renderSql(body: string, ns: string, resolve: FragmentResolver): string {
  const expanded = expandIncludes(body, ns, resolve, 0, {});
  let sql = expanded
    .replace(/<selectKey\b[\s\S]*?<\/selectKey\s*>/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_s, inner: string) => inner.replace(/</g, '\u0001'));
  sql = processTags(sql).replace(/\u0001/g, '<');
  sql = decodeXmlEntities(sql);
  return normalize(sql);
}

function expandIncludes(
  body: string,
  ns: string,
  resolve: FragmentResolver,
  depth: number,
  props: Record<string, string>,
): string {
  if (depth > 10) return body;
  const out = body.replace(
    /<include\b([^>]*?)(?:\/>|>([\s\S]*?)<\/include\s*>)/g,
    (_s, attrs: string, inner?: string) => {
      const refid = attr(attrs, 'refid');
      if (!refid) return '';
      const localProps: Record<string, string> = { ...props };
      if (inner) {
        for (const p of inner.matchAll(/<property\b([^>]*)\/?>/g)) {
          const n = attr(p[1], 'name');
          const v = attr(p[1], 'value');
          if (n !== undefined && v !== undefined) localProps[n] = v;
        }
      }
      const resolvedId = refid.replace(/\$\{(\w+)\}/g, (s0, k: string) => localProps[k] ?? s0);
      const frag = resolve(resolvedId, ns);
      if (!frag) return ` /* include ${resolvedId} 未解決 */ `;
      const fragNs = resolvedId.includes('.') ? resolvedId.slice(0, resolvedId.lastIndexOf('.')) : ns;
      let fb = frag.body.replace(/\$\{(\w+)\}/g, (s0, k: string) => localProps[k] ?? s0);
      fb = expandIncludes(fb, fragNs, resolve, depth + 1, localProps);
      return ` ${fb} `;
    },
  );
  return out;
}

function processTags(sql: string): string {
  const stack: string[] = [];
  return sql.replace(/<(\/?)([\w:]+)([^>]*?)(\/?)>/g, (_s, closing: string, tag: string, attrs: string, self: string) => {
    const t = tag.toLowerCase();
    if (self) return ' ';
    if (closing) {
      return ` ${stack.pop() ?? ''} `;
    }
    let open = '';
    let close = '';
    switch (t) {
      case 'where':
        open = 'WHERE';
        break;
      case 'set':
        open = 'SET';
        break;
      case 'trim':
        open = attr(attrs, 'prefix') ?? '';
        close = attr(attrs, 'suffix') ?? '';
        break;
      case 'foreach':
        open = attr(attrs, 'open') ?? '';
        close = attr(attrs, 'close') ?? '';
        break;
    }
    stack.push(close);
    return ` ${open} `;
  });
}

function normalize(sql: string): string {
  return sql
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s{2,}/g, ' '))
    .filter((l) => l.length > 0)
    .join('\n');
}

export function oneLine(sql: string, max = 80): string {
  const s = sql.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
