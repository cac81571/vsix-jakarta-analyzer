/**
 * vscode なしで解析ロジックをサンプルプロジェクトに対して実行し、ツリーを出力・検証する。
 *   npm test
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  actionsToCsv,
  AnalysisIndex,
  AnalysisNode,
  buildScreenInventory,
  childrenOf,
  extractTables,
  formatRelatedTables,
  groupScreens,
  parseFaceletInfo,
  parseXhtml,
  renderTree,
  ScreenFile,
  buildTableIndex,
  screenTables,
  screensToCsv,
  tableLongCsv,
  tableMatrixCsv,
  toScreenPath,
} from '../analyzer';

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
    JSON.stringify(['f:viewAction', 'f:ajax「event=change」', 'h:commandButton「検索」', 'p:commandButton「削除」', 'h:commandButton「登録」', 'h:commandLink「CSV出力」']),
  `アクション一覧 (コメント/非EL を除外): ${labels.join(', ')}`,
);
check(nodes.every((n) => !!n.description && n.description.includes('.')), 'アクション説明は bean.method');
const search = nodes[2];
check(!!find([search], (x) => x.kind === 'bean' && x.label.startsWith('OrderBean.search')), 'search: Bean+メソッド統合 OrderBean.search');
check(!!find([search], (x) => x.label === 'OrderService.findOrders()' && /OrderServiceImpl/.test(x.description ?? '')), 'search: interface -> OrderServiceImpl');
check(!!find([search], (x) => x.kind === 'statement' && x.label === '<select id="selectByCustomer">'), 'search: Mapper XML selectByCustomer');
const sel = find([search], (x) => x.kind === 'statement' && /order_status/.test(x.sql ?? ''));
check(!!sel && /o\.id, o\.customer_id/.test(sel.sql!) && /FROM sales\.orders o/.test(sel.sql!), 'search: <include> 展開');
check(
  !!sel && JSON.stringify(childrenOf(sel).map((t) => t.label)) === JSON.stringify(['sales.orders', 'sales.customers', 'sales.order_status']),
  `search: テーブル ${sel ? childrenOf(sel).map((t) => t.label).join(', ') : ''}`,
);
check(!find([search], (x) => x.kind === 'sql'), 'search: SQL 階層なし');
check(!!find([nodes[1]], (x) => x.label.startsWith('search(') && x.description?.startsWith('内部メソッド') === true), 'onCustomerChange: 内部メソッド search() を経由');
const reg = nodes[4];
check(!!find([reg], (x) => x.label === 'InventoryService.reserve()'), 'register: @EJB InventoryService');
check(!!find([reg], (x) => x.kind === 'statement' && x.label === '@Select'), 'register: @Select アノテーション SQL');
check(!!find([reg], (x) => x.kind === 'table' && x.label === 'order_history'), 'register: INSERT INTO order_history');
check(!find([reg], (x) => x.kind === 'table' && /dual/i.test(x.label)), 'register: DUAL / selectKey 除外');
const del = nodes[3];
check(!!find([del], (x) => x.kind === 'table' && x.label === 'sales.order_details' && x.description === 'D'), 'delete: DELETE FROM sales.order_details');
const exp = nodes[5];
check(!!find([exp], (x) => x.kind === 'bean' && x.label.startsWith('LegacyReportBean.export')), 'export: Bean+メソッド統合 LegacyReportBean.export');
check(!!find([exp], (x) => x.kind === 'statement' && x.tooltip === 'com.example.dao.CustomerDao.findAll'), 'export: sqlSession.selectList(NAMESPACE + ".findAll")');
check(!!find([exp], (x) => x.kind === 'table' && x.label === 'sales.customer_ranks'), 'export: FROM a, b のカンマ区切り');

// SQL テーブル抽出の単体テスト
const t = (sql: string) => extractTables(sql, true).map((x) => `${x.name}:${x.op}`).join(',');
check(t('SELECT EXTRACT(YEAR FROM d) FROM a.t1 x LEFT OUTER JOIN t2 y ON 1=1 FOR UPDATE') === 't1:SELECT,t2:SELECT', 'SQL: EXTRACT/FOR UPDATE/スキーマ除去');
check(t('MERGE INTO tgt USING (SELECT * FROM src) s ON (1=1)') === 'tgt:MERGE,src:SELECT', 'SQL: MERGE + サブクエリ');
check(t('INSERT INTO t3(a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2') === 't3:INSERT', 'SQL: ON DUPLICATE KEY UPDATE');

// ---------------------------------------------------------------- 画面一覧
const pages = files.filter((f) => f.endsWith('.xhtml')).map((file) => ({
  file,
  text: fs.readFileSync(file, 'utf8'),
  screenPath: toScreenPath(file, root),
}));
const inventory = buildScreenInventory(pages);
const byPath = (p: string) => inventory.find((s) => s.screenPath === p);
const order = byPath('order/orderList.xhtml');
const customer = byPath('customer/customerList.xhtml');
const layout = byPath('layout/template.xhtml');
const footer = byPath('common/footer.xhtml');
console.log(`\n画面一覧: ${inventory.map((s) => `${s.screenPath}[${s.role}/${s.actions.length}]`).join(', ')}`);
check(!!order && order.role === 'screen' && order.title === '注文一覧' && order.actions.length === 6, '画面: orderList は画面・タイトル「注文一覧」・アクション 6');
check(!!customer && customer.role === 'screen' && customer.title === '顧客一覧' && customer.folder === 'customer', '画面: customerList は ui:define タイトルの画面');
check(customer?.actions.map((a) => `${a.bean}.${a.method}`).join(',') === 'orderBean.search,orderBean.init', '画面: customerList のアクション');
check(!!layout && layout.role === 'template' && layout.title === '画面' && layout.actions.length === 1, 'テンプレート: layout/template.xhtml を template 参照で印付け (ヘルプアクションあり)');
check(!!footer && footer.role === 'include' && footer.actions.length === 0, 'インクルード: ui:include された footer');
const grouped = groupScreens(inventory);
check(
  JSON.stringify(grouped.folders.map((f) => f.path)) === JSON.stringify(['common', 'customer', 'layout', 'order']),
  `フォルダ分け: ${grouped.folders.map((f) => f.path).join(', ')}`,
);
check(grouped.folders.find((f) => f.path === 'order')?.screens.length === 1, 'フォルダ order に画面が 1 件');
const screensCsv = screensToCsv(inventory);
check(screensCsv.charCodeAt(0) === 0xfeff, '画面 CSV は UTF-8 BOM');
check(screensCsv.includes('画面パス,タイトル,種別,アクション数'), '画面 CSV ヘッダ');
check(screensCsv.includes('customer/customerList.xhtml,顧客一覧,画面,2'), '画面 CSV に顧客一覧');
check(screensCsv.includes('layout/template.xhtml,画面,テンプレート,1'), '画面 CSV にテンプレート');
check(screensCsv.includes('\r\n'), 'CSV は CRLF');
const actionCsv = actionsToCsv(inventory, (screen: ScreenFile, action) => formatRelatedTables(index.resolveAction(action)));
check(actionCsv.charCodeAt(0) === 0xfeff && actionCsv.includes('関連テーブル'), 'アクション CSV ヘッダと BOM');
const searchRow = actionCsv.split('\r\n').find((line) => line.startsWith('customer/customerList.xhtml,顧客一覧,h:commandButton,顧客検索,'));
check(!!searchRow && searchRow.includes('#{orderBean.search}') && searchRow.includes('sales.orders(R)'), `顧客検索の関連テーブル: ${searchRow ?? ''}`);
check((actionCsv.match(/orderBean\.search/g) ?? []).length >= 2, 'アクション CSV は複数画面の search を含む');

const defined = parseFaceletInfo('<ui:define name="title">定義タイトル</ui:define>\n<title>タグタイトル</title>');
check(defined.title === '定義タイトル', 'タイトル優先: ui:define name="title"');
const headed = parseFaceletInfo('<h:head><h:outputText value="出力タイトル" /></h:head>');
check(headed.title === '出力タイトル', 'タイトル: head 内の h:outputText');
const ignored = parseFaceletInfo('<!-- <title>無視</title> --><h:head><title>本文</title></h:head>');
check(ignored.title === '本文', 'タイトル: コメント内は無視');

// ---------------------------------------------------------------- テーブル逆引き
const tableIndex = buildTableIndex(index, inventory);
const cell = (table: string, screenPath: string) => {
  const row = tableMatrixCsv(tableIndex, inventory).split('\r\n').find((line) => line.startsWith(table + ','));
  const header = tableMatrixCsv(tableIndex, inventory).split('\r\n')[0].replace(/^\uFEFF/, '').split(',');
  const col = header.indexOf(screenPath);
  return row && col >= 0 ? row.split(',')[col] : '';
};
const matrix = tableMatrixCsv(tableIndex, inventory);
check(matrix.charCodeAt(0) === 0xfeff && matrix.includes('\r\n'), 'CRUD マトリクスは UTF-8 BOM + CRLF');
check(matrix.includes('customer/customerList.xhtml') && matrix.includes('order/orderList.xhtml'), 'CRUD 列は画面パス');
check(!matrix.split('\r\n')[0].includes('layout/template.xhtml'), 'CRUD 列にテンプレートは含めない');
check(cell('sales.orders', 'order/orderList.xhtml') === 'CRU', `orderList × sales.orders = ${cell('sales.orders', 'order/orderList.xhtml')}`);
check(cell('sales.order_details', 'order/orderList.xhtml') === 'D', `orderList × order_details = ${cell('sales.order_details', 'order/orderList.xhtml')}`);
check(cell('inv.inventory', 'order/orderList.xhtml') === 'RU', `orderList × inv.inventory = ${cell('inv.inventory', 'order/orderList.xhtml')}`);
check(cell('sales.orders', 'customer/customerList.xhtml').includes('R') && cell('sales.orders', 'customer/customerList.xhtml').includes('C'), `customerList × sales.orders (テンプレート経由の登録を含む) = ${cell('sales.orders', 'customer/customerList.xhtml')}`);
check(cell('inv.inventory', 'customer/customerList.xhtml') === 'RU', `customerList × inv.inventory はテンプレートのヘルプ経由 = ${cell('inv.inventory', 'customer/customerList.xhtml')}`);
check(cell('batch.job_log', 'order/orderList.xhtml') === '' && cell('batch.job_log', 'customer/customerList.xhtml') === '', 'batch.job_log はどの画面のセルにも出ない');
const job = tableIndex.tables.find((t) => t.name === 'batch.job_log');
check(!!job && job.unused.some((u) => u.id === 'purgeJobLog') && job.ops.length === 0, `未使用: purgeJobLog (${job?.description})`);
const inventoryTable = tableIndex.tables.find((t) => t.name === 'inv.inventory');
check(inventoryTable?.unused.length === 0, `inv.inventory は画面から到達するので未使用にしない (${inventoryTable?.unused.map((u) => u.id).join(',')})`);
const orders = tableIndex.tables.find((t) => t.name === 'sales.orders');
const selectOrders = orders?.ops.find((g) => g.op === 'SELECT');
check((selectOrders ? selectOrders.screens.filter((s) => s.screen.role === 'screen').length : 0) === 2, 'sales.orders の R は 2 画面');
check(orders?.description.includes('R 2画面') === true, `テーブル説明: ${orders?.description}`);
const orderTables = order ? screenTables(tableIndex, order) : [];
check(orderTables.some((r) => r.name === 'sales.orders' && r.crud === 'CRU'), `orderList 使用テーブル sales.orders=${orderTables.find((r) => r.name === 'sales.orders')?.crud}`);
const customerTables = customer ? screenTables(tableIndex, customer) : [];
check(customerTables.some((r) => r.name === 'inv.inventory' && r.crud === 'RU'), 'customerList 使用テーブルはテンプレートのアクションを含む');
check(layout ? screenTables(tableIndex, layout).some((r) => r.name === 'sales.orders' && r.crud.includes('C')) : false, 'テンプレート自身の使用テーブルは自分のアクションのみ');
const longCsv = tableLongCsv(tableIndex);
check(longCsv.startsWith('\uFEFFテーブル,操作,画面パス,アクションEL,Bean.メソッド,ステートメントID\r\n'), '明細 CSV ヘッダ');
check(longCsv.includes('batch.job_log,D,,,,purgeJobLog'), `明細に未使用行: ${longCsv.split('\r\n').find((l) => l.startsWith('batch.job_log'))}`);
check(longCsv.includes('customer/customerList.xhtml,#{orderBean.register},orderBean.register'), '明細にテンプレート経由の登録');
const registerHit = orders?.ops.find((g) => g.op === 'INSERT')?.screens.find((s) => s.screen.screenPath === 'order/orderList.xhtml')?.actions.find((a) => a.action.method === 'register');
check(!!registerHit && registerHit.statements.some((s) => s.id === 'insertOrder' && s.path.includes('OrderBean.register') && s.path.includes('insertOrder')), `経路: ${registerHit?.statements.map((s) => s.path).join(' | ')}`);

console.log(failed ? `\n${failed} 件失敗` : '\nすべて成功');
process.exit(failed ? 1 : 0);
