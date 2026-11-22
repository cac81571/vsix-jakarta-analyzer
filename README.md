# Jakarta EE ソース解析 (jakarta-analyzer)

JSF の **xhtml** を開くと、画面内のアクション (`#{bean.method}`) を一覧表示し、
アクションを展開すると次の呼び出しチェーンをサイドバーにツリー表示する VS Code 拡張機能です。

```
アクション (xhtml)
└─ Bean クラス (@Named / @ManagedBean)
   └─ メソッド
      └─ サービス (@Inject / @EJB フィールド、インタフェース → 実装クラス)
         └─ DAO / Mapper
            └─ Mapper XML ステートメント (<select id="...">)
               └─ SQL (<include> 展開済み)
                  └─ テーブル (参照 / 登録 / 更新 / 削除)
```

各ノードをクリックすると、該当ファイルの該当行が開きます。

## インストール

### VS Code の画面から
1. 拡張機能ビュー (`Ctrl+Shift+X`) を開く
2. 右上の `…` (その他の操作) → **VSIX からのインストール... (Install from VSIX...)**
3. `jakarta-analyzer-0.1.0.vsix` を選択

### コマンドラインから
```bash
code --install-extension jakarta-analyzer-0.1.0.vsix
```

インストール後、アクティビティバーに **「ソース解析」** アイコンが追加されます。

## 使い方

1. Jakarta EE プロジェクトのフォルダを VS Code で開く
2. 任意の `.xhtml` を開く → 「ソース解析」ビューにアクション一覧が表示されます
   - 対象属性: `action` / `actionListener` / `listener` (`f:ajax`, `p:ajax`, `f:event` など) / `valueChangeListener` / その他 `*Listener`
   - `<f:viewAction action>`、引数付き `#{bean.delete(item.id)}` にも対応
   - コメント内 (`<!-- -->`) と EL でないナビゲーション文字列 (`action="next"`) は除外
3. アクションをクリック → xhtml の該当行へジャンプし、呼び出しチェーンを展開
4. SQL ノードにマウスを乗せると SQL 全文をツールチップで表示。右クリック (またはインラインアイコン) で **SQL をエディタで表示 / SQL をコピー**
5. アクション直下の **「関連テーブル」** に、そのアクションで触るテーブルと操作種別の一覧が出ます

ビュー右上のボタン:
- ▶ 開いている xhtml を解析
- ⟳ インデックスを再作成 (ワークスペース全体を再スキャン)

Java / Mapper XML を **保存すると自動で差分更新** されます (ファイル作成・削除も検知)。
Java ファイルへジャンプしても、ツリーは直前の xhtml の内容を表示し続けます。

## 設定

| 設定 | 既定値 | 説明 |
|---|---|---|
| `jakartaAnalyzer.exclude` | `**/{target,build,node_modules,.git,bin,out,dist}/**` | スキャン対象外 |
| `jakartaAnalyzer.stripSchema` | `false` | テーブル名のスキーマ (`sales.`) を除去 |
| `jakartaAnalyzer.maxDepth` | `8` | 呼び出しチェーンの最大深さ |

## 解析ルール

- **Bean 解決**: `@Named("x")` / `@Named` (クラス名の先頭小文字) / `@ManagedBean(name="x")`。見つからなければクラス名から推定
- **呼び出し検出**: メソッド本体の `field.method(` / `this.field.method(`。フィールドの型がワークスペース内のクラスであれば追跡
  (`@Inject` / `@EJB` / コンストラクタインジェクション / 親クラスのフィールドも対象)。同一クラス内のヘルパーメソッド呼び出しも追跡
- **インタフェース**: `implements` している実装クラスを探索 (複数ある場合はすべて表示)
- **Mapper 判定**: Mapper XML の `namespace` がインタフェースの FQCN と一致、または `@Mapper` 付き
- **Mapper XML**: `<select|insert|update|delete id="メソッド名">`。`<include refid>` (他 namespace 参照・`<property>` 含む) を展開、
  `<where>` `<set>` `<trim>` `<foreach>` は prefix / open / close を補完、`<selectKey>` は除外
- **アノテーション SQL**: `@Select` / `@Insert` / `@Update` / `@Delete` にも対応
- **クラス型 DAO**: `sqlSession.selectList("namespace.id")`、`NAMESPACE + ".id"` (static final 定数) をベストエフォートで解決
- **テーブル抽出**: `FROM` (カンマ区切り含む) / `JOIN` / `INTO` / `UPDATE` / `DELETE FROM` / `MERGE INTO`。`DUAL`、`EXTRACT(… FROM …)`、`FOR UPDATE` などは除外

## 既知の制限

- Java は正規表現 + 括弧マッチングによる簡易解析です。型推論は行わないため、**ローカル変数経由の呼び出し**
  (`OrderService s = ...; s.find()`)、メソッドチェーン (`getService().find()`)、ラムダ/Stream 内の型推論、
  ジェネリクスの型パラメータ (`BaseDao<T>` の T) は追跡できません
- オーバーロードは引数の個数でのみ判別します (EL 引数の個数で Bean メソッドを選択、サービス以降は同名の先頭)
- 実装クラスが複数あるインタフェースは全実装を表示します (CDI の `@Alternative` / Qualifier は考慮しません)
- `faces-config.xml` で定義された Managed Bean は、クラス名からの推定のみ
- 動的 SQL の `<if>` / `<choose>` は全分岐を連結して表示します (実行時の SQL とは異なります)。`${}` で組み立てるテーブル名は抽出できません
- `sqlSession` のステートメント ID が実行時に組み立てられる場合 (変数・メソッド戻り値) は解決できません
- ファイルは UTF-8 として読み込みます。Shift_JIS (MS932) のソースでも ASCII 部分の解析は可能ですが、日本語のリテラルは文字化けします
- 保存時の差分更新で、ツリーの展開状態はリセットされます

## 開発

```bash
npm install
npm test          # tsc でコンパイルし、sample/ に対して解析ロジックを実行・検証 (vscode 不要)
npm run package   # .vsix を作成
```

ディレクトリ構成:

```
src/
  analyzer/        # 解析ロジック (vscode API 非依存、Node 単体で実行可能)
    text.ts          共通ユーティリティ
    javaParser.ts    Java の簡易パーサ (クラス/フィールド/メソッド/アノテーション)
    xhtmlParser.ts   xhtml のアクション EL 抽出
    mapperParser.ts  MyBatis Mapper XML パーサ・SQL 展開
    sqlTables.ts     SQL からテーブル名抽出
    analysisIndex.ts インデックスと呼び出しチェーン構築
  extension.ts     # VS Code 連携 (TreeView・コマンド・ファイル監視)
  test/runSample.ts
sample/            # 動作確認用の Jakarta EE サンプル
```
