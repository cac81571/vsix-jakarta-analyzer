/**
 * テーブル ↔ 画面の逆引き (vscode API 非依存)。
 *
 * 画面のアクションは既存の呼び出しチェーン (maxDepth と訪問済みセットで再帰を切る) を
 * そのまま辿り、到達した SQL のテーブルと操作を記録する。
 * Mapper XML / アノテーション SQL にあって、どの xhtml のチェーンからも辿れないものは
 * 「画面から未使用」(バッチ専用など) として残す。
 *
 * 「使用テーブル」と CRUD 表の画面列は次の範囲を集計する:
 * - そのファイル自身のアクション
 * - そのファイルが参照するテンプレートと ui:include (推移的) のアクション
 * テンプレート側の「使用テーブル」に、利用元画面のアクションは混ぜない。
 * 「参照 n画面」の n は種別が画面のファイル数 (テンプレート単体は数えない)。
 */
import { AnalysisIndex, AnalysisNode, childrenOf, IndexedStatement } from './analysisIndex';
import { ScreenFile } from './screenInventory';
import { OP_LABEL, TableOp } from './sqlTables';
import { XhtmlAction } from './xhtmlParser';

export const OP_ORDER: TableOp[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'];

const CRUD_LETTER: Record<TableOp, string> = {
  INSERT: 'C',
  SELECT: 'R',
  UPDATE: 'U',
  DELETE: 'D',
  MERGE: 'M',
};

const LETTER_ORDER: TableOp[] = ['INSERT', 'SELECT', 'UPDATE', 'DELETE', 'MERGE'];

/** セルは C R U D (マージは M) の順。付いた操作だけを繋げる。 */
export function crudFlags(ops: Iterable<TableOp>): string {
  const set = new Set(ops);
  return LETTER_ORDER.filter((op) => set.has(op)).map((op) => CRUD_LETTER[op]).join('');
}

export interface StatementRef {
  id: string;
  file: string;
  line: number;
  sql: string;
  /** Bean.method → Service → statement id */
  path: string;
}

export interface TableActionUse {
  action: XhtmlAction;
  /** アクションが書いてあるファイル */
  source: ScreenFile;
  statements: StatementRef[];
}

export interface TableScreenUse {
  screen: ScreenFile;
  /** アクションの実体が別ファイル (テンプレート / インクルード) にあるとき、その画面パス */
  via: string[];
  actions: TableActionUse[];
}

export interface TableOpGroup {
  op: TableOp;
  label: string;
  screens: TableScreenUse[];
}

export interface UnusedStatement {
  id: string;
  type: string;
  namespace: string;
  file: string;
  line: number;
  sql: string;
  op: TableOp;
}

export interface TableEntry {
  name: string;
  ops: TableOpGroup[];
  unused: UnusedStatement[];
  /** 「参照 2画面 / 更新 1画面」 */
  description: string;
}

export interface ScreenTableRow {
  name: string;
  crud: string;
}

export interface TableIndex {
  tables: TableEntry[];
  /** ファイル絶対パス → 使用テーブル (画面は参照先込み、テンプレートは自分と自分の include のみ) */
  byScreen: Map<string, ScreenTableRow[]>;
}

interface Reach {
  table: string;
  op: TableOp;
  key: string;
  statementId: string;
  file: string;
  line: number;
  sql: string;
  path: string;
}

const PATH_KINDS = new Set(['bean', 'method', 'service', 'dao', 'mapper', 'statement']);

function usesClosure(screen: ScreenFile, byFile: Map<string, ScreenFile>): Set<string> {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const next = byFile.get(file);
    if (!next) return;
    for (const used of next.uses) walk(used);
  };
  walk(screen.file);
  return seen;
}

function pathText(parts: { kind: string; label: string }[], statementId: string): string {
  const bits: string[] = [];
  for (const part of parts) {
    if (part.kind === 'statement') continue;
    const bare = part.label.replace(/\(.*/, '');
    if (part.kind === 'bean') {
      bits.push(bare);
      continue;
    }
    if (part.kind === 'method' && bits.length > 0 && !bits[bits.length - 1].includes('.')) {
      bits[bits.length - 1] = `${bits[bits.length - 1]}.${bare}`;
      continue;
    }
    bits.push(part.label.replace(/\(\)$/, ''));
  }
  if (statementId && !bits[bits.length - 1]?.endsWith(statementId)) bits.push(statementId);
  return bits.join(' → ');
}

function statementIdOf(node: AnalysisNode, parts: { kind: string; label: string }[]): string {
  const fromLabel = /id="([^"]+)"/.exec(node.label)?.[1];
  if (fromLabel) return fromLabel;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].kind === 'mapper' || parts[i].kind === 'method') {
      return parts[i].label.replace(/\(.*/, '').split('.').pop() ?? '';
    }
  }
  return '';
}

