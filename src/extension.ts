import * as path from 'path';
import * as vscode from 'vscode';
import { AnalysisIndex, AnalysisNode, childrenOf, NodeKind, parseXhtml } from './analyzer';

const VIEW_ID = 'jakartaAnalyzer.tree';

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

function config() {
  const c = vscode.workspace.getConfiguration('jakartaAnalyzer');
  return {
    exclude: c.get<string>('exclude', '**/{target,build,node_modules,.git,bin,out,dist}/**'),
    stripSchema: c.get<boolean>('stripSchema', false),
    maxDepth: c.get<number>('maxDepth', 8),
  };
}

const decoder = new TextDecoder('utf-8');

class AnalyzerProvider implements vscode.TreeDataProvider<AnalysisNode> {
  private readonly emitter = new vscode.EventEmitter<AnalysisNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  readonly index = new AnalysisIndex();
  private indexReady: Promise<void> | undefined;
  private roots: AnalysisNode[] = [];
  xhtmlUri: vscode.Uri | undefined;
  view?: vscode.TreeView<AnalysisNode>;

  /** ワークスペース全体のインデックス作成 */
  ensureIndex(force = false): Promise<void> {
    if (!this.indexReady || force) {
      this.indexReady = this.buildIndex();
    }
    return this.indexReady;
  }

  private async buildIndex(): Promise<void> {
    const cfg = config();
    this.index.options = { stripSchema: cfg.stripSchema, maxDepth: cfg.maxDepth };
    await vscode.window.withProgress(
      { location: { viewId: VIEW_ID }, title: 'ソース解析: インデックス作成中…' },
      async () => {
        this.index.clear();
        const uris = await vscode.workspace.findFiles('**/*.{java,xml}', cfg.exclude);
        const BATCH = 50;
        for (let i = 0; i < uris.length; i += BATCH) {
          await Promise.all(
            uris.slice(i, i + BATCH).map(async (u) => {
              try {
                const text = decoder.decode(await vscode.workspace.fs.readFile(u));
                this.index.updateFile(u.fsPath, text);
              } catch {
                /* 読めないファイルは無視 */
              }
            }),
          );
        }
      },
    );
    const s = this.index.stats;
    if (this.view) this.view.message = undefined;
    console.log(`[jakarta-analyzer] indexed classes=${s.classes} mappers=${s.mappers}`);
  }

  /** 現在の xhtml を解析してルート (アクション一覧) を作り直す */
  async showXhtml(doc: vscode.TextDocument | undefined): Promise<void> {
    if (doc) this.xhtmlUri = doc.uri;
    if (!this.xhtmlUri) return;
    await this.ensureIndex();
    const text = doc ? doc.getText() : decoder.decode(await vscode.workspace.fs.readFile(this.xhtmlUri));
    const file = this.xhtmlUri.fsPath;
    this.roots = parseXhtml(text).map((a) => this.index.actionNode(a, file));
    if (this.view) {
      this.view.description = path.basename(file);
      this.view.message = this.roots.length === 0 ? `${path.basename(file)} にアクションが見つかりません` : undefined;
    }
    this.emitter.fire();
  }

  async refresh(): Promise<void> {
    await this.ensureIndex(true);
    await this.showXhtml(vscode.workspace.textDocuments.find((d) => d.uri.toString() === this.xhtmlUri?.toString()));
  }

  /** 保存されたファイルを差分更新 */
  async onSaved(doc: vscode.TextDocument): Promise<void> {
    const p = doc.uri.fsPath;
    if (/\.xhtml$/i.test(p)) {
      if (doc.uri.toString() === this.xhtmlUri?.toString()) await this.showXhtml(doc);
      return;
    }
    if (/\.(java|xml)$/i.test(p) && this.indexReady) {
      await this.indexReady;
      this.index.updateFile(p, doc.getText());
      await this.showXhtml(undefined);
    }
  }

  async onDeleted(uri: vscode.Uri): Promise<void> {
    if (!this.indexReady) return;
    await this.indexReady;
    this.index.removeFile(uri.fsPath);
    await this.showXhtml(undefined);
  }

  async onCreated(uri: vscode.Uri): Promise<void> {
    if (!this.indexReady) return;
    await this.indexReady;
    try {
      this.index.updateFile(uri.fsPath, decoder.decode(await vscode.workspace.fs.readFile(uri)));
    } catch {
      return;
    }
    await this.showXhtml(undefined);
  }

  getTreeItem(n: AnalysisNode): vscode.TreeItem {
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
    if (n.location) {
      item.command = { command: 'jakartaAnalyzer.open', title: '開く', arguments: [n] };
    }
    return item;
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

function isXhtml(doc: vscode.TextDocument | undefined): boolean {
  return !!doc && doc.uri.scheme === 'file' && /\.xhtml$/i.test(doc.uri.fsPath);
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new AnalyzerProvider();
  const view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: provider, showCollapseAll: true });
  provider.view = view;
  context.subscriptions.push(view);

  const openNode = async (n: AnalysisNode) => {
    if (!n?.location) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(n.location.file));
    const pos = new vscode.Position(n.location.line, 0);
    await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), preserveFocus: true, preview: true });
    if (n.kind === 'action') {
      // アクション選択時はチェーンを展開
      try {
        await view.reveal(n, { expand: 3, select: true, focus: false });
      } catch {
        /* noop */
      }
    }
  };

  const sqlOf = (n: AnalysisNode): string | undefined => n.sql ?? n.children?.find((c) => c.sql)?.sql;

  context.subscriptions.push(
    vscode.commands.registerCommand('jakartaAnalyzer.open', openNode),
    vscode.commands.registerCommand('jakartaAnalyzer.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('jakartaAnalyzer.analyzeCurrent', () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!isXhtml(doc)) {
        vscode.window.showInformationMessage('xhtml ファイルを開いてから実行してください');
        return;
      }
      return provider.showXhtml(doc);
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
    vscode.commands.registerCommand('jakartaAnalyzer.copyLabel', async (n: AnalysisNode) => {
      await vscode.env.clipboard.writeText(n.label);
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      // xhtml 以外 (Java 等にジャンプした場合) は直前の xhtml を表示し続ける
      if (isXhtml(ed?.document)) provider.showXhtml(ed!.document);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => provider.onSaved(doc)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jakartaAnalyzer')) provider.refresh();
    }),
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{java,xml}');
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate((u) => provider.onCreated(u)),
    watcher.onDidDelete((u) => provider.onDeleted(u)),
  );

  const doc = vscode.window.activeTextEditor?.document;
  if (isXhtml(doc)) provider.showXhtml(doc);
}

export function deactivate(): void {
  /* noop */
}
