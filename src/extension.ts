import * as path from 'path';
import * as vscode from 'vscode';
import {
  actionsToCsv,
  AnalysisIndex,
  AnalysisNode,
  buildScreenInventory,
  childrenOf,
  formatRelatedTables,
  groupScreens,
  NodeKind,
  parseXhtml,
  ROLE_LABEL,
  ScreenFile,
  ScreenFolder,
  screensToCsv,
  toScreenPath,
} from './analyzer';

type IndexEvent = { kind: 'full' } | { kind: 'code'; fsPath: string } | { kind: 'xhtml'; fsPath: string };

const ANALYSIS_VIEW = 'jakartaAnalyzer.tree';
const SCREEN_VIEW = 'jakartaAnalyzer.screens';
const ACTION_VIEW = 'jakartaAnalyzer.actions';

const ICONS: Record<NodeKind, string> = {
  action: 'zap',
  bean: 'symbol-class',
  method: 'symbol-method',
  service: 'gear',
  dao: 'database',
  mapper: 'symbol-interface',
  statement: 'file-code',
  sql: 'code',
  table: 'table',
  tables: 'list-tree',
  info: 'info',
  warning: 'warning',
};

const EXPANDED: NodeKind[] = ['bean', 'method', 'service', 'dao', 'mapper', 'statement', 'sql'];

const ROLE_ICON: Record<ScreenFile['role'], string> = {
  screen: 'window',
  template: 'layout',
  include: 'references',
};

function config() {
  const c = vscode.workspace.getConfiguration('jakartaAnalyzer');
  return {
    exclude: c.get<string>('exclude', '**/{target,build,node_modules,.git,bin,out,dist}/**'),
    stripSchema: c.get<boolean>('stripSchema', false),
    maxDepth: c.get<number>('maxDepth', 8),
  };
}

function excludeSegments(glob: string): Set<string> {
  const names = new Set<string>();
  for (const m of glob.matchAll(/\{([^}]+)\}|\*\*\/([^/*{}]+)\/\*\*/g)) {
    if (m[1]) m[1].split(',').forEach((part) => names.add(part.trim()));
    if (m[2]) names.add(m[2]);
  }
  return names;
}

function isExcluded(fsPath: string, glob: string): boolean {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
  const root = folder?.uri.fsPath;
  const rel = (root ? path.relative(root, fsPath) : fsPath).split(path.sep).join('/');
  const names = excludeSegments(glob);
  return rel.split('/').some((seg) => names.has(seg));
}

function workspaceRootOf(fsPath: string): string {
  return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath))?.uri.fsPath
    ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
    ?? path.dirname(fsPath);
}

const decoder = new TextDecoder('utf-8');

interface FolderEl {
  type: 'folder';
  folder: ScreenFolder;
  parent?: FolderEl;
}
interface ScreenEl {
  type: 'screen';
  screen: ScreenFile;
  parent?: FolderEl;
  actions?: AnalysisNode[];
}
type InvEl = FolderEl | ScreenEl | AnalysisNode;

function isFolder(el: InvEl): el is FolderEl {
  return (el as FolderEl).type === 'folder';
}
function isScreen(el: InvEl): el is ScreenEl {
  return (el as ScreenEl).type === 'screen';
}

/** java/xml インデックスと xhtml 画面一覧。解析ロジック自体は analyzer 側。 */
class WorkspaceModel {
  readonly index = new AnalysisIndex();
  screens: ScreenFile[] = [];
  private xhtml = new Map<string, string>();
  private tail: Promise<void> = Promise.resolve();
  private current: Promise<void> | undefined;
  private readonly changed = new vscode.EventEmitter<IndexEvent>();
  readonly onDidChange = this.changed.event;

  ensure(force = false): Promise<void> {
    if (!force && this.current) return this.current;
    const run = this.tail.then(() => this.rebuild());
    this.tail = run.then(() => undefined, () => undefined);
    this.current = run.catch((err) => {
      this.current = undefined;
      throw err;
    });
    return this.current;
  }

