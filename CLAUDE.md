# CLAUDE.md

このファイルはClaude Code（claude.ai/code）がこのリポジトリで作業する際のガイドです。

## プロジェクト概要

**Buto-do**（社内呼称「ひかり」、旧称 co-todo）は個人用のタスク管理PWA。スマホ・PC問わず同じURLでアクセスし、
Firestoreでリアルタイム同期する。ビルドツールなし・フレームワークなしの素のHTML/CSS/JS（ESモジュール）。
デザインは「静けさ・光・余白・集中」をキーワードにしたダークモードUI。

詳しい機能仕様は [docs/FEATURES.md](docs/FEATURES.md)、データモデルは [docs/DATA_MODEL.md](docs/DATA_MODEL.md)、
アーキテクチャは [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) を参照。

## 開発コマンド

ビルドステップは無い。ES Modulesを使うため `file://` では動かず、簡易サーバーで配信する。

```bash
python -m http.server 8766
# → http://localhost:8766 を開く
```

本番デプロイ（Firebase Hosting）:

```powershell
firebase deploy --only hosting
```

デプロイ前にコード変更を `git push` すること（デプロイはgit履歴と独立している）。

`python -m http.server` は `Cache-Control` を付けないため、ブラウザが古いJSをヒューリスティックに
キャッシュし、新しく追加したexportが「does not provide an export named …」で読めないことがある。
その場合はハードリロード（またはDevToolsの Disable cache）で確認する。

## アーキテクチャの要点

- **状態管理**: `js/app.js` の単一 `state` オブジェクトで全画面状態を保持。フレームワークは使わず、
  `state` を書き換えた後に `renderScreen()` を呼んで `innerHTML` を丸ごと再生成する素朴なパターン。
  同一HTML文字列なら再描画をスキップし（`lastRenderedHtml`との比較）、進行中のCSSアニメーションが
  壊れないようにしている。
- **データ層**: `js/db.js` がFirestoreの `users/{uid}/tasks` と `users/{uid}/projects` を
  `onSnapshot` でリアルタイム購読。ローカルの楽観的更新は行わず、Firestoreからの通知を唯一の
  真実源として画面に反映する。
- **認証**: `js/auth.js`。モバイルSafari/PWAはリダイレクト方式、デスクトップ版（Electron）は
  システムブラウザでOAuthしてトークンをFirebaseに渡す方式（`window.desktopAuth.googleOAuth`）。
- **カレンダー連携**: `js/calendar-sync.js` がGoogle Identity Services (GIS) のトークンクライアントで
  読み取り専用スコープ（`calendar.readonly`）のアクセストークンを取得し、Google Calendar API を
  直接fetchする。Firebase Authとは別の認可フローなので、連携ON/OFFの状態は `localStorage` で管理。
- **並び替え**: `js/drag.js` が長押し/ドラッグでの並び替えを担当。汎用化されており今日タブの
  タスクリストにもプロジェクト内タスクにも使われる。並び順は各タスクの `order`（数値）フィールドで、
  隣接2値の中間値を計算して更新する（挿入型ソート）。
- **スワイプ削除**: `js/swipe.js` が左スワイプで削除ボタンを表示する操作を汎用実装。

## コーディング規約・注意点

- **既存のコードコメントの温度感に合わせる**: このリポジトリは「なぜそうしたか」を日本語コメントで
  残すスタイル（バグ修正の背景、iOS/Safari特有の制約への対処など）。新規コードも同様に、
  非自明な理由がある箇所にだけ日本語コメントを残す。
- **iOS Safari / PWA特有の制約が多い**: `safe-area-inset-*`、`signInWithPopup`のブロック、
  `focus()`を同期的に呼ぶ必要がある（キーボード表示のため）など、ここで解決済みの問題を
  再度作り込まないよう、関連コードのコメントを読んでから触ること。
