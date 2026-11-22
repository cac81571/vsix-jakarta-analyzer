/**
 * vscode なしで解析ロジックをサンプルプロジェクトに対して実行し、ツリーを出力・検証する。
 *   npm test
 */
import * as fs from 'fs';
import * as path from 'path';
import { AnalysisIndex, AnalysisNode, childrenOf, extractTables, parseXhtml, renderTree } from '../analyzer';

const root = path.resolve(__dirname, '../../sample');
const EXCLUDE = /[\\/](target|build|node_modules|\.git)[\\/]/;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (EXCLUDE.test(p + path.sep)) continue;
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const index = new AnalysisIndex({ stripSchema: false });
const files = walk(root);
for (const f of files.filter((x) => /\.(java|xml)$/.test(x))) index.updateFile(f, fs.readFileSync(f, 'utf8'));
console.log(`インデックス: ${JSON.stringify(index.stats)}`);

const xhtml = files.find((f) => f.endsWith('orderList.xhtml'))!;
const actions = parseXhtml(fs.readFileSync(xhtml, 'utf8'));
const nodes = actions.map((a) => index.actionNode(a, xhtml));
const tree = renderTree(nodes, root + path.sep);
console.log(`\n${path.relative(root, xhtml)}`);
console.log(tree);

// ---------------------------------------------------------------- 検証
let failed = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? '✔' : '✘'} ${msg}`);
  if (!cond) failed++;
}
function find(n: AnalysisNode[], pred: (x: AnalysisNode) => boolean): AnalysisNode | undefined {
  for (const x of n) {
    if (pred(x)) return x;
    const r = find(childrenOf(x), pred);
    if (r) return r;
  }
  return undefined;
}
const labels = nodes.map((n) => n.label);
check(
  JSON.stringify(labels) ===
    JSON.stringify(['orderBean.init', 'orderBean.onCustomerChange', 'orderBean.search', 'orderBean.delete', 'orderBean.register', 'legacyReport.export']),
  `アクション一覧 (コメント/非EL を除外): ${labels.join(', ')}`,
);
const search = nodes[2];
check(!!find([search], (x) => x.kind === 'bean' && x.label === 'OrderBean'), 'search: @Named("orderBean") -> OrderBean');
check(!!find([search], (x) => x.label === 'OrderService.findOrders()' && /OrderServiceImpl/.test(x.description ?? '')), 'search: interface -> OrderServiceImpl');
check(!!find([search], (x) => x.kind === 'statement' && x.label === '<select id="selectByCustomer">'), 'search: Mapper XML selectByCustomer');
const sel = find([search], (x) => x.kind === 'sql' && /order_status/.test(x.sql ?? ''));
check(!!sel && /o\.id, o\.customer_id/.test(sel.sql!) && /FROM sales\.orders o/.test(sel.sql!), 'search: <include> 展開');
check(
  !!sel && JSON.stringify(childrenOf(sel).map((t) => t.label)) === JSON.stringify(['sales.orders', 'sales.customers', 'sales.order_status']),
  `search: テーブル ${sel ? childrenOf(sel).map((t) => t.label).join(', ') : ''}`,
);
check(!!find([nodes[1]], (x) => x.label.startsWith('search(') && x.description?.startsWith('内部メソッド') === true), 'onCustomerChange: 内部メソッド search() を経由');
const reg = nodes[4];
check(!!find([reg], (x) => x.label === 'InventoryService.reserve()'), 'register: @EJB InventoryService');
check(!!find([reg], (x) => x.kind === 'sql' && x.description === '@Select'), 'register: @Select アノテーション SQL');
check(!!find([reg], (x) => x.kind === 'table' && x.label === 'order_history'), 'register: INSERT INTO order_history');
check(!find([reg], (x) => x.kind === 'table' && /dual/i.test(x.label)), 'register: DUAL / selectKey 除外');
const del = nodes[3];
check(!!find([del], (x) => x.kind === 'table' && x.label === 'sales.order_details' && x.description === '削除'), 'delete: DELETE FROM sales.order_details');
const exp = nodes[5];
check(!!find([exp], (x) => x.kind === 'bean' && x.label === 'LegacyReportBean'), 'export: @ManagedBean(name="legacyReport")');
check(!!find([exp], (x) => x.kind === 'statement' && x.tooltip === 'com.example.dao.CustomerDao.findAll'), 'export: sqlSession.selectList(NAMESPACE + ".findAll")');
check(!!find([exp], (x) => x.kind === 'table' && x.label === 'sales.customer_ranks'), 'export: FROM a, b のカンマ区切り');

// SQL テーブル抽出の単体テスト
const t = (sql: string) => extractTables(sql, true).map((x) => `${x.name}:${x.op}`).join(',');
check(t('SELECT EXTRACT(YEAR FROM d) FROM a.t1 x LEFT OUTER JOIN t2 y ON 1=1 FOR UPDATE') === 't1:SELECT,t2:SELECT', 'SQL: EXTRACT/FOR UPDATE/スキーマ除去');
check(t('MERGE INTO tgt USING (SELECT * FROM src) s ON (1=1)') === 'tgt:MERGE,src:SELECT', 'SQL: MERGE + サブクエリ');
check(t('INSERT INTO t3(a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2') === 't3:INSERT', 'SQL: ON DUPLICATE KEY UPDATE');

console.log(failed ? `\n${failed} 件失敗` : '\nすべて成功');
process.exit(failed ? 1 : 0);