  private async rebuild(): Promise<void> {
    const cfg = config();
    this.index.options = { stripSchema: cfg.stripSchema, maxDepth: cfg.maxDepth };
    this.index.clear();
    this.xhtml.clear();
    await vscode.window.withProgress(
      { location: { viewId: ANALYSIS_VIEW }, title: 'ソース解析: インデックス作成中…' },
      async () => {
        const [code, pages] = await Promise.all([
          vscode.workspace.findFiles('**/*.{java,xml}', cfg.exclude),
          vscode.workspace.findFiles('**/*.xhtml', cfg.exclude),
        ]);
        const BATCH = 50;
        const all = [...code, ...pages];
        for (let i = 0; i < all.length; i += BATCH) {
          await Promise.all(all.slice(i, i + BATCH).map((u) => this.readInto(u)));
        }
        this.reindexScreens();
      },
    );
    const s = this.index.stats;
    console.log(`[jakarta-analyzer] indexed classes=${s.classes} mappers=${s.mappers} screens=${this.screens.length}`);
  }

  private async readInto(uri: vscode.Uri): Promise<void> {
    try {
      const text = decoder.decode(await vscode.workspace.fs.readFile(uri));
      this.absorb(uri.fsPath, text);
    } catch {
      /* 読めないファイルは無視 */
    }
  }

  private absorb(fsPath: string, text: string): void {
    if (/\.xhtml$/i.test(fsPath)) this.xhtml.set(path.normalize(fsPath), text);
    else this.index.updateFile(fsPath, text);
  }

  private reindexScreens(): void {
    const entries = [...this.xhtml.entries()].map(([file, text]) => ({
      file,
      text,
      screenPath: toScreenPath(file, workspaceRootOf(file)),
    }));
    this.screens = buildScreenInventory(entries);
  }

  private async mutate(fsPath: string, text: string | undefined): Promise<void> {
    if (isExcluded(fsPath, config().exclude)) return;
    await this.ensure();
    const key = path.normalize(fsPath);
    if (text === undefined) {
      this.xhtml.delete(key);
      this.index.removeFile(fsPath);
    } else {
      this.absorb(fsPath, text);
    }
    const isPage = /\.xhtml$/i.test(fsPath);
    if (isPage || text === undefined) this.reindexScreens();
    if (!isPage || text === undefined) this.changed.fire({ kind: 'code', fsPath });
    else this.changed.fire({ kind: 'xhtml', fsPath });
  }

  notifyFull(): void {
    this.changed.fire({ kind: 'full' });
  }

  async onSaved(doc: vscode.TextDocument): Promise<void> {
    if (doc.uri.scheme !== 'file') return;
    if (!/\.(xhtml|java|xml)$/i.test(doc.uri.fsPath)) return;
    await this.mutate(doc.uri.fsPath, doc.getText());
  }

  async onCreated(uri: vscode.Uri): Promise<void> {
    if (uri.scheme !== 'file' || !/\.(xhtml|java|xml)$/i.test(uri.fsPath)) return;
    try {
      await this.mutate(uri.fsPath, decoder.decode(await vscode.workspace.fs.readFile(uri)));
    } catch {
      /* ignore */
    }
  }

  async onDeleted(uri: vscode.Uri): Promise<void> {
    if (uri.scheme !== 'file' || !/\.(xhtml|java|xml)$/i.test(uri.fsPath)) return;
    await this.mutate(uri.fsPath, undefined);
  }

}

function analysisItem(n: AnalysisNode): vscode.TreeItem {
  const hasChildren = !!n.resolve || (n.children?.length ?? 0) > 0;
  const state = !hasChildren
    ? vscode.TreeItemCollapsibleState.None
    : EXPANDED.includes(n.kind)
      ? vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.Collapsed;
  const item = new vscode.TreeItem(n.label, state);
  item.description = n.description;
  item.contextValue = n.kind;
  item.iconPath = new vscode.ThemeIcon(
    ICONS[n.kind],
    n.kind === 'warning' ? new vscode.ThemeColor('problemsWarningIcon.foreground') : undefined,
  );
  if (n.sql) {
    const md = new vscode.MarkdownString();
    if (n.tooltip && n.kind !== 'sql') md.appendText(n.tooltip + '\n');
    md.appendCodeblock(n.sql, 'sql');
    item.tooltip = md;
  } else if (n.tooltip) {
    item.tooltip = n.tooltip;
  }
  if (n.location) item.command = { command: 'jakartaAnalyzer.open', title: '開く', arguments: [n] };
  return item;
}