/** resolveAction のツリーからテーブル到達を集める。kind==='tables' の集計ノードは辿らない。 */
function collectReaches(nodes: AnalysisNode[]): Reach[] {
  const out: Reach[] = [];
  const visit = (node: AnalysisNode, parts: { kind: string; label: string }[], stmt?: StatementRef & { key: string }) => {
    if (node.kind === 'tables') return;
    const nextParts = PATH_KINDS.has(node.kind) ? [...parts, { kind: node.kind, label: node.label }] : parts;
    let next = stmt;
    if (node.kind === 'statement' && node.location) {
      const id = statementIdOf(node, nextParts);
      next = {
        key: `${node.location.file}:${node.location.line}:${id}`,
        id,
        file: node.location.file,
        line: node.location.line,
        sql: node.sql ?? '',
        path: pathText(nextParts, id),
      };
    } else if (node.kind === 'sql' && node.description?.startsWith('@') && node.location) {
      const id = statementIdOf(node, nextParts);
      next = {
        key: `${node.location.file}:${node.location.line}:${id}`,
        id,
        file: node.location.file,
        line: node.location.line,
        sql: node.sql ?? '',
        path: pathText(nextParts, id),
      };
    }
    if (node.kind === 'table' && node.tableOp && next) {
      out.push({
        table: node.label,
        op: node.tableOp,
        key: next.key,
        statementId: next.id,
        file: next.file,
        line: next.line,
        sql: next.sql,
        path: next.path,
      });
    }
    for (const child of childrenOf(node)) visit(child, nextParts, next);
  };
  for (const node of nodes) visit(node, [], undefined);
  return out;
}

function screenCount(group: TableOpGroup): number {
  return group.screens.filter((s) => s.screen.role === 'screen').length;
}

function describe(ops: TableOpGroup[], unused: number): string {
  const parts = ops.filter((g) => screenCount(g) > 0).map((g) => `${g.label} ${screenCount(g)}画面`);
  if (unused > 0) parts.push(parts.length === 0 ? '画面から未使用' : `未使用 ${unused}`);
  return parts.join(' / ');
}

export function buildTableIndex(index: AnalysisIndex, screens: ScreenFile[]): TableIndex {
  const byFile = new Map(screens.map((s) => [s.file, s]));
  const closure = new Map(screens.map((s) => [s.file, usesClosure(s, byFile)]));
  const consumers = new Map<string, ScreenFile[]>();
  for (const screen of screens) {
    if (screen.role !== 'screen') continue;
    for (const file of closure.get(screen.file) ?? []) {
      if (file === screen.file) continue;
      const list = consumers.get(file) ?? [];
      list.push(screen);
      consumers.set(file, list);
    }
  }

  type Bucket = {
    screen: ScreenFile;
    via: Set<string>;
    actions: Map<string, TableActionUse>;
  };
  const usedKeys = new Set<string>();
  const tableOps = new Map<string, Map<TableOp, Map<string, Bucket>>>();

  const add = (table: string, op: TableOp, screen: ScreenFile, action: XhtmlAction, source: ScreenFile, stmt: StatementRef) => {
    let byOp = tableOps.get(table);
    if (!byOp) {
      byOp = new Map();
      tableOps.set(table, byOp);
    }
    let byScreen = byOp.get(op);
    if (!byScreen) {
      byScreen = new Map();
      byOp.set(op, byScreen);
    }
    let bucket = byScreen.get(screen.file);
    if (!bucket) {
      bucket = { screen, via: new Set(), actions: new Map() };
      byScreen.set(screen.file, bucket);
    }
    if (source.file !== screen.file) bucket.via.add(source.screenPath);
    const actionKey = `${source.file}:${action.line}:${action.expression}`;
    let use = bucket.actions.get(actionKey);
    if (!use) {
      use = { action, source, statements: [] };
      bucket.actions.set(actionKey, use);
    }
    if (!use.statements.some((s) => s.id === stmt.id && s.file === stmt.file && s.line === stmt.line)) use.statements.push(stmt);
  };

  for (const screen of screens) {
    for (const action of screen.actions) {
      const reaches = collectReaches(index.resolveAction(action));
      for (const reach of reaches) {
        usedKeys.add(`${reach.key}|${reach.table}|${reach.op}`);
        const stmt: StatementRef = {
          id: reach.statementId,
          file: reach.file,
          line: reach.line,
          sql: reach.sql,
          path: reach.path,
        };
        add(reach.table, reach.op, screen, action, screen, stmt);
        for (const consumer of consumers.get(screen.file) ?? []) {
          add(reach.table, reach.op, consumer, action, screen, stmt);
        }
      }
    }
  }

  const unusedByTable = new Map<string, UnusedStatement[]>();
  for (const st of index.listIndexedStatements()) {
    for (const table of st.tables) {
      if (usedKeys.has(`${st.key}|${table.name}|${table.op}`)) continue;
      const list = unusedByTable.get(table.name) ?? [];
      if (!list.some((u) => u.file === st.file && u.line === st.line && u.id === st.id && u.op === table.op)) {
        list.push({
          id: st.id,
          type: st.type,
          namespace: st.namespace,
          file: st.file,
          line: st.line,
          sql: st.sql,
          op: table.op,
        });
      }
      unusedByTable.set(table.name, list);
      if (!tableOps.has(table.name)) tableOps.set(table.name, new Map());
    }
  }

  const names = [...new Set([...tableOps.keys(), ...unusedByTable.keys()])].sort((a, b) => a.localeCompare(b, 'ja'));
  const tables: TableEntry[] = names.map((name) => {
    const byOp = tableOps.get(name) ?? new Map();
    const ops: TableOpGroup[] = OP_ORDER.filter((op) => byOp.has(op)).map((op) => {
      const screensForOp = [...(byOp.get(op)?.values() ?? [])]
        .map((bucket) => ({
          screen: bucket.screen,
          via: [...bucket.via].sort((a, b) => a.localeCompare(b, 'ja')),
          actions: [...bucket.actions.values()].sort((a, b) => a.action.line - b.action.line || a.action.expression.localeCompare(b.action.expression)),
        }))
        .sort((a, b) => a.screen.screenPath.localeCompare(b.screen.screenPath, 'ja') || a.screen.role.localeCompare(b.screen.role));
      return { op, label: OP_LABEL[op], screens: screensForOp };
    });
    const unused = (unusedByTable.get(name) ?? []).sort((a, b) => a.id.localeCompare(b.id) || a.line - b.line);
    return { name, ops, unused, description: describe(ops, unused.length) };
  });

  const byScreen = new Map<string, ScreenTableRow[]>();
  for (const screen of screens) {
    const rows: ScreenTableRow[] = [];
    for (const table of tables) {
      const flags = crudFlags(table.ops.filter((g) => g.screens.some((s) => s.screen.file === screen.file)).map((g) => g.op));
      if (flags) rows.push({ name: table.name, crud: flags });
    }
    byScreen.set(screen.file, rows);
  }
  return { tables, byScreen };
}

