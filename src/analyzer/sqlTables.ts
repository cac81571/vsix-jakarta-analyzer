/** SQL からテーブル名を抽出 (ベストエフォート) */

export type TableOp = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'MERGE';

export interface TableRef {
  name: string; // 表示名 (stripSchema 時はスキーマ除去)
  fullName: string;
  op: TableOp;
}

/** テーブル一覧・CSV・関連テーブル表示用の操作略号 (C/R/U/D、マージは M) */
export const OP_LABEL: Record<TableOp, string> = {
  INSERT: 'C',
  SELECT: 'R',
  UPDATE: 'U',
  DELETE: 'D',
  MERGE: 'M',
};

const IDENT = '(?:[A-Za-z_][\\w$#]*|"[^"]+"|`[^`]+`|\\[[^\\]]+\\])';
const QUALIFIED = `(${IDENT}(?:\\s*\\.\\s*${IDENT})*)`;
const EXCLUDE = new Set(['DUAL', 'SELECT', 'LATERAL', 'TABLE', 'ONLY', '__DYN__', 'UNNEST', 'WITH', 'VALUES', 'SET']);
const FROM_TERMINATORS = new Set([
  'WHERE', 'GROUP', 'ORDER', 'HAVING', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'LIMIT', 'OFFSET', 'FETCH', 'FOR',
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'ON', 'WINDOW', 'CONNECT', 'START', 'RETURNING',
  'SET', 'VALUES', 'USING', 'OUTER', 'STRAIGHT_JOIN',
]);
const FUNC_WITH_FROM = new Set(['EXTRACT', 'TRIM', 'SUBSTRING', 'POSITION', 'OVERLAY']);

function clean(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/#\{[^}]*\}/g, '?')
    .replace(/\$\{[^}]*\}/g, ' __DYN__ ');
}

function unquote(s: string): string {
  return s.replace(/\s+/g, '').replace(/["`\[\]]/g, '');
}

function enclosingFunction(sql: string, idx: number): string | undefined {
  let depth = 0;
  for (let i = idx - 1; i >= 0; i--) {
    const c = sql[i];
    if (c === ')') depth++;
    else if (c === '(') {
      if (depth === 0) {
        const m = /(\w+)\s*$/.exec(sql.slice(0, i));
        return m ? m[1].toUpperCase() : undefined;
      }
      depth--;
    }
  }
  return undefined;
}

export function extractTables(sql: string, stripSchema = false): TableRef[] {
  const s = clean(sql);
  const found: { idx: number; full: string; op: TableOp }[] = [];
  const add = (idx: number, raw: string, op: TableOp) => {
    const full = unquote(raw);
    const last = full.split('.').pop()!;
    if (!last || EXCLUDE.has(last.toUpperCase()) || FROM_TERMINATORS.has(last.toUpperCase())) return;
    found.push({ idx, full, op });
  };
  let m: RegExpExecArray | null;

  // UPDATE t
  const upd = new RegExp(`\\bUPDATE\\s+${QUALIFIED}`, 'gi');
  while ((m = upd.exec(s))) {
    const before = s.slice(0, m.index).trimEnd().toUpperCase();
    if (/\b(FOR|KEY)$/.test(before)) continue; // FOR UPDATE / ON DUPLICATE KEY UPDATE
    const after = s.slice(m.index + m[0].length).trimStart();
    if (after.startsWith('=')) continue;
    add(m.index, m[1], 'UPDATE');
  }
  // INSERT INTO / MERGE INTO
  const ins = new RegExp(`\\b(INSERT\\s+(?:ALL\\s+)?INTO|MERGE\\s+INTO|INTO)\\s+${QUALIFIED}`, 'gi');
  while ((m = ins.exec(s))) {
    add(m.index, m[2], /^MERGE/i.test(m[1]) ? 'MERGE' : 'INSERT');
  }
  // DELETE t (FROM なし: Oracle)
  const del = new RegExp(`\\bDELETE\\s+(?!FROM\\b)${QUALIFIED}`, 'gi');
  while ((m = del.exec(s))) add(m.index, m[1], 'DELETE');
  // JOIN t
  const join = new RegExp(`\\bJOIN\\s+${QUALIFIED}\\s*(\\()?`, 'gi');
  while ((m = join.exec(s))) {
    if (m[2]) continue; // 関数
    add(m.index, m[1], 'SELECT');
  }
  // FROM a x, b y
  const from = /\bFROM\b/gi;
  while ((m = from.exec(s))) {
    const fn = enclosingFunction(s, m.index);
    if (fn && FUNC_WITH_FROM.has(fn)) continue;
    const isDelete = /\bDELETE\s*$/i.test(s.slice(0, m.index));
    const op: TableOp = isDelete ? 'DELETE' : 'SELECT';
    for (const item of fromItems(s, m.index + m[0].length)) {
      if (item.text.startsWith('(')) continue;
      const im = new RegExp(`^${QUALIFIED}\\s*(\\()?`).exec(item.text);
      if (!im || im[2]) continue;
      add(item.idx, im[1], op);
    }
  }
  found.sort((a, b) => a.idx - b.idx);
  const seen = new Set<string>();
  const res: TableRef[] = [];
  for (const f of found) {
    const name = stripSchema ? f.full.split('.').pop()! : f.full;
    const key = `${name.toUpperCase()}|${f.op}`;
    if (seen.has(key)) continue;
    seen.add(key);
    res.push({ name, fullName: f.full, op: f.op });
  }
  return res;
}

function fromItems(s: string, start: number): { idx: number; text: string }[] {
  const items: { idx: number; text: string }[] = [];
  let depth = 0;
  let itemStart = start;
  let i = start;
  const push = (end: number) => {
    const raw = s.slice(itemStart, end);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text) items.push({ idx: itemStart + lead, text });
  };
  while (i < s.length) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0) {
      if (c === ';') break;
      if (c === ',') {
        push(i);
        itemStart = i + 1;
      } else if (/[A-Za-z_]/.test(c) && (i === 0 || !/[\w$#."]/.test(s[i - 1]))) {
        const w = /^[A-Za-z_]\w*/.exec(s.slice(i))![0];
        if (FROM_TERMINATORS.has(w.toUpperCase()) && i > itemStart && s.slice(itemStart, i).trim()) break;
        if (FROM_TERMINATORS.has(w.toUpperCase())) break;
        i += w.length;
        continue;
      }
    }
    i++;
  }
  push(i);
  return items;
}