class AnalyzerProvider implements vscode.TreeDataProvider<AnalysisNode> {
  private readonly emitter = new vscode.EventEmitter<AnalysisNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: AnalysisNode[] = [];
  xhtmlUri: vscode.Uri | undefined;
  view?: vscode.TreeView<AnalysisNode>;

  constructor(private readonly model: WorkspaceModel) {}

  hasRoot(n: AnalysisNode): boolean {
    return this.roots.includes(n);
  }

  actionAt(file: string, line: number): AnalysisNode | undefined {
    const norm = path.normalize(file);
    return this.roots.find((r) => r.location?.line === line && r.location.file && path.normalize(r.location.file) === norm);
  }

  async showXhtml(doc: vscode.TextDocument | undefined): Promise<void> {
    if (doc) this.xhtmlUri = doc.uri;
    if (!this.xhtmlUri) return;
    await this.model.ensure();
    let text: string;
    if (doc && doc.uri.toString() === this.xhtmlUri.toString()) text = doc.getText();
    else {
      try {
        text = decoder.decode(await vscode.workspace.fs.readFile(this.xhtmlUri));
      } catch {
        this.roots = [];
        if (this.view) this.view.message = `${path.basename(this.xhtmlUri.fsPath)} を読めません`;
        this.emitter.fire();
        return;
      }
    }
    const file = this.xhtmlUri.fsPath;
    this.roots = parseXhtml(text).map((a) => this.model.index.actionNode(a, file));
    if (this.view) {
      this.view.description = path.basename(file);
      this.view.message = this.roots.length === 0 ? `${path.basename(file)} にアクションが見つかりません` : undefined;
    }
    this.emitter.fire();
  }

  reloadCurrent(): Promise<void> {
    return this.showXhtml(vscode.workspace.textDocuments.find((d) => d.uri.toString() === this.xhtmlUri?.toString()));
  }

  getTreeItem(n: AnalysisNode): vscode.TreeItem {
    return analysisItem(n);
  }

  getChildren(n?: AnalysisNode): AnalysisNode[] {
    if (!n) return this.roots;
    try {
      return childrenOf(n);
    } catch (e) {
      return [{ kind: 'warning', label: `解析エラー: ${(e as Error).message}` }];
    }
  }

  getParent(n: AnalysisNode): AnalysisNode | undefined {
    return n.parent;
  }
}

class ScreenProvider implements vscode.TreeDataProvider<InvEl> {
  private readonly emitter = new vscode.EventEmitter<InvEl | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private uiParent = new WeakMap<AnalysisNode, InvEl>();
  view?: vscode.TreeView<InvEl>;

  constructor(private readonly model: WorkspaceModel) {}

  refresh(): void {
    this.uiParent = new WeakMap();
    this.updateMessage();
    this.emitter.fire();
  }

  private updateMessage(): void {
    if (!this.view) return;
    const screens = this.model.screens;
    if (screens.length === 0) {
      this.view.message = 'xhtml が見つかりません';
      this.view.description = undefined;
      return;
    }
    this.view.message = undefined;
    const count = (role: ScreenFile['role']) => screens.filter((s) => s.role === role).length;
    this.view.description = `${count('screen')} 画面 / ${count('template')} テンプレート / ${count('include')} インクルード`;
  }

