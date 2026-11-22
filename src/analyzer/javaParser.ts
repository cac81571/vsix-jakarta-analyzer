/**
 * 軽量 Java パーサ (正規表現 + 括弧マッチング)。
 * 完全な構文解析ではなく、クラス・フィールド・メソッド・アノテーションの抽出に特化。
 */
import { lineOf, lineStarts, stripGenerics } from './text';

export interface Annotation {
  name: string; // 単純名 (例: Named)
  args: string; // 括弧内の元テキスト
}

export interface JavaField {
  name: string;
  type: string; // ジェネリクス除去後の型名
  annotations: Annotation[];
  line: number;
}

export interface JavaMethod {
  name: string;
  paramCount: number;
  params: string;
  line: number;
  annotations: Annotation[];
  /** 本体 '{' の次の位置 (本体なしの場合 -1) */
  bodyStart: number;
  /** 本体 '}' の位置 */
  bodyEnd: number;
}

export interface JavaClass {
  file: string;
  packageName: string;
  name: string;
  fqn: string;
  kind: 'class' | 'interface' | 'enum' | 'record';
  annotations: Annotation[];
  extendsTypes: string[];
  implementsTypes: string[];
  imports: string[];
  fields: JavaField[];
  methods: JavaMethod[];
  constants: Map<string, string>;
  line: number;
  text: string;
  masked: string;
  starts: number[];
}

/** コメントを空白に、文字列リテラルの中身を空白に置換 (位置は保持) */
export function maskJava(src: string): string {
  const out = src.split('');
  let i = 0;
  const n = src.length;
  const blankRange = (a: number, b: number) => {
    for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') {
      const e = src.indexOf('\n', i);
      const end = e < 0 ? n : e;
      blankRange(i, end);
      i = end;
    } else if (c === '/' && c2 === '*') {
      const e = src.indexOf('*/', i + 2);
      const end = e < 0 ? n : e + 2;
      blankRange(i, end);
      i = end;
    } else if (c === '"' && src.startsWith('"""', i)) {
      const e = src.indexOf('"""', i + 3);
      const end = e < 0 ? n : e;
      blankRange(i + 3, end);
      i = end + 3;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') {
        if (src[j] === '\\') j++;
        j++;
      }
      blankRange(i + 1, Math.min(j, n));
      i = j + 1;
    } else {
      i++;
    }
  }
  return out.join('');
}

/** 対応する閉じ括弧の位置 */
export function findMatching(masked: string, open: number): number {
  const o = masked[open];
  const c = o === '{' ? '}' : o === '(' ? ')' : o === '[' ? ']' : '>';
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === o) depth++;
    else if (ch === c) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return masked.length - 1;
}

const ANNOTATION_RE = /@([\w.]+)(?:\s*\(((?:[^()"]|"(?:[^"\\]|\\.)*"|\((?:[^()"]|"(?:[^"\\]|\\.)*")*\))*)\))?/g;

export function parseAnnotations(original: string): Annotation[] {
  const res: Annotation[] = [];
  ANNOTATION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ANNOTATION_RE.exec(original))) {
    if (m[1] === 'interface') continue;
    const name = m[1].split('.').pop()!;
    res.push({ name, args: m[2] ?? '' });
  }
  return res;
}

/** マスク済みテキストからアノテーションを除去 (位置は保持しない) */
function stripAnnotations(masked: string): string {
  return masked.replace(/@[\w.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?/g, ' ');
}

const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'synchronized', 'try', 'do', 'else', 'return', 'new', 'throw',
  'super', 'this', 'static', 'finally', 'case', 'default', 'assert', 'instanceof',
]);
export function isKeyword(s: string): boolean {
  return KEYWORDS.has(s);
}

function splitTypes(s: string): string[] {
  return stripGenerics(s)
    .split(',')
    .map((t) => t.trim().split(/\s+/)[0])
    .filter((t) => !!t);
}

function countParams(params: string): number {
  const p = stripGenerics(params).trim();
  if (!p) return 0;
  return p.split(',').length;
}

export function parseJava(file: string, text: string): JavaClass[] {
  const masked = maskJava(text);
  const starts = lineStarts(text);
  const pkg = /\bpackage\s+([\w.]+)\s*;/.exec(masked)?.[1] ?? '';
  const imports: string[] = [];
  const impRe = /\bimport\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/g;
  let im: RegExpExecArray | null;
  while ((im = impRe.exec(masked))) imports.push(im[1]);

  const classes: JavaClass[] = [];
  const typeRe = /\b(class|interface|enum|record)\s+(\w+)/g;
  let pos = 0;
  while (true) {
    typeRe.lastIndex = pos;
    const m = typeRe.exec(masked);
    if (!m) break;
    if (masked[m.index - 1] === '@') {
      // @interface (アノテーション定義) はスキップ
      const b = masked.indexOf('{', m.index);
      pos = b < 0 ? masked.length : findMatching(masked, b) + 1;
      continue;
    }
    const brace = masked.indexOf('{', m.index);
    if (brace < 0) break;
    const end = findMatching(masked, brace);
    // 宣言前のアノテーション・修飾子領域
    let regionStart = m.index;
    while (regionStart > 0 && !';}'.includes(masked[regionStart - 1])) regionStart--;
    const preamble = text.slice(regionStart, m.index);
    const header = stripGenerics(masked.slice(m.index, brace));
    const ext = /\bextends\s+([\s\S]+?)(?=\bimplements\b|$)/.exec(header)?.[1] ?? '';
    const impl = /\bimplements\s+([\s\S]+)$/.exec(header)?.[1] ?? '';
    const name = m[2];
    const cls: JavaClass = {
      file,
      packageName: pkg,
      name,
      fqn: pkg ? `${pkg}.${name}` : name,
      kind: m[1] as JavaClass['kind'],
      annotations: parseAnnotations(preamble.replace(/\bimport\s+[^;]*;|\bpackage\s+[^;]*;/g, '')),
      extendsTypes: splitTypes(ext),
      implementsTypes: splitTypes(impl),
      imports,
      fields: [],
      methods: [],
      constants: new Map(),
      line: lineOf(starts, m.index),
      text,
      masked,
      starts,
    };
    parseMembers(cls, brace + 1, end);
    classes.push(cls);
    pos = end + 1;
  }
  return classes;
}

function parseMembers(cls: JavaClass, start: number, end: number): void {
  const { masked, text, starts } = cls;
  let segStart = start;
  let i = start;
  while (i < end) {
    const ch = masked[i];
    if (ch === '{') {
      const close = findMatching(masked, i);
      const rawHeader = masked.slice(segStart, i);
      const header = stripAnnotations(rawHeader).trim();
      if (header.includes('=')) {
        // フィールド初期化子 (配列/匿名クラス/ラムダ) -> ';' まで継続
        i = close + 1;
        continue;
      }
      if (!/\b(class|interface|enum|record)\b/.test(header)) {
        const mm = /(\w+)\s*\(([^)]*)\)\s*(?:throws\s+[\w.,\s]+)?$/.exec(header);
        if (mm && !isKeyword(mm[1])) {
          const nameOffset = findNameOffset(masked, segStart, i, mm[1]);
          cls.methods.push({
            name: mm[1],
            params: mm[2].trim(),
            paramCount: countParams(mm[2]),
            line: lineOf(starts, nameOffset),
            annotations: parseAnnotations(text.slice(segStart, i)),
            bodyStart: i + 1,
            bodyEnd: close,
          });
        }
      }
      i = close + 1;
      segStart = i;
      continue;
    }
    if (ch === ';') {
      handleStatement(cls, segStart, i);
      segStart = i + 1;
    }
    i++;
  }
}

function findNameOffset(masked: string, from: number, to: number, name: string): number {
  const re = new RegExp(`\\b${name}\\s*\\(`, 'g');
  re.lastIndex = from;
  let last = from;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) && m.index < to) last = m.index;
  return last;
}

