/**
 * ワークスペース内の xhtml から画面一覧・アクション一覧を作る (vscode API 非依存)。
 *
 * 種別の決め方 (除外はしない。説明用の印だけ付ける):
 * - テンプレート: 他ファイルの ui:composition / ui:decorate の template から参照される。
 *   参照が無くても <ui:insert> を含み <body>/<h:body> を持たないファイル。
 * - インクルード: 他ファイルの ui:include src から参照され、テンプレートではないファイル。
 * - 画面: それ以外。ui:composition template="..." でレイアウトを使うビューも含む。
 *
 * パス解決:
 * - "/layout/x.xhtml" の先頭 / は webapp ルート (src/main/webapp または WebContent) からの相対。
 * - 先頭 / が無い場合は参照元ファイルからの相対。
 * - #{...} / ${...} を含むパスは解決しない。
 */
import * as path from 'path';
import { AnalysisNode } from './analysisIndex';
import { decodeXmlEntities, maskXmlComments } from './text';
import { parseXhtml, XhtmlAction } from './xhtmlParser';

export type ScreenRole = 'screen' | 'template' | 'include';

export const ROLE_LABEL: Record<ScreenRole, string> = {
  screen: '画面',
  template: 'テンプレート',
  include: 'インクルード',
};

export interface ScreenFile {
  /** 正規化済み絶対パス */
  file: string;
  /** webapp ルート (無ければワークスペースルート) からの相対パス。区切りは / */
  screenPath: string;
  /** screenPath のディレクトリ部分。ルート直下は '' */
  folder: string;
  /** ファイル名 */
  fileName: string;
  title?: string;
  role: ScreenRole;
  actions: XhtmlAction[];
  /** このファイルが直接参照するテンプレート / ui:include の絶対パス */
  uses: string[];
}

export interface ScreenFolder {
  /** '' は webapp ルート */
  path: string;
  name: string;
  folders: ScreenFolder[];
  screens: ScreenFile[];
}

interface FaceletInfo {
  title?: string;
  includes: string[];
  templates: string[];
  hasInsert: boolean;
  hasBody: boolean;
}

const WEBAPP_MARKERS = ['/src/main/webapp/', '/src/main/webcontent/', '/webcontent/'];

export function toScreenPath(file: string, workspaceRoot: string): string {
  const norm = file.replace(/\\/g, '/');
  const lower = norm.toLowerCase();
  let cut = -1;
  for (const marker of WEBAPP_MARKERS) {
    const i = lower.lastIndexOf(marker);
    if (i >= 0) {
      const end = i + marker.length;
      if (end > cut) cut = end;
    }
  }
  if (cut >= 0) return norm.slice(cut);
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (lower.startsWith(root.toLowerCase() + '/')) return norm.slice(root.length + 1);
  return norm.split('/').pop() ?? norm;
}

function normPath(file: string): string {
  return path.normalize(path.resolve(file));
}