  getTreeItem(el: InvEl): vscode.TreeItem {
    if (isFolder(el)) {
      const item = new vscode.TreeItem(el.folder.name || '(root)', vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = 'folder';
      item.iconPath = new vscode.ThemeIcon('folder');
      item.description = el.folder.path;
      item.tooltip = el.folder.path || 'webapp ルート';
      return item;
    }
    if (isScreen(el)) {
      const s = el.screen;
      const hasActions = s.actions.length > 0;
      const item = new vscode.TreeItem(
        s.title || s.fileName,
        hasActions ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
      );
      item.description = `${ROLE_LABEL[s.role]} ${s.screenPath} · ${s.actions.length}`;
      item.contextValue = s.role;
      item.iconPath = new vscode.ThemeIcon(ROLE_ICON[s.role]);
      item.tooltip = `${s.title ? s.title + '\n' : ''}${ROLE_LABEL[s.role]}\n${s.screenPath}\n${s.file}`;
      item.command = {
        command: 'jakartaAnalyzer.open',
        title: '開く',
        arguments: [{ kind: 'info', label: s.title || s.fileName, location: { file: s.file, line: 0 } } satisfies AnalysisNode],
      };
      return item;
    }
    return analysisItem(el);
  }

  async getChildren(el?: InvEl): Promise<InvEl[]> {
    if (!el) {
      await this.model.ensure();
      this.updateMessage();
      return folderChildren(groupScreens(this.model.screens));
    }
    if (isFolder(el)) return folderChildren(el.folder, el);
    if (isScreen(el)) {
      if (!el.actions) {
        el.actions = el.screen.actions.map((a) => {
          const node = this.model.index.actionNode(a, el.screen.file);
          this.uiParent.set(node, el);
          return node;
        });
      }
      return el.actions;
    }
    try {
      const kids = childrenOf(el);
      for (const k of kids) this.uiParent.set(k, el);
      return kids;
    } catch (e) {
      return [{ kind: 'warning', label: `解析エラー: ${(e as Error).message}` }];
    }
  }

  getParent(el: InvEl): InvEl | undefined {
    if (isFolder(el) || isScreen(el)) return el.parent;
    return this.uiParent.get(el) ?? el.parent;
  }
}

function folderChildren(folder: ScreenFolder, parent?: FolderEl): InvEl[] {
  const folders: FolderEl[] = folder.folders.map((child) => ({ type: 'folder', folder: child, parent }));
  const screens: ScreenEl[] = folder.screens.map((screen) => ({ type: 'screen', screen, parent }));
  return [...folders, ...screens];
}

class ActionListProvider implements vscode.TreeDataProvider<AnalysisNode> {
  private readonly emitter = new vscode.EventEmitter<AnalysisNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: AnalysisNode[] = [];
  private built = false;
  view?: vscode.TreeView<AnalysisNode>;

  constructor(private readonly model: WorkspaceModel) {}

  refresh(): void {
    this.rebuildRoots();
    this.emitter.fire();
  }

  private rebuildRoots(): void {
    this.roots = [];
    for (const screen of this.model.screens) {
      for (const action of screen.actions) {
        const node = this.model.index.actionNode(action, screen.file);
        const where = node.description ? `${screen.screenPath} · ${node.description}` : screen.screenPath;
        node.description = where;
        node.tooltip = `${screen.title ? screen.title + '\n' : ''}${ROLE_LABEL[screen.role]} ${screen.screenPath}\n${node.tooltip ?? ''}`;
        this.roots.push(node);
      }
    }
    this.built = true;
    if (this.view) {
      this.view.description = `${this.roots.length} 件`;
      this.view.message = this.roots.length === 0 ? 'アクションが見つかりません' : undefined;
    }
  }

  getTreeItem(n: AnalysisNode): vscode.TreeItem {
    return analysisItem(n);
  }

  async getChildren(n?: AnalysisNode): Promise<AnalysisNode[]> {
    if (!n) {
      await this.model.ensure();
      if (!this.built) this.rebuildRoots();
      return this.roots;
    }
    try {
      return childrenOf(n);
    } catch (e) {
      return [{ kind: 'warning', label: `解析エラー: ${(e as Error).message}` }];
    }
  }

  getParent(n: AnalysisNode): AnalysisNode | undefined {
    return n.parent;
  }
}

function isXhtml(doc: vscode.TextDocument | undefined): boolean {
  return !!doc && doc.uri.scheme === 'file' && /\.xhtml$/i.test(doc.uri.fsPath);
}

async function saveCsv(defaultName: string, content: string): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(folder ? path.join(folder, defaultName) : defaultName),
    filters: { CSV: ['csv'] },
    saveLabel: '保存',
  });
  if (!uri) return;
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
  vscode.window.showInformationMessage(`保存しました: ${uri.fsPath}`);
}