- **Firestoreスキーマはコード側で暗黙に定義**: マイグレーション機構は無いので、フィールドを
  追加する際は「無い場合のデフォルト値」を読み取り側で必ずケアする（例: `t.priority === "extra"`
  のように否定形で判定し、未設定時は自然にデフォルト扱いにする）。
- **`state` は直接ミューテーションしてから `renderScreen()`**: Reactのような差分検出は無いので、
  状態を更新したら明示的に再描画関数を呼ぶ必要がある。Firestoreの `onSnapshot` コールバック内では
  `requestRender()`（rAFでまとめる版）を使う。
- **サービスワーカー (`sw.js`) のキャッシュ対象リスト**: 新しいJSファイルを追加したら `ASSETS`
  配列に追記しないとオフライン時に読み込めない（現状 `swipe.js` が未登録という既知の漏れがある）。
- **`window.prompt()` / `alert()` / `confirm()` は使わない**: デスクトップ版（[desktop/](desktop/)、
  Electron製）では `window.prompt()` がネイティブ実装されておらず、呼び出しても何も表示されず
  即座にnullを返す（＝ボタンが反応しないように見える不具合になる）。ユーザー入力が必要な場面は
  `confirmDeleteProject` や `openProjectModal`（[js/app.js](js/app.js)）のような
  `.confirm-overlay`/`.confirm-sheet` を使ったアプリ内モーダルで実装すること。
- **外部APIへの新規fetch先は `firebase.json` のCSPにも追加が必要**: 本番（Firebase Hosting）は
  `firebase.json` の `Content-Security-Policy` ヘッダーで `connect-src` を制限しており、
  ここに無いドメインへの `fetch()` はブラウザ側で問答無用でブロックされる（コンソールにCSP違反、
  アプリ側には単なる「取得に失敗しました」としか出ないため気づきにくい）。ローカルの簡易サーバー
  では本番のヘッダーが付かないため再現せず、`firebase deploy` してから気づくことが多い。同様に
  `Geolocation`/`Camera`等のブラウザ機能を新たに使うときは `Permissions-Policy` ヘッダーも
  確認すること（例: 天気連携の位置情報取得用に `geolocation=(self)` へ変更した）。
- **iOS PWAでキーボードを閉じると `100dvh` が古い高さのまま残り、画面下に空白ができる**:
  `js/app.js` 冒頭の `applyStandaloneHeight()` が、standalone縦向きのときだけ `#app-root` の高さを
  `screen` の値で固定して対処している（`html.fixed-app-height`）。`visualViewport` でキーボードに追従させる
  方式は過去に不具合が出て戻したので使わない。
- **プロジェクトフォルダ全体がHostingの配信元**: `firebase.json` の `"public": "."` のため、
  `ignore` に無いファイルはすべて本番URLで公開される（以前は写真・zip・プロモ素材・CLAUDE.md、
  さらに `.git/` の中身まで公開されていた。`**/.*` はドットフォルダ自体にしか一致せず中のファイルは
  除外されないため、`**/.*/**` も必要）。デプロイ時の「found N files」が28前後であることを確認する（着せ替えのJS 3ファイル追加後）。ルート直下の `*.png`/`*.jpg`/`*.md`/`*.zip` 等は拡張子で除外しているので、
  アプリが使う画像は必ず `icons/` 配下に置くこと。新しい作業用フォルダを作ったら `ignore` にも追加する。
- **JS/CSS/HTMLは `Cache-Control: no-cache` で配信している**: Hostingの既定は `max-age=3600` で、
  `sw.js` がネットワーク優先でも fetch がブラウザのHTTPキャッシュに当たり、デプロイ後最大1時間
  古い `app.js` が動いていた（取り込みリンクをPWAではなくSafari側で開いたときに旧挙動になった）。
  `firebase.json` の `headers` で拡張子ごとに `no-cache`（ETagで再検証）を付けている。
