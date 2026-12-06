# Jakarta EE ソース解析 (jakarta-analyzer)

ワークスペース内の **xhtml** から画面一覧・アクション一覧を作り、
アクションを展開すると次の呼び出しチェーンをサイドバーにツリー表示する VS Code 拡張機能です。
開いている xhtml だけの解析ビューも従来どおり使えます。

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
3. `jakarta-analyzer-0.3.0.vsix` を選択

### コマンドラインから
```bash
code --install-extension jakarta-analyzer-0.3.0.vsix
```

インストール後、アクティビティバーに **「ソース解析」** アイコンが追加されます。

## 使い方

1. Jakarta EE プロジェクトのフォルダを VS Code で開く
2. **「画面一覧」** に、ワークスペース内の `.xhtml` がフォルダ別に出ます
   - 表示名は `<ui:define name="title">`、無ければ `<title>`、それも無ければ `<h:head>` 内の `<h:outputText value="...">`（静的な値）
   - パスは `src/main/webapp` または `WebContent` からの相対パスです
   - 先頭の **「使用テーブル」** は、そのファイル自身のアクションに加え、参照しているテンプレートと `ui:include`（推移的）のアクションが触るテーブルを C/R/U/D で集計します。テンプレート側のノードには、利用元画面のアクションは混ぜません
   - その下にアクションがあり、展開すると呼び出しチェーンです
   - アクションをクリックすると該当行へジャンプし、「アクション解析」ビューにも同じチェーンを開きます
3. **「テーブル一覧」** は Mapper XML とアノテーション SQL に現れるテーブルです（コマンド「テーブルを検索」でクイックピック）
   - 説明は `参照 n画面 / 更新 m画面` のように、種別が画面のファイル数です
   - 展開すると 操作（参照 / 登録 / 更新 / 削除）→ 画面 → アクション → `Bean.method → Service → ステートメント` です
   - テンプレートや include のアクションは、それを使っている画面にも載ります（説明に「経由」）
   - どの xhtml からも辿れない SQL は **「画面から未使用」** に残します（バッチ専用 Mapper など）
   - クリックで xhtml の行、または Mapper ステートメントへジャンプします
4. **「アクション一覧」** は全 xhtml のアクションをフラットに並べます（コマンド「アクション一覧を表示」）
5. ビュー右上のエクスポート、またはコマンドで CSV を保存できます（UTF-8 BOM、CRLF）
   - 画面一覧: 画面パス、タイトル、種別、アクション数
   - アクション一覧: 画面パス、画面名、コンポーネント、ラベル、EL、Bean、メソッド、行、関連テーブル
   - テーブル×画面 CRUD表: 形式を選ぶ。マトリクスは行がテーブル、列が画面、セルが `CRU` のような組み合わせ（C=登録 R=参照 U=更新 D=削除 M=マージ）。明細は テーブル、操作、画面パス、アクション EL、Bean.メソッド、ステートメント ID
6. 任意の `.xhtml` を開く → 「アクション解析」ビューに、そのファイルのアクション一覧が表示されます
   - 対象属性: `action` / `actionListener` / `listener` (`f:ajax`, `p:ajax`, `f:event` など) / `valueChangeListener` / その他 `*Listener`
   - `<f:viewAction action>`、引数付き `#{bean.delete(item.id)}` にも対応
   - コメント内 (`<!-- -->`) と EL でないナビゲーション文字列 (`action="next"`) は除外
   - アクションをクリックすると xhtml の該当行へジャンプし、呼び出しチェーンを展開
   - SQL ノードにマウスを乗せると SQL 全文をツールチップで表示。右クリック (またはインラインアイコン) で **SQL をエディタで表示 / SQL をコピー**
   - アクション直下の **「関連テーブル」** に、そのアクションで触るテーブルと操作種別の一覧が出ます

ビュー右上のボタン:
- 画面一覧: CSV 保存、⟳ インデックスを再作成
- テーブル一覧: 検索、CRUD 表の CSV 保存、⟳ インデックスを再作成
- アクション一覧: CSV 保存、⟳ インデックスを再作成
- アクション解析: ▶ 開いている xhtml を解析、⟳ インデックスを再作成

Java / Mapper XML / xhtml を **保存すると自動で差分更新** されます (ファイル作成・削除も検知)。
`jakartaAnalyzer.exclude` に含まれるディレクトリ（既定では `target` や `node_modules` など）は一覧に出しません。
Java ファイルへジャンプしても、「アクション解析」のツリーは直前の xhtml の内容を表示し続けます。

### テンプレートとインクルード

一覧からファイルは消しません。説明欄に種別を出します。

| 種別 | 条件 |
|---|---|
| テンプレート | 他の xhtml の `<ui:composition template>` / `<ui:decorate template>` から参照されている。参照が無くても `<ui:insert>` があり `<body>` / `<h:body>` が無いもの |
| インクルード | 他の xhtml の `<ui:include src>` から参照され、テンプレートではないもの |
| 画面 | それ以外。`template="..."` でレイアウトを使うビューも画面です |

パスの解決は、先頭が `/` なら webapp ルートから、そうでなければ参照元ファイルからの相対です。`#{...}` を含むパスはたどれません。

## 設定

| 設定 | 既定値 | 説明 |
|---|---|---|
| `jakartaAnalyzer.exclude` | `**/{target,build,node_modules,.git,bin,out,dist}/**` | スキャン対象外 |
| `jakartaAnalyzer.stripSchema` | `false` | テーブル名のスキーマ (`sales.`) を除去 |
| `jakartaAnalyzer.maxDepth` | `8` | 呼び出しチェーンの最大深さ。テーブル逆引きも同じ深さで打ち切ります |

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
- 画面の種別は `ui:include` / `template` 属性の静的な参照だけで判定します。EL で組み立てたパスや、実行時に切り替わるテンプレートはたどれません
- 関連テーブルの CSV 列は、サイドバーと同じ呼び出しチェーンを解決して埋めます。解決できない Bean は空欄です
- テーブル逆引きはアクション解析と同じ `maxDepth` と訪問済みのメソッドで再帰を切ります。深さで打ち切られた先のテーブルは一覧に出ません（ステートメント自体がどこからも辿れなければ「画面から未使用」）
- CRUD 表の列は種別が「画面」の xhtml だけです。テンプレートのアクションは、そのテンプレートを使っている画面のセルに入ります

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
    screenInventory.ts 画面一覧・種別判定・CSV
    tableIndex.ts    テーブルと画面の逆引き・CRUD 表
    mapperParser.ts  MyBatis Mapper XML パーサ・SQL 展開
    sqlTables.ts     SQL からテーブル名抽出
    analysisIndex.ts インデックスと呼び出しチェーン構築
  extension.ts     # VS Code 連携 (TreeView・コマンド・ファイル監視)
  test/runSample.ts
sample/            # 動作確認用の Jakarta EE サンプル
```
