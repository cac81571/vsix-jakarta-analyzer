/**
 * ワークスペースのインデックスと呼び出しチェーン解析 (vscode API 非依存)。
 * Bean.method -> Service -> DAO/Mapper -> Mapper XML -> テーブル
 */
import { annotationValue, hasAnnotation, isKeyword, JavaClass, JavaMethod, parseJava } from './javaParser';
import { looksLikeMapper, MapperFile, MapperStatement, oneLine, parseMapperXml, renderSql, SqlFragment } from './mapperParser';
import { extractTables, OP_LABEL, TableOp, TableRef } from './sqlTables';
import { decapitalize } from './text';
import { XhtmlAction } from './xhtmlParser';

export type NodeKind =
  | 'action' | 'bean' | 'method' | 'service' | 'dao' | 'mapper' | 'statement' | 'sql' | 'table'
  | 'tables' | 'info' | 'warning';

export interface SourceLocation {
  file: string;
  line: number; // 0 始まり
}

export interface AnalysisNode {
  kind: NodeKind;
  label: string;
  description?: string;
  tooltip?: string;
  location?: SourceLocation;
  children?: AnalysisNode[];
  /** 遅延評価 (アクション展開時に解決) */
  resolve?: () => AnalysisNode[];
  /** SQL ノード用: 展開済み SQL 全文 */
  sql?: string;
  /** テーブルノード用: 操作種別 */
  tableOp?: TableOp;
  parent?: AnalysisNode;
}

export interface IndexedStatement {
  /** file:line:id */
  key: string;
  id: string;
  type: string;
  namespace: string;
  file: string;
  line: number;
  sql: string;
  tables: TableRef[];
}

export interface AnalysisOptions {
  stripSchema: boolean;
  maxDepth: number;
}

const DEFAULT_OPTIONS: AnalysisOptions = { stripSchema: false, maxDepth: 8 };

const KIND_LABEL: Partial<Record<NodeKind, string>> = {
  service: 'サービス',
  dao: 'DAO',
  mapper: 'Mapper',
  bean: 'Bean',
};

const SQLSESSION_METHODS = 'selectOne|selectList|selectMap|selectCursor|select|insert|update|delete';

interface CallSite {
  offset: number;
  line: number;
  kind: 'field' | 'self' | 'static' | 'sqlsession';
  receiver?: string;
  method: string;
  target?: JavaClass;
  statementRef?: string;
}

export class AnalysisIndex {
  private javaByFile = new Map<string, JavaClass[]>();
  private mapperByFile = new Map<string, MapperFile>();
  private dirty = true;
  private byFqn = new Map<string, JavaClass>();
  private bySimple = new Map<string, JavaClass[]>();
  private mappersByNs = new Map<string, MapperFile[]>();
  options: AnalysisOptions;