export function activate(context: vscode.ExtensionContext): void {
  const model = new WorkspaceModel();
  const analyzer = new AnalyzerProvider(model);
  const screens = new ScreenProvider(model);
  const actions = new ActionListProvider(model);

  const analysisView = vscode.window.createTreeView(ANALYSIS_VIEW, { treeDataProvider: analyzer, showCollapseAll: true });
  const screenView = vscode.window.createTreeView(SCREEN_VIEW, { treeDataProvider: screens, showCollapseAll: true });
  const actionView = vscode.window.createTreeView(ACTION_VIEW, { treeDataProvider: actions, showCollapseAll: true });
  analyzer.view = analysisView;
  screens.view = screenView;
  actions.view = actionView;
  context.subscriptions.push(analysisView, screenView, actionView);

  const refreshAll = async () => {
    await model.ensure(true);
    model.notifyFull();
  };

  context.subscriptions.push(model.onDidChange((event) => {
    screens.refresh();
    actions.refresh();
    const current = analyzer.xhtmlUri?.fsPath;
    const samePage = event.kind === 'xhtml' && !!current && path.normalize(event.fsPath) === path.normalize(current);
    if (event.kind === 'full' || event.kind === 'code' || samePage) void analyzer.reloadCurrent();
  }));

  const openNode = async (n: AnalysisNode) => {
    if (!n?.location) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(n.location.file));
    const pos = new vscode.Position(n.location.line, 0);
    await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), preserveFocus: true, preview: true });
    if (n.kind !== 'action') return;
    let target = n;
    if (!analyzer.hasRoot(n) && /\.xhtml$/i.test(n.location.file)) {
      await analyzer.showXhtml(doc);
      target = analyzer.actionAt(n.location.file, n.location.line) ?? n;
    }
    try {
      await analysisView.reveal(target, { expand: 3, select: target === n, focus: false });
    } catch {
      /* このビューのノードではない */
    }
  };

  const sqlOf = (n: AnalysisNode): string | undefined => n.sql ?? n.children?.find((c) => c.sql)?.sql;

  const relatedOf = (screen: ScreenFile, action: ScreenFile['actions'][number]) =>
    formatRelatedTables(model.index.resolveAction(action));

  context.subscriptions.push(
    vscode.commands.registerCommand('jakartaAnalyzer.open', openNode),
    vscode.commands.registerCommand('jakartaAnalyzer.refresh', () => refreshAll()),
    vscode.commands.registerCommand('jakartaAnalyzer.analyzeCurrent', () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!isXhtml(doc)) {
        vscode.window.showInformationMessage('xhtml ファイルを開いてから実行してください');
        return;
      }
      return analyzer.showXhtml(doc);
    }),
    vscode.commands.registerCommand('jakartaAnalyzer.showScreens', () => vscode.commands.executeCommand(`${SCREEN_VIEW}.focus`)),
    vscode.commands.registerCommand('jakartaAnalyzer.showActions', () => vscode.commands.executeCommand(`${ACTION_VIEW}.focus`)),
    vscode.commands.registerCommand('jakartaAnalyzer.exportScreens', async () => {
      await model.ensure();
      await saveCsv('画面一覧.csv', screensToCsv(model.screens));
    }),
    vscode.commands.registerCommand('jakartaAnalyzer.exportActions', async () => {
      await model.ensure();
      await saveCsv('アクション一覧.csv', actionsToCsv(model.screens, relatedOf));
    }),
    vscode.commands.registerCommand('jakartaAnalyzer.showSql', async (n: AnalysisNode) => {
      const sql = sqlOf(n);
      if (!sql) return;
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: sql + '\n' });
      await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
    }),
    vscode.commands.registerCommand('jakartaAnalyzer.copySql', async (n: AnalysisNode) => {
      const sql = sqlOf(n);
      if (!sql) return;
      await vscode.env.clipboard.writeText(sql);
      vscode.window.setStatusBarMessage('SQL をコピーしました', 2000);
    }),
    vscode.commands.registerCommand('jakartaAnalyzer.copyLabel', async (n: InvEl | undefined) => {
      if (!n) return;
      const label = isFolder(n) ? n.folder.name : isScreen(n) ? (n.screen.title || n.screen.fileName) : n.label;
      if (label) await vscode.env.clipboard.writeText(label);
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      if (isXhtml(ed?.document)) analyzer.showXhtml(ed!.document);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => model.onSaved(doc)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jakartaAnalyzer')) void refreshAll();
    }),
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{java,xml,xhtml}');
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate((u) => model.onCreated(u)),
    watcher.onDidDelete((u) => model.onDeleted(u)),
  );

  const doc = vscode.window.activeTextEditor?.document;
  if (isXhtml(doc)) void analyzer.showXhtml(doc);
}

export function deactivate(): void {
  /* noop */
}