function handleStatement(cls: JavaClass, segStart: number, semi: number): void {
  const { masked, text, starts } = cls;
  const raw = masked.slice(segStart, semi);
  const header = stripAnnotations(raw).trim();
  if (!header) return;
  // 抽象メソッド / インタフェースメソッド
  const mm = /^(?:[\w\s.<>,?\[\]]*?\s)?(\w+)\s*\(([^)]*)\)\s*(?:throws\s+[\w.,\s]+)?$/.exec(header);
  if (mm && !header.includes('=') && !isKeyword(mm[1])) {
    cls.methods.push({
      name: mm[1],
      params: mm[2].trim(),
      paramCount: countParams(mm[2]),
      line: lineOf(starts, findNameOffset(masked, segStart, semi, mm[1])),
      annotations: parseAnnotations(text.slice(segStart, semi)),
      bodyStart: -1,
      bodyEnd: -1,
    });
    return;
  }
  const body = header.replace(/=[\s\S]*$/, '').trim();
  const noMods = body.replace(/\b(public|private|protected|static|final|transient|volatile)\b/g, ' ').trim();
  const fm = /^([\w.$]+(?:\s*<[\s\S]*>)?(?:\s*\[\s*\])*)\s+(\w+)$/.exec(noMods);
  if (!fm) return;
  const name = fm[2];
  const type = stripGenerics(fm[1]).replace(/\s|\[\]/g, '');
  const nameOffset = segStart + raw.search(new RegExp(`\\b${name}\\b\\s*(=|$)`));
  cls.fields.push({
    name,
    type,
    annotations: parseAnnotations(text.slice(segStart, semi).replace(/=[\s\S]*$/, '')),
    line: lineOf(starts, Math.max(segStart, nameOffset)),
  });
  // static final String 定数
  if (/\bstatic\b/.test(body) && /\bfinal\b/.test(body) && type === 'String') {
    const orig = text.slice(segStart, semi);
    const lit = /=\s*((?:"(?:[^"\\]|\\.)*"\s*\+?\s*)+)$/.exec(orig.trim());
    if (lit) {
      const v = [...lit[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join('');
      cls.constants.set(name, v);
    }
  }
}

export function annotationValue(a: Annotation, key = 'value'): string | undefined {
  const args = a.args.trim();
  if (!args) return undefined;
  const named = new RegExp(`\\b${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(args);
  if (named) return named[1];
  if (key === 'value') {
    const pos = /^"((?:[^"\\]|\\.)*)"/.exec(args);
    if (pos) return pos[1];
    // @Select({"a", "b"}) 形式
    const arr = /^\{([\s\S]*)\}$/.exec(args);
    if (arr) return [...arr[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join(' ');
  }
  return undefined;
}

export function hasAnnotation(list: Annotation[], ...names: string[]): Annotation | undefined {
  return list.find((a) => names.includes(a.name));
}