  constructor(options: Partial<AnalysisOptions> = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  /** ファイルを (再) 登録。拡張子で判定 */
  updateFile(file: string, text: string): void {
    this.removeFile(file);
    if (/\.java$/i.test(file)) {
      this.javaByFile.set(file, parseJava(file, text));
    } else if (/\.xml$/i.test(file) && looksLikeMapper(text)) {
      const mf = parseMapperXml(file, text);
      if (mf) this.mapperByFile.set(file, mf);
    }
    this.dirty = true;
  }

  removeFile(file: string): void {
    if (this.javaByFile.delete(file) || this.mapperByFile.delete(file)) this.dirty = true;
  }

  clear(): void {
    this.javaByFile.clear();
    this.mapperByFile.clear();
    this.dirty = true;
  }

  get stats() {
    this.ensure();
    return { classes: this.byFqn.size, mappers: this.mapperByFile.size };
  }

  private ensure(): void {
    if (!this.dirty) return;
    this.byFqn.clear();
    this.bySimple.clear();
    this.mappersByNs.clear();
    for (const list of this.javaByFile.values()) {
      for (const c of list) {
        this.byFqn.set(c.fqn, c);
        const arr = this.bySimple.get(c.name) ?? [];
        arr.push(c);
        this.bySimple.set(c.name, arr);
      }
    }
    for (const mf of this.mapperByFile.values()) {
      const arr = this.mappersByNs.get(mf.namespace) ?? [];
      arr.push(mf);
      this.mappersByNs.set(mf.namespace, arr);
    }
    this.dirty = false;
  }

  // ---------------------------------------------------------------- 解決系

  /** EL の Bean 名からクラスを解決 */
  findBean(name: string): JavaClass | undefined {
    this.ensure();
    let fallback: JavaClass | undefined;
    for (const c of this.byFqn.values()) {
      const named = hasAnnotation(c.annotations, 'Named');
      const managed = hasAnnotation(c.annotations, 'ManagedBean');
      if (named) {
        const v = annotationValue(named);
        if ((v ?? decapitalize(c.name)) === name) return c;
      }
      if (managed) {
        const v = annotationValue(managed, 'name');
        if ((v ?? decapitalize(c.name)) === name) return c;
      }
      if (!fallback && decapitalize(c.name) === name && c.kind === 'class') fallback = c;
    }
    return fallback; // faces-config.xml 定義などはクラス名推定
  }

  /** クラス内で使われている型名をワークスペースのクラスに解決 */
  resolveType(from: JavaClass, typeName: string): JavaClass | undefined {
    this.ensure();
    const t = typeName.replace(/\[\]/g, '');
    if (t.includes('.')) {
      const direct = this.byFqn.get(t);
      if (direct) return direct;
    }
    const simple = t.split('.').pop()!;
    for (const imp of from.imports) {
      if (imp.endsWith('.' + simple)) {
        const c = this.byFqn.get(imp);
        if (c) return c;
      }
    }
    const samePkg = this.byFqn.get(from.packageName ? `${from.packageName}.${simple}` : simple);
    if (samePkg) return samePkg;
    for (const imp of from.imports) {
      if (imp.endsWith('.*')) {
        const c = this.byFqn.get(imp.slice(0, -1) + simple);
        if (c) return c;
      }
    }
    const cands = this.bySimple.get(simple);
    return cands && cands.length > 0 ? cands[0] : undefined;
  }

  private superClasses(c: JavaClass, seen = new Set<string>()): JavaClass[] {
    const res: JavaClass[] = [];
    for (const e of [...c.extendsTypes, ...(c.kind === 'interface' ? [] : [])]) {
      const s = this.resolveType(c, e);
      if (s && !seen.has(s.fqn)) {
        seen.add(s.fqn);
        res.push(s, ...this.superClasses(s, seen));
      }
    }
    return res;
  }

  findField(c: JavaClass, name: string): { owner: JavaClass; field: JavaClass['fields'][0] } | undefined {
    for (const k of [c, ...this.superClasses(c)]) {
      const f = k.fields.find((x) => x.name === name);
      if (f) return { owner: k, field: f };
    }
    return undefined;
  }

  findMethod(c: JavaClass, name: string, argCount?: number, needBody = false): { owner: JavaClass; method: JavaMethod } | undefined {
    for (const k of [c, ...this.superClasses(c)]) {
      const cands = k.methods.filter((m) => m.name === name && (!needBody || m.bodyStart >= 0));
      if (cands.length === 0) continue;
      const exact = argCount === undefined ? undefined : cands.find((m) => m.paramCount === argCount);
      return { owner: k, method: exact ?? cands[0] };
    }
    return undefined;
  }

  findImplementations(iface: JavaClass): JavaClass[] {
    this.ensure();
    const res: JavaClass[] = [];
    for (const c of this.byFqn.values()) {
      if (c.kind !== 'class') continue;
      const all = [c, ...this.superClasses(c)];
      if (all.some((k) => [...k.implementsTypes, ...(k === c ? [] : [])].some((t) => this.resolveType(k, t) === iface))) {
        res.push(c);
      }
    }
    return res;
  }

  findMappers(ns: string): MapperFile[] {
    this.ensure();
    return this.mappersByNs.get(ns) ?? [];
  }

  findStatement(ns: string | undefined, id: string): MapperStatement[] {
    this.ensure();
    if (ns) {
      return this.findMappers(ns).flatMap((mf) => mf.statements.filter((s) => s.id === id));
    }
    return [...this.mapperByFile.values()].flatMap((mf) => mf.statements.filter((s) => s.id === id));
  }

  private findFragment(refid: string, ns: string): SqlFragment | undefined {
    if (refid.includes('.')) {
      const i = refid.lastIndexOf('.');
      const f = this.findMappers(refid.slice(0, i)).map((m) => m.fragments.get(refid.slice(i + 1))).find(Boolean);
      if (f) return f;
    }
    const local = this.findMappers(ns).map((m) => m.fragments.get(refid)).find(Boolean);
    if (local) return local;
    for (const mf of this.mapperByFile.values()) {
      const f = mf.fragments.get(refid);
      if (f) return f;
    }
    return undefined;
  }

  renderStatementSql(st: MapperStatement): string {
    this.ensure();
    return renderSql(st.body, st.namespace, (r, ns) => this.findFragment(r, ns));
  }

  isMapper(c: JavaClass): boolean {
    return c.kind === 'interface' && (this.findMappers(c.fqn).length > 0 || !!hasAnnotation(c.annotations, 'Mapper'));
  }

  private classify(c: JavaClass): NodeKind {
    if (this.isMapper(c)) return 'mapper';
    if (/(Dao|DAO|Repository|Mapper)(Impl)?$/.test(c.name)) return 'dao';
    if (hasAnnotation(c.annotations, 'Repository')) return 'dao';
    if (c.fields.some((f) => /SqlSession/.test(f.type))) return 'dao';
    if (hasAnnotation(c.annotations, 'Named', 'ManagedBean')) return 'bean';
    return 'service';
  }

  /**
   * Mapper XML とアノテーション SQL の全ステートメント。
   * 画面から辿れないバッチ用 SQL もここには含まれる。
   * key は `file:line:id`。XML とアノテーションが同じ id のときは XML を採用する。
   */
  listIndexedStatements(): IndexedStatement[] {
    this.ensure();
    const out: IndexedStatement[] = [];
    const seen = new Set<string>();
    for (const mf of this.mapperByFile.values()) {
      for (const st of mf.statements) {
        const sql = this.renderStatementSql(st);
        seen.add(`${mf.namespace}#${st.id}`);
        out.push({
          key: `${st.file}:${st.line}:${st.id}`,
          id: st.id,
          type: st.type,
          namespace: mf.namespace,
          file: st.file,
          line: st.line,
          sql,
          tables: extractTables(sql, this.options.stripSchema),
        });
      }
    }
    for (const cls of this.byFqn.values()) {
      for (const method of cls.methods) {
        const ann = hasAnnotation(method.annotations, 'Select', 'Insert', 'Update', 'Delete');
        if (!ann) continue;
        if (seen.has(`${cls.fqn}#${method.name}`)) continue;
        const sql = annotationValue(ann) ?? '';
        out.push({
          key: `${cls.file}:${method.line}:${method.name}`,
          id: method.name,
          type: ann.name.toLowerCase(),
          namespace: cls.fqn,
          file: cls.file,
          line: method.line,
          sql,
          tables: extractTables(sql, this.options.stripSchema),
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- ツリー構築

  /** アクションノード (子は遅延解決) */
  actionNode(action: XhtmlAction, xhtmlFile: string): AnalysisNode {
    const tagLabel = `${action.tag}${action.label ? `「${action.label}」` : ''}`;
    return {
      kind: 'action',
      label: tagLabel,
      description: `${action.bean}.${action.method}`,
      tooltip: `${action.attribute}="${action.expression}"\n${tagLabel} L${action.line + 1}`,
      location: { file: xhtmlFile, line: action.line },
      resolve: () => this.resolveAction(action),
    };
  }

  resolveAction(action: XhtmlAction): AnalysisNode[] {
    const bean = this.findBean(action.bean);
    if (!bean) {
      return [{ kind: 'warning', label: `Bean '${action.bean}' が見つかりません`, tooltip: '@Named / @ManagedBean のクラスがインデックスにありません' }];
    }
    const named = hasAnnotation(bean.annotations, 'Named', 'ManagedBean');
    const found = this.findMethod(bean, action.method, action.argCount, true) ?? this.findMethod(bean, action.method);
    if (!found) {
      return [{
        kind: 'bean',
        label: `${bean.name}.${action.method}()`,
        description: named ? `@${named.name}${named.args ? `(${named.args.trim()})` : ''}` : '(クラス名から推定)',
        tooltip: bean.fqn,
        location: { file: bean.file, line: bean.line },
        children: [{ kind: 'warning', label: `メソッド ${action.method}() が見つかりません` }],
      }];
    }
    const children = this.expandMethod(found.owner, found.method, 1, new Set([`${found.owner.fqn}#${found.method.name}`]));
    if (children.length === 0) children.push({ kind: 'info', label: 'サービス/DAO 呼び出しなし' });
    const beanMethod: AnalysisNode = {
      kind: 'bean',
      label: `${bean.name}.${found.method.name}(${found.method.params})`,
      description: [
        named ? `@${named.name}${named.args ? `(${named.args.trim()})` : ''}` : '(クラス名から推定)',
        found.owner !== bean ? `継承元 ${found.owner.name}` : undefined,
      ].filter(Boolean).join(' · '),
      tooltip: `${found.owner.fqn}#${found.method.name}(${found.method.params})`,
      location: { file: found.owner.file, line: found.method.line },
      children,
    };
    const result: AnalysisNode[] = [beanMethod];
    const summary = this.tableSummary(beanMethod);
    if (summary) result.push(summary);
    return result;
  }

  private tableSummary(root: AnalysisNode): AnalysisNode | undefined {
    const tables = new Map<string, Set<TableOp>>();
    const walk = (n: AnalysisNode) => {
      if (n.kind === 'table') {
        const op = n.tableOp ?? 'SELECT';
        const set = tables.get(n.label) ?? new Set<TableOp>();
        set.add(op);
        tables.set(n.label, set);
      }
      n.children?.forEach(walk);
    };
    walk(root);
    if (tables.size === 0) return undefined;
    return {
      kind: 'tables',
      label: `関連テーブル (${tables.size})`,
      children: [...tables.entries()].map(([name, ops]) => ({
        kind: 'table' as NodeKind,
        label: name,
        description: [...ops].map((o) => OP_LABEL[o]).join(', '),
      })),
    };
  }

  /** メソッド本体の呼び出しを解析して子ノードを返す */
  expandMethod(cls: JavaClass, method: JavaMethod, depth: number, visited: Set<string>): AnalysisNode[] {
    if (method.bodyStart < 0) return [];
    if (depth > this.options.maxDepth) return [{ kind: 'info', label: '… (最大深さに到達)' }];
    const calls = this.findCalls(cls, method);
    const nodes: AnalysisNode[] = [];
    for (const call of calls) {
      const n = this.callNode(cls, call, depth, visited);
      if (n) nodes.push(n);
    }
    return nodes;
  }

  private findCalls(cls: JavaClass, method: JavaMethod): CallSite[] {
    const body = cls.masked.slice(method.bodyStart, method.bodyEnd);
    const orig = cls.text.slice(method.bodyStart, method.bodyEnd);
    const calls: CallSite[] = [];
    const seen = new Set<string>();
    const push = (c: CallSite) => {
      const key = `${c.kind}|${c.receiver ?? ''}|${c.method}|${c.statementRef ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      calls.push(c);
    };
    const lineAt = (off: number) => {
      const abs = method.bodyStart + off;
      let lo = 0;
      let hi = cls.starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cls.starts[mid] <= abs) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };

    // sqlSession.selectList("ns.id", ...)
    const sqlRe = new RegExp(`(?<![\\w.])(?:this\\s*\\.\\s*)?(\\w+)(?:\\s*\\(\\s*\\))?\\s*\\.\\s*(${SQLSESSION_METHODS})\\s*\\(\\s*([^,)]+)`, 'g');
    const sqlOffsets = new Set<number>();
    let m: RegExpExecArray | null;
    while ((m = sqlRe.exec(orig))) {
      const recv = m[1];
      const f = this.findField(cls, recv)?.field;
      const isSession = (f && /SqlSession|SqlSessionTemplate/.test(f.type)) || /session|template/i.test(recv);
      if (!isSession) continue;
      const ref = this.evalStringExpr(cls, m[3]);
      if (!ref) continue;
      sqlOffsets.add(m.index);
      push({ offset: m.index, line: lineAt(m.index), kind: 'sqlsession', receiver: recv, method: m[2], statementRef: ref });
    }

    // field.method( / this.field.method( / Type.staticMethod(
    const fieldRe = /(?<![\w.])(?:this\s*\.\s*)?(\w+)\s*\.\s*(\w+)\s*\(/g;
    while ((m = fieldRe.exec(body))) {
      if (sqlOffsets.has(m.index)) continue;
      const recv = m[1];
      if (isKeyword(recv)) continue;
      const f = this.findField(cls, recv);
      let target: JavaClass | undefined;
      let kind: CallSite['kind'] = 'field';
      if (f) target = this.resolveType(f.owner, f.field.type);
      else if (/^[A-Z]/.test(recv)) {
        target = this.resolveType(cls, recv);
        kind = 'static';
      }
      if (!target || target === cls) continue;
      push({ offset: m.index, line: lineAt(m.index), kind, receiver: recv, method: m[2], target });
    }

    // 同一クラス内メソッド呼び出し helper(
    const selfRe = /(?<![\w.$])(?:this\s*\.\s*)?(\w+)\s*\(/g;
    while ((m = selfRe.exec(body))) {
      const name = m[1];
      if (isKeyword(name) || name === method.name) continue;
      if (/\bnew\s+$/.test(body.slice(Math.max(0, m.index - 6), m.index))) continue;
      const before = body.slice(0, m.index).trimEnd();
      if (before.endsWith('.') && !/this\s*\.$/.test(before)) continue;
      const fm = this.findMethod(cls, name, undefined, true);
      if (!fm) continue;
      push({ offset: m.index, line: lineAt(m.index), kind: 'self', method: name, target: fm.owner });
    }
    calls.sort((a, b) => a.offset - b.offset);
    return calls;
  }

  /** "ns.id" / NAMESPACE + ".id" / 定数 を評価 */
  private evalStringExpr(cls: JavaClass, expr: string): string | undefined {
    const parts = expr.split('+').map((p) => p.trim());
    let out = '';
    for (const p of parts) {
      const lit = /^"((?:[^"\\]|\\.)*)"$/.exec(p);
      if (lit) {
        out += lit[1];
        continue;
      }
      const id = /^(?:([\w.]+)\.)?(\w+)$/.exec(p);
      if (!id) return undefined;
      let owner: JavaClass | undefined = cls;
      if (id[1]) owner = this.resolveType(cls, id[1]);
      const v = owner ? [owner, ...this.superClasses(owner)].map((k) => k.constants.get(id[2])).find((x) => x !== undefined) : undefined;
      if (v === undefined) return undefined;
      out += v;
    }
    return out || undefined;
  }

  private callNode(cls: JavaClass, call: CallSite, depth: number, visited: Set<string>): AnalysisNode | undefined {
    const callSite = `${cls.name}.java L${call.line + 1} から呼出`;
    if (call.kind === 'sqlsession') {
      const ref = call.statementRef!;
      const i = ref.lastIndexOf('.');
      const ns = i >= 0 ? ref.slice(0, i) : undefined;
      const id = i >= 0 ? ref.slice(i + 1) : ref;
      let sts = this.findStatement(ns, id);
      if (!ns) {
        const pref = sts.filter((s) => s.namespace === cls.fqn);
        if (pref.length) sts = pref;
      }
      const node: AnalysisNode = {
        kind: 'dao',
        label: `${call.receiver}.${call.method}("${ref}")`,
        description: `SqlSession L${call.line + 1}`,
        tooltip: callSite,
        location: { file: cls.file, line: call.line },
        children: sts.length ? sts.map((s) => this.statementNode(s)) : [{ kind: 'warning', label: `ステートメント '${ref}' が見つかりません` }],
      };
      return node;
    }
    const target = call.target!;
    if (call.kind === 'self') {
      const fm = this.findMethod(target, call.method, undefined, true)!;
      const key = `${fm.owner.fqn}#${fm.method.name}`;
      if (visited.has(key)) return undefined;
      const children = this.expandMethod(fm.owner, fm.method, depth + 1, new Set([...visited, key]));
      if (children.length === 0) return undefined; // 中身のないヘルパーは省略
      return {
        kind: 'method',
        label: `${fm.method.name}(${fm.method.params})`,
        description: `内部メソッド L${call.line + 1}`,
        tooltip: callSite,
        location: { file: fm.owner.file, line: fm.method.line },
        children,
      };
    }
    return this.targetNode(target, call.method, call.receiver!, callSite, depth, visited);
  }

  private targetNode(target: JavaClass, methodName: string, receiver: string, callSite: string, depth: number, visited: Set<string>): AnalysisNode {
    const decl = this.findMethod(target, methodName);
    const label = `${target.name}.${methodName}()`;
    const baseLoc: SourceLocation = decl ? { file: decl.owner.file, line: decl.method.line } : { file: target.file, line: target.line };

    // MyBatis Mapper インタフェース
    if (this.isMapper(target)) {
      return {
        kind: 'mapper',
        label,
        description: `Mapper (${receiver})`,
        tooltip: `${target.fqn}#${methodName}\n${callSite}`,
        location: baseLoc,
        children: this.mapperChildren(target, methodName, decl?.method),
      };
    }

    // インタフェース -> 実装クラス
    if (target.kind === 'interface') {
      const impls = this.findImplementations(target).filter((c) => this.findMethod(c, methodName, undefined, true));
      const kind = this.classify(impls[0] ?? target);
      if (impls.length === 0) {
        return {
          kind: /(Dao|DAO|Mapper|Repository)$/.test(target.name) ? 'dao' : kind,
          label,
          description: `${KIND_LABEL[kind] ?? ''} (実装なし)`,
          tooltip: `${target.fqn}\n${callSite}`,
          location: baseLoc,
          children: [{ kind: 'warning', label: '実装クラス / Mapper XML が見つかりません' }],
        };
      }
      const implNodes = impls.map((impl) => this.implNode(impl, methodName, receiver, callSite, depth, visited, target));
      if (implNodes.length === 1) return implNodes[0];
      return { kind, label, description: `${KIND_LABEL[kind]} (実装 ${impls.length} 件)`, tooltip: callSite, location: baseLoc, children: implNodes };
    }
    return this.implNode(target, methodName, receiver, callSite, depth, visited);
  }

  private implNode(impl: JavaClass, methodName: string, receiver: string, callSite: string, depth: number, visited: Set<string>, iface?: JavaClass): AnalysisNode {
    const fm = this.findMethod(impl, methodName, undefined, true) ?? this.findMethod(impl, methodName);
    const kind = this.classify(impl);
    const label = `${(iface ?? impl).name}.${methodName}()`;
    const desc = `${KIND_LABEL[kind] ?? ''}${iface ? ` → ${impl.name}` : ''}`;
    if (!fm) {
      return { kind, label, description: desc, tooltip: callSite, location: { file: impl.file, line: impl.line }, children: [{ kind: 'warning', label: `メソッド ${methodName}() が見つかりません` }] };
    }
    const key = `${fm.owner.fqn}#${fm.method.name}`;
    const children = visited.has(key)
      ? [{ kind: 'info' as NodeKind, label: '(再帰呼び出し)' }]
      : this.expandMethod(fm.owner, fm.method, depth + 1, new Set([...visited, key]));
    return {
      kind,
      label,
      description: desc,
      tooltip: `${fm.owner.fqn}#${fm.method.name}(${fm.method.params})\n${callSite}`,
      location: { file: fm.owner.file, line: fm.method.line },
      children,
    };
  }

  private mapperChildren(mapper: JavaClass, methodName: string, decl?: JavaMethod): AnalysisNode[] {
    const sts = this.findStatement(mapper.fqn, methodName);
    if (sts.length) return sts.map((s) => this.statementNode(s));
    // アノテーション SQL (@Select 等)
    const ann = decl ? hasAnnotation(decl.annotations, 'Select', 'Insert', 'Update', 'Delete') : undefined;
    if (ann && decl) {
      const sql = annotationValue(ann) ?? ann.args;
      return [this.annotationStatement(sql, { file: mapper.file, line: decl.line }, `@${ann.name}`)];
    }
    return [{ kind: 'warning', label: `Mapper XML に id="${methodName}" が見つかりません`, tooltip: `namespace="${mapper.fqn}"` }];
  }

  statementNode(st: MapperStatement): AnalysisNode {
    const sql = this.renderStatementSql(st);
    const file = st.file.split(/[\\/]/).pop();
    return {
      kind: 'statement',
      label: `<${st.type} id="${st.id}">`,
      description: `${file}:${st.line + 1}`,
      tooltip: `${st.namespace}.${st.id}`,
      location: { file: st.file, line: st.line },
      sql,
      children: this.tableChildren(sql),
    };
  }

  private annotationStatement(sql: string, loc: SourceLocation, label: string): AnalysisNode {
    return {
      kind: 'statement',
      label,
      description: oneLine(sql, 70),
      tooltip: sql,
      sql,
      location: loc,
      children: this.tableChildren(sql),
    };
  }

  private tableChildren(sql: string): AnalysisNode[] {
    const tables = extractTables(sql, this.options.stripSchema);
    return tables.length
      ? tables.map((t) => ({ kind: 'table' as NodeKind, label: t.name, description: OP_LABEL[t.op], tooltip: `${t.fullName} (${t.op})`, tableOp: t.op }))
      : [{ kind: 'info', label: 'テーブル名を抽出できませんでした' }];
  }
}

/** ノードの子を (遅延解決含めて) 取得 */
export function childrenOf(n: AnalysisNode): AnalysisNode[] {
  if (!n.children && n.resolve) {
    n.children = n.resolve();
    n.resolve = undefined;
  }
  for (const c of n.children ?? []) c.parent = n;
  return n.children ?? [];
}

const PRINT_TAG: Record<NodeKind, string> = {
  action: 'アクション', bean: 'Bean', method: 'メソッド', service: 'サービス', dao: 'DAO', mapper: 'Mapper',
  statement: 'XML', sql: 'SQL', table: 'テーブル', tables: '集計', info: '情報', warning: '警告',
};

/** テスト/デバッグ用のテキストツリー出力 */
export function renderTree(nodes: AnalysisNode[], baseDir = '', prefix = ''): string {
  let out = '';
  nodes.forEach((n, i) => {
    const last = i === nodes.length - 1;
    const loc = n.location ? `  @${n.location.file.replace(baseDir, '').replace(/^[\\/]/, '')}:${n.location.line + 1}` : '';
    out += `${prefix}${last ? '└─ ' : '├─ '}[${PRINT_TAG[n.kind]}] ${n.label}${n.description ? `  (${n.description})` : ''}${loc}\n`;
    out += renderTree(childrenOf(n), baseDir, prefix + (last ? '   ' : '│  '));
  });
  return out;
}