function visibleText(fragment: string): string {
  const output = /<(?:\w+:)?outputText\b[^>]*\bvalue\s*=\s*(["'])([\s\S]*?)\1/i.exec(fragment);
  const raw = output && !/[#$]\{/.test(output[2]) ? output[2] : fragment.replace(/<[^>]*>/g, ' ');
  const text = decodeXmlEntities(raw).replace(/\s+/g, ' ').trim();
  return text;
}

/** タイトル・include/template 参照を xhtml から取る */
export function parseFaceletInfo(text: string): FaceletInfo {
  const masked = maskXmlComments(text);
  const includes: string[] = [];
  const templates: string[] = [];
  let m: RegExpExecArray | null;
  const incRe = /<ui:include\b[^>]*\bsrc\s*=\s*(["'])([^"']+)\1/gi;
  while ((m = incRe.exec(masked))) includes.push(m[2].trim());
  const tplRe = /<ui:(?:composition|decorate)\b[^>]*\btemplate\s*=\s*(["'])([^"']+)\1/gi;
  while ((m = tplRe.exec(masked))) templates.push(m[2].trim());

  let title: string | undefined;
  const defRe = /<ui:define\b([^>]*)>([\s\S]*?)<\/ui:define>/gi;
  while ((m = defRe.exec(masked))) {
    const name = /\bname\s*=\s*(["'])([^"']+)\1/i.exec(m[1]);
    if (name && name[2].toLowerCase() === 'title') {
      const t = visibleText(m[2]);
      if (t) {
        title = t;
        break;
      }
    }
  }
  if (!title) {
    const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(masked);
    const t = titleTag ? visibleText(titleTag[1]) : '';
    if (t) title = t;
  }
  if (!title) {
    const head = /<(?:[\w-]+:)?head\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?head>/i.exec(masked);
    if (head) {
      const out = /<(?:[\w-]+:)?outputText\b[^>]*\bvalue\s*=\s*(["'])([\s\S]*?)\1/i.exec(head[1]);
      const t = out ? visibleText(out[0]) : '';
      if (t) title = t;
    }
  }
  return {
    title,
    includes,
    templates,
    hasInsert: /<ui:insert\b/i.test(masked),
    hasBody: /<(?:[\w-]+:)?body\b/i.test(masked),
  };
}

function resolveRef(fromFile: string, ref: string, byScreenPath: Map<string, string[]>): string | undefined {
  if (!ref || /[#$]\{/.test(ref)) return undefined;
  const clean = ref.split('?')[0].replace(/\\/g, '/').trim();
  if (!clean || /^[a-z]+:/i.test(clean)) return undefined;
  if (clean.startsWith('/')) {
    const rel = clean.replace(/^\/+/, '');
    const exact = byScreenPath.get(rel);
    if (exact?.length === 1) return exact[0];
    const suffix = [...byScreenPath.entries()].filter(([k]) => k.endsWith('/' + rel));
    if (suffix.length === 1 && suffix[0][1].length === 1) return suffix[0][1][0];
    return undefined;
  }
  const abs = normPath(path.join(path.dirname(fromFile), clean));
  for (const files of byScreenPath.values()) {
    if (files.includes(abs)) return abs;
  }
  return undefined;
}

export function buildScreenInventory(entries: { file: string; text: string; screenPath: string }[]): ScreenFile[] {
  const parsed = entries.map((e) => {
    const file = normPath(e.file);
    const screenPath = e.screenPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const slash = screenPath.lastIndexOf('/');
    const info = parseFaceletInfo(e.text);
    return {
      file,
      screenPath,
      folder: slash < 0 ? '' : screenPath.slice(0, slash),
      fileName: slash < 0 ? screenPath : screenPath.slice(slash + 1),
      title: info.title,
      actions: parseXhtml(e.text),
      info,
    };
  });
  const byScreenPath = new Map<string, string[]>();
  for (const p of parsed) {
    const arr = byScreenPath.get(p.screenPath) ?? [];
    arr.push(p.file);
    byScreenPath.set(p.screenPath, arr);
  }
  const templates = new Set<string>();
  const includes = new Set<string>();
  const usesByFile = new Map<string, string[]>();
  for (const p of parsed) {
    const uses: string[] = [];
    for (const ref of [...p.info.templates, ...p.info.includes]) {
      const hit = resolveRef(p.file, ref, byScreenPath);
      if (!hit || uses.includes(hit)) continue;
      uses.push(hit);
      if (p.info.templates.includes(ref)) templates.add(hit);
      else includes.add(hit);
    }
    usesByFile.set(p.file, uses);
  }
  const screens: ScreenFile[] = parsed.map((p) => {
    let role: ScreenRole = 'screen';
    if (templates.has(p.file) || (p.info.hasInsert && !p.info.hasBody)) role = 'template';
    else if (includes.has(p.file)) role = 'include';
    return {
      file: p.file,
      screenPath: p.screenPath,
      folder: p.folder,
      fileName: p.fileName,
      title: p.title,
      role,
      actions: p.actions,
      uses: usesByFile.get(p.file) ?? [],
    };
  });
  screens.sort((a, b) => a.screenPath.localeCompare(b.screenPath, 'ja') || a.file.localeCompare(b.file));
  return screens;
}

export function groupScreens(screens: ScreenFile[]): ScreenFolder {
  const root: ScreenFolder = { path: '', name: '', folders: [], screens: [] };
  const map = new Map<string, ScreenFolder>([['', root]]);
  const folderOf = (folderPath: string): ScreenFolder => {
    const found = map.get(folderPath);
    if (found) return found;
    const parentPath = folderPath.includes('/') ? folderPath.slice(0, folderPath.lastIndexOf('/')) : '';
    const parent = folderOf(parentPath);
    const name = parentPath ? folderPath.slice(parentPath.length + 1) : folderPath;
    const node: ScreenFolder = { path: folderPath, name, folders: [], screens: [] };
    parent.folders.push(node);
    map.set(folderPath, node);
    return node;
  };
  for (const screen of screens) {
    (screen.folder ? folderOf(screen.folder) : root).screens.push(screen);
  }
  const sortFolder = (folder: ScreenFolder) => {
    folder.folders.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    folder.screens.sort((a, b) => a.screenPath.localeCompare(b.screenPath, 'ja'));
    folder.folders.forEach(sortFolder);
  };
  sortFolder(root);
  return root;
}

/** アクションチェーンの「関連テーブル」集計を CSV 用の文字列にする */
export function formatRelatedTables(nodes: AnalysisNode[]): string {
  const summary = nodes.find((n) => n.kind === 'tables');
  return (summary?.children ?? [])
    .filter((c) => c.kind === 'table')
    .map((c) => (c.description ? `${c.label}(${c.description})` : c.label))
    .join('; ');
}

function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function toCsv(rows: string[][]): string {
  const body = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
  return `\uFEFF${body}\r\n`;
}

export const SCREEN_CSV_HEADER = ['画面パス', 'タイトル', '種別', 'アクション数'];
export const ACTION_CSV_HEADER = ['画面パス', '画面名', 'コンポーネント', 'ラベル', 'EL', 'Bean', 'メソッド', '行', '関連テーブル'];

export function screensToCsv(screens: ScreenFile[]): string {
  const rows = [SCREEN_CSV_HEADER];
  for (const s of screens) {
    rows.push([s.screenPath, s.title ?? '', ROLE_LABEL[s.role], String(s.actions.length)]);
  }
  return toCsv(rows);
}

export function actionsToCsv(screens: ScreenFile[], relatedTables: (screen: ScreenFile, action: XhtmlAction) => string): string {
  const rows = [ACTION_CSV_HEADER];
  for (const s of screens) {
    for (const a of s.actions) {
      rows.push([
        s.screenPath,
        s.title ?? '',
        a.tag,
        a.label ?? '',
        a.expression,
        a.bean,
        a.method,
        String(a.line + 1),
        relatedTables(s, a),
      ]);
    }
  }
  return toCsv(rows);
}