export function screenTables(tableIndex: TableIndex, screen: ScreenFile): ScreenTableRow[] {
  return tableIndex.byScreen.get(screen.file) ?? [];
}

function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function toCsv(rows: string[][]): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** 行=テーブル、列=種別が画面の xhtml、セル=CRUD の組み合わせ (空は無関係) */
export function tableMatrixCsv(tableIndex: TableIndex, screens: ScreenFile[]): string {
  const cols = screens.filter((s) => s.role === 'screen').sort((a, b) => a.screenPath.localeCompare(b.screenPath, 'ja'));
  const rows: string[][] = [['テーブル', ...cols.map((s) => s.screenPath)]];
  for (const table of tableIndex.tables) {
    rows.push([
      table.name,
      ...cols.map((screen) => crudFlags(table.ops.filter((g) => g.screens.some((s) => s.screen.file === screen.file)).map((g) => g.op))),
    ]);
  }
  return toCsv(rows);
}

export const TABLE_LONG_HEADER = ['テーブル', '操作', '画面パス', 'アクションEL', 'Bean.メソッド', 'ステートメントID'];

/** 1行につき テーブル×操作×画面×アクション×ステートメント。画面から未使用は画面・EL を空にする。 */
export function tableLongCsv(tableIndex: TableIndex): string {
  const rows: string[][] = [TABLE_LONG_HEADER];
  for (const table of tableIndex.tables) {
    for (const group of table.ops) {
      for (const screen of group.screens) {
        for (const action of screen.actions) {
          const statements = action.statements.length > 0 ? action.statements : [{ id: '', file: '', line: 0, sql: '', path: '' }];
          for (const statement of statements) {
            rows.push([
              table.name,
              group.label,
              screen.screen.screenPath,
              action.action.expression,
              `${action.action.bean}.${action.action.method}`,
              statement.id,
            ]);
          }
        }
      }
    }
    for (const unused of table.unused) {
      rows.push([table.name, OP_LABEL[unused.op], '', '', '', unused.id]);
    }
  }
  return toCsv(rows);
}

export function findTable(tableIndex: TableIndex, name: string): TableEntry | undefined {
  return tableIndex.tables.find((t) => t.name === name);
}

export type { IndexedStatement };