- **UIの色は直書きせず `css/style.css` の `:root` 変数を経由させる**（着せ替えテーマの前提）。
  透明度違いは `rgba(var(--text-rgb), 0.4)` のように `--*-rgb`（R, G, B の3値）で書く。JSのインライン
  styleも同様。SVGの `stroke="…"`/`fill="…"` 属性には `var()` が効かないので `style="stroke:var(--accent)"`
  と書くこと。プロジェクト色・場所色（`--place-*`）・カレンダー予定色など「データとしての色」は対象外。
- **着せ替えの刷新案テーマは default と描画コードを分けている**: `isRedesignTheme()` で `rd` 版の描画関数に
  分岐し、CSSも `html[data-theme] …` に閉じ込めている。default 側の描画・CSSを変えると既存ユーザーの見た目が
  変わるので、テーマ用の変更は rd 側だけで行う。`rd` 版でもクラス名・`data-*` 属性・入れ子は既存版と揃えること
  （drag.js / swipe.js が依存）。
- **`--pc`（行ごとのプロジェクト色）を `html[data-theme]` のトークンに入れても効かない**: カスタムプロパティ内の
  `var()` は宣言した要素（html）で解決されるため、`--chk-border: var(--pc)` は無効値になる。プロジェクト色を
  使うトークンは定義せず、ルール側で `var(--chk-border, var(--pc))` のようにフォールバックで書く。
- **着せ替えの画像は IndexedDB だけに保存し、CSSの背景に `blob:` URL で出している**: CSP の `img-src` に
  `blob:` が無いと本番だけ画像が出ない（ローカルでは再現しない）。キャラクター画像をリポジトリやHostingに
  置くのは禁止（サンプル・プレースホルダーとしても）。
- **らいとの受け口は Firestore ルールが唯一の防御**: [tools/raito-intake/](tools/raito-intake/README.md) は
  Spark プランのため Functions を使わず、らいと専用ユーザーで REST から直接書く。`firestore.rules` の
  `isValidRaitoTask` は `addTask` のドキュメントの形を縛っているので、タスクに新しい必須フィールドを足すときは
  ここも合わせる（キーを `hasOnly` で制限しているので、スクリプト側だけ変えると拒否される）。
  ルール内の持ち主・らいとのUIDは秘密ではない。Node のスクリプトで fetch の直後に
  `process.exit()` を呼ぶと、Windows では libuv のアサーションで落ちる。`process.exitCode` を立てて自然終了させること。
- **`desktop/start.bat` は日本語を書かない（ASCII＋CRLF）**: UTF-8の日本語をcmdがCP932で読み、
  `if` ブロックが壊れて毎回 `npm install` が走っていた。

## ドキュメント更新ルール（必須）

**仕様に影響する修正を行ったら、同じ作業の中で関連する `docs/` と `README.md` も更新すること。**
コードとドキュメントを別タスクに分けない。実装が終わった時点でドキュメントも終わっている状態にする。

- **画面の挙動・操作方法を変えたら** → [docs/FEATURES.md](docs/FEATURES.md) の該当セクションを更新
  （新機能の追加だけでなく、既存の説明が古くなった場合の修正も含む）。
- **Firestoreのフィールドを追加/変更/廃止したら** → [docs/DATA_MODEL.md](docs/DATA_MODEL.md) の
  該当テーブルを更新。
- **状態管理・データフロー・モジュール構成・認証/連携フローを変えたら** → [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
  を更新。
- **セットアップ手順・デプロイ手順・ファイル構成が変わったら** → [README.md](README.md) を更新。
- **このリポジトリ特有の注意点（ハマりどころ・既知の制約）が増えたら** → この CLAUDE.md の
  「コーディング規約・注意点」に追記。
- ドキュメントの記述が実装と食い違っていることに気づいたら、頼まれていなくても直す
  （例: 未使用になったフィールドの記載を消す、挙動が変わった説明を直す）。
- 些細な内部リファクタ（挙動が変わらない変数名変更や関数分割など）はドキュメント更新不要。
  「ユーザーから見た挙動」「データの形」「今後このコードを触る人が知るべき設計判断」が
  変わったかどうかを基準に判断する。
