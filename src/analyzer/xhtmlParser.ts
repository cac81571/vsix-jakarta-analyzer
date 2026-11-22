/** XHTML (JSF Facelets) からアクション EL 式を抽出 */
import { attr, lineOf, lineStarts, maskXmlComments } from './text';

export interface XhtmlAction {
  bean: string;
  method: string;
  expression: string; // #{...} 全体
  argCount: number;
  attribute: string; // action / actionListener / listener ...
  tag: string; // h:commandButton など
  label?: string; // ボタンの value / id / event
  line: number; // 0 始まり
  column: number;
}

/** 対象とする属性: action, actionListener, listener, valueChangeListener, *Listener など */
const ATTR_RE = /(?<![\w-])([\w:]*(?:action|Action|listener|Listener))\s*=\s*(["'])([\s\S]*?)\2/g;
const EL_RE = /[#$]\{\s*([A-Za-z_]\w*)((?:\s*\.\s*[A-Za-z_]\w*)+)\s*(?:\(([^)]*)\))?\s*\}/g;

export function parseXhtml(text: string): XhtmlAction[] {
  const masked = maskXmlComments(text);
  const starts = lineStarts(text);
  const res: XhtmlAction[] = [];
  let m: RegExpExecArray | null;
  ATTR_RE.lastIndex = 0;
  while ((m = ATTR_RE.exec(masked))) {
    const attribute = m[1];
    const value = m[3];
    const valueOffset = m.index + m[0].indexOf(m[2]) + 1;
    const tagStart = masked.lastIndexOf('<', m.index);
    const tagEnd = masked.indexOf('>', m.index + m[0].length);
    const tagText = masked.slice(tagStart, tagEnd < 0 ? masked.length : tagEnd + 1);
    const tag = /^<([\w:.-]+)/.exec(tagText)?.[1] ?? '?';
    const label = labelOf(tag, tagText);
    EL_RE.lastIndex = 0;
    let e: RegExpExecArray | null;
    while ((e = EL_RE.exec(value))) {
      const chain = e[2].split('.').map((x) => x.trim()).filter(Boolean);
      const args = e[3];
      const offset = valueOffset + e.index;
      const line = lineOf(starts, offset);
      res.push({
        bean: e[1],
        method: chain[chain.length - 1],
        expression: e[0],
        argCount: args === undefined || !args.trim() ? 0 : splitArgs(args).length,
        attribute,
        tag,
        label,
        line,
        column: offset - starts[line],
      });
    }
  }
  return res;
}

function labelOf(tag: string, tagText: string): string | undefined {
  const v = attr(tagText, 'value');
  if (v && !/[#$]\{/.test(v)) return v;
  if (/ajax$/i.test(tag) || /event$/i.test(tag)) {
    const ev = attr(tagText, 'event') ?? attr(tagText, 'type');
    if (ev) return `event=${ev}`;
  }
  return attr(tagText, 'id') ?? (v || undefined);
}

function splitArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of args) {
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth--;
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
