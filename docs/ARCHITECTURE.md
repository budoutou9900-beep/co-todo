# アーキテクチャ

## 全体像

ビルドツール・フレームワークを使わない素のHTML/CSS/JS（ESモジュール）構成。単一ページアプリで、
`index.html` に画面シェル（ログイン画面／アプリ本体／タブバーの器）が入っており、
JSが `innerHTML` を書き換えることで画面遷移する。

```
index.html ── 画面シェル、各種コンテナ（#screen-content, #sheet-container 等）
  └─ js/app.js ── 状態管理・画面描画・イベント配線の中心。他の全モジュールをここでまとめる
       ├─ js/firebase-config.js ── Firebase初期化（App/Firestore/Auth）
       ├─ js/auth.js            ── Googleログイン/ログアウト・認証状態監視
       ├─ js/db.js              ── Firestore CRUD・onSnapshotによるリアルタイム購読
       ├─ js/tasks.js           ── 繰り返しタスクの次回分生成ロジック
       ├─ js/calendar.js        ── 月カレンダー・週ビューのHTML生成（純関数寄り）
       ├─ js/calendar-sync.js   ── Google Calendar API（読み取り専用）との連携
       ├─ js/weather-sync.js    ── Open-Meteoの天気予報API連携（傘リマインダー）
       ├─ js/timeline.js        ── 今日タブのタイムラインHTML生成（純関数寄り）
       ├─ js/drag.js            ── 長押し/ドラッグによる並び替えの汎用実装
       ├─ js/swipe.js           ── 左スワイプ削除の汎用実装
       ├─ js/themes.js          ── 着せ替えテーマの定義・適用（色はCSS側）
       ├─ js/theme-images.js    ── 着せ替えの画像スロット（IndexedDB保存・縮小）
       └─ js/utils.js           ── 日付整形・色変換などの共通ユーティリティ
```

## 状態管理パターン

`js/app.js` 冒頭の `state` オブジェクトが唯一のソース・オブ・トゥルース。React/Vueのような
仮想DOM diffingは無く、「状態を書き換える → `renderScreen()` を呼ぶ → 対象コンテナの
`innerHTML` を丸ごと再生成する」という素朴な即時再描画パターンを採用している。

```js
function renderScreen() {
  const content = $("#screen-content");
  let html = ...; // state.view に応じてrenderTodayScreen/renderWeekScreen/renderProjectsScreenのどれか
  if (html === lastRenderedHtml) return; // 同一内容なら再描画スキップ
  content.innerHTML = html;
  wireScreenEvents(); // innerHTML書き換え後、イベントリスナーを再アタッチ
}
```

**なぜdiffingしていないか**: 規模が小さく、Firestoreの`onSnapshot`によるリアルタイム更新頻度も
低いため、フルHTML再生成のシンプルさを優先している。ただし「同一HTML文字列なら再描画しない」
というメモ化だけは入れており、Firestoreが同一データで複数回通知してきても、進行中のCSS
アニメーション（完了チェックのアニメなど）が壊れないようにしている。

## データフロー（Firestore連携）

1. ログイン成功後、`startSubscriptions()` が `subscribeToTasks` / `subscribeToProjects` を呼び、
   `onSnapshot` によるリアルタイム購読を開始する。
2. Firestoreから変更通知が来るたびに `state.tasks` / `state.projects` を丸ごと差し替え、
   `requestRender()`（`requestAnimationFrame`で1フレームにまとめる版の再描画）を呼ぶ。
3. 書き込み（`addTask` / `updateTask` / `deleteTask` 等）はローカルの`state`を直接は書き換えず、
   Firestoreへの書き込み → `onSnapshot`が発火 → `state`が更新される、という一方向の流れ。
   楽観的UI更新は行っていない。

この設計により「別デバイスで編集した内容が自動的に反映される」というマルチデバイス同期が、
特別な同期ロジックを書かずに実現されている。

**取り込みリンク（`#import=`）の待ち合わせ**: 起動時に `captureImportLink()` がハッシュを読み、
`sessionStorage` に退避してから `history.replaceState` でハッシュを消す。確認モーダルは
「`state.user` がある」かつ「`subscribeToProjects` の初回通知を受け取った」（`projectsSnapshotReceived`）
の両方を満たした時点で `maybeOpenImportModal()` から一度だけ開く。プロジェクト名→IDの照合に
`state.projects` が必要なためで、未ログイン時はログイン後の購読開始を待つ。sessionStorage を
使うのは、モバイルのリダイレクト方式ログインでページ遷移しても退避内容が残るようにするため。

**ジェスチャー中の再描画抑制**: `requestRender()` は、`drag.js`/`swipe.js`が公開する
`isDragActive()` / `isSwipeActive()` を確認し、ドラッグ並び替えやスワイプ削除のジェスチャーが
進行中なら描画を保留して次フレームに再チェックする。これが無いと、自分と無関係なFirestore更新
（他デバイスでの編集や期限切れタスクの自動繰り上げ等）が飛んできた際に `wireScreenEvents()` が
`detachDragSort()`/`attachSwipeToDelete()` を再アタッチし、進行中のジェスチャーの内部状態
（`state.waiting`/`state.dragging`等）が失われてしまう（スマホで指を置いたままドラッグしているのに
反応しなくなる不具合の原因だった）。ユーザー操作起点の`renderScreen()`直接呼び出し
（タスク追加・削除・タブ切り替え等）はこのガードの対象外で、従来通り即時反映される。

## 汎用UIインタラクションモジュール

### `js/drag.js`（並び替え）

`attachDragSort(listContainer, getTaskById, rowSelector, computeExtra)` という汎用APIで、
今日タブのタスクリストとプロジェクト内のサブタスクリストの両方に使い回している。

- タッチ: 300ms長押しで開始（120ms経過で行に `.press-hold` を付けて「掴めそう」を視覚的に伝える）。
  長押し待ち中に横優勢の動きが10px以上あればキャンセルして
  `swipe.js`のスワイプ削除に譲るが、縦優勢・斜め方向の揺れではキャンセルしない
  （指の自然な手ぶれで縦ドラッグが始まらなくなる不具合の対策）。
  マウス: 縦方向の移動があれば即開始（横移動はスワイプ削除に譲る）。
- 並び替えモード: `attachDragSort` の第5引数 `handleSelector`（今日タブとカレンダータブの日付詳細では `.drag-handle`）を渡すと、
  そのハンドル上でのみ長押しなしで即ドラッグを開始する。ハンドルだけ `touch-action: none` にして
  縦スクロールと競合させない。`state.reorderMode` が真のときだけ `app.js` が渡し、同時に
  `attachSwipeToDelete` はattachしない。ハンドルは常時描画し、CSS（`.reorder-mode .drag-handle`）で出し分ける。
- ドラッグ確定時、隣接する2行の `order` の中間値を新しい `order` として計算し、Firestoreへ
  `updateTask(id, { order: newOrder, ...extraChanges })` する。
- `computeExtra(prevRow, nextRow)` はオプションのコールバックで、`order`以外に更新したい
  フィールドを返せる。今日タブでは「今日中」⇔「+α」セクションをまたいだ移動時に、
  隣接行の `data-priority` 属性から `priority` フィールドを継承させるために使っている。
- +αセクションが空のときもドロップ先として機能させるため、`data-task-id`を持たない
  透明な「ドロップ受け皿」行（`.task-row.extra-drop-zone`）を配置し、境界判定に含めている
  （`timeline.js`参照）。
- プロジェクトタブでも展開中のサブタスクリストに適用される。並び順の描画は
  `state.tasks`をプロジェクトIDでフィルタしただけでは`order`順にならない
  （Firestoreのクエリ自体は`createdAt desc`のため）ので、描画前に`taskSortKey`
  （[js/timeline.js](../js/timeline.js)、`order`優先・無ければ`createdAt`）でソートしてから
  表示する必要がある（怠ると並び替え直後に表示が巻き戻る）。
- `isDragActive()` をエクスポートしており、進行中のジェスチャー数（長押し待ち含む）が
  0より大きい間はtrueを返す。`app.js`の`requestRender()`から参照される。

### `js/swipe.js`（左スワイプ削除）

`attachSwipeToDelete(container, { rowSelector, getId, onDelete, foregroundSelector })` という
汎用APIで、今日タブのタスク行とプロジェクトカードの両方に使い回している。

- 横方向優勢のジェスチャーのみ反応し、縦スワイプ（スクロールや`drag.js`の並び替え）とは
  競合しないよう方向判定している。
- `onDelete`コールバックの中身は呼び出し側の裁量。プロジェクト削除では、直接削除せず
  確認モーダル（`confirmDeleteProject`、[js/app.js](../js/app.js)）を挟むようにしている。
- `isSwipeActive()` をエクスポートしており、`drag.js`の`isDragActive()`と同じ考え方で
  ジェスチャー進行中を`app.js`の`requestRender()`に伝える。

## 認証フローの分岐（`js/auth.js`）

| 環境 | 方式 | 理由 |
|---|---|---|
| デスクトップ版（Electron） | システムブラウザでOAuth → `signInWithCredential` | 埋め込みブラウザのOAuthをGoogleが弾くため。`window.desktopAuth.googleOAuth()`経由でトークンを受け取る。ログイン画面には従来通りの自前スタイルの`#login-btn`を表示する |
| それ以外全て（PC/モバイル問わず通常のブラウザタブ、ホーム画面PWA） | Google Identity Services (GIS) の「Googleでログイン」ボタン（`renderGoogleSignInButton`）→ 取得したIDトークンで`signInWithCredential` | `signInWithPopup`/`signInWithRedirect`はどちらもFirebase Authが内部で使うauthDomain上の中継iframe・別ウィンドウとのpostMessage通信に依存するが、Safari 16.1+ 等のサードパーティストレージ制限によりこの中継が壊れ、ログイン後`auth/internal-error`になって延々ログイン画面に戻るループが起きる不具合があった（popup/redirectいずれも再現、アカウントを変えても再現、Google Cloud側のOAuthクライアント設定は正常なことを確認済み）。GISのボタンはFirebaseの中継iframeを使わずGoogle純正のUIから直接IDトークンを発行するため、この問題を受けない（[Firebase公式ドキュメントのOption 2](https://firebase.google.com/docs/auth/web/redirect-best-practices)）。ボタンは`index.html`の`#google-signin-btn`に描画され、GISスクリプト(`<script src="https://accounts.google.com/gsi/client">`)の読み込み待ちが必要なためポーリングで初期化する |

## Googleカレンダー連携の認可フロー（`js/calendar-sync.js`）

Firebase Authとは完全に別の認可フロー。Google Identity Services (GIS) の
`initTokenClient` でOAuthトークンクライアントを作り、`calendar.readonly` スコープの
アクセストークンをブラウザ上で直接取得・保持する（サーバーを経由しない）。

- トークンの有効期限は約1時間。`getToken()`が期限切れを検知したら`interactive: false`で
  サイレント再取得を試みる。401が返ってきた場合も1回だけサイレント再取得してリトライする。
- 連携状態（`isConnected()`）は `localStorage` の1フラグのみで管理し、実際のアクセストークンは
  メモリ上（モジュールスコープの変数）にしか保持しない。リロード後はサイレント取得で復元する。
- **デスクトップ版（Electron）はGISのポップアップ方式を使わない**: `desktop/main.js`の
  `setWindowOpenHandler`が`window.open`を無条件に外部ブラウザへ逃がす実装のため、GISの
  OAuthポップアップがElectron側の`window.opener`を失い、postMessageによるトークン中継が
  切れて`accounts.google.com/gsi/transform`で固まる（連携が完了しない）。そのため
  `window.desktopAuth?.googleCalendarOAuth`の有無で分岐し、ログイン（`js/auth.js`）と同じ
  システムブラウザ + PKCE + ループバック方式（`desktop/main.js`の`googleCalendarOAuth()`）に
  切り替える。初回連携時に`access_type=offline`でリフレッシュトークンを取得し、
  Electronの`userData`フォルダ（`calendar-token.json`、Git管理外）に保存することで、
  以後のサイレント更新（`refreshCalendarToken()`）はブラウザを開かずIPC経由のトークン
  エンドポイント呼び出しだけで完結する。

## 天気連携の認可フロー（`js/weather-sync.js`）

Google Calendar連携ともFirebase Authとも別の仕組み。OAuthを使わず、ブラウザ標準の
Geolocation APIで取得した現在地の緯度経度だけを`localStorage`に保存し、APIキー不要の
Open-Meteo APIに直接リクエストする（サーバーを経由しない・アクセストークンの概念も無い）。
連携状態（`isConnected()`）も`localStorage`の1フラグのみで管理する点はカレンダー連携と同様。

## 着せ替えテーマ（`js/themes.js`）

- テーマは `THEMES`（`default` と、デザイン刷新案の4案 `sumi`=墨 / `kami`=紙 / `budou`=葡萄 / `cream`=クリーム）。
  色はJSに持たず、`css/style.css` の `html[data-theme="<id>"]` ブロックで `:root` の変数を上書きする。
  `default` のときは `data-theme` 属性自体を付けない（テーマ導入前とまったく同じ表示にするため）。
- UIの色はすべて `:root` 変数経由（直書きしない）。透明度違いは `rgba(var(--text-rgb), α)` のように
  `--*-rgb` で書く。プロジェクト色・場所色・カレンダー予定色はデータの色なのでテーマで変えない。
- 選択は Firestore の `users/{uid}/settings/appearance`（`themeId`）が真実源。`app.js` が
  `subscribeToAppearance` で購読し、`resolveThemeId`（未知のID・対象外ユーザーは `default`）を
  通して `applyTheme` する。`allowedUids` を持つテーマは、そのUIDのユーザーにしか出さない。
- 刷新案テーマは色だけでなく形（行の枠・チェック円・ナビの形・フォント・見出しの文言）も変える。
  描画関数は `isRedesignTheme()` のとき `rd` 版（`renderTodayTimelineRd` / `renderWeekViewRd` /
  `renderProjectCardRd` など）に分岐し、**default の描画コードは通さない**（既存ユーザーの見た目を変えないため）。
  `rd` 版もクラス名・`data-*` 属性・DOMの入れ子は既存版と同じにしている（drag.js / swipe.js / クリック処理が依存）。
  色は要素に `--pc`（`themedColor()` でテーマの背景に合わせて明度・彩度を補正したプロジェクト色）だけを渡し、
  見た目は `css/style.css` 末尾の `html[data-theme] …` ブロックで決める。テーマ変更時は `requestRender()` で描き直す。
- 刷新案テーマ用のフォント（Geist / Shippori Mincho / Zen Maru Gothic）は、テーマ適用時にだけ `<link>` を差し込んで読む
  （default のユーザーには余計な読み込みをさせない）。
- **画像スロット**（`THEMES[id].slots`。現在はクリームの `bg` / `empty` / `done` / `header`）:
  画像は第三者の著作物になりうるので、Firestore・Storage・リポジトリには置かず、その端末の IndexedDB
  （DB名 `buto-do-theme`、キー `${uid}:${themeId}:${slotId}`、値は canvas で縮小した Blob。長辺 bg 1600px /
  他 512px、JPEG以外はPNGで透過を保持）にだけ保存する（[js/theme-images.js](../js/theme-images.js)）。
  `app.js` の `refreshThemeImages()` がテーマ適用時に読み、object URL を `state.themeImages` に保持して
  （再描画のたびに作り直さない。差し替え時は `revokeObjectURL`）、`#app-root` に `has-theme-<slot>` クラスと
  `--theme-<slot>-image` 変数を付ける。表示はCSSだけで行うので `innerHTML` の再描画とは独立している
  （`empty` は `.empty-state::before`、`header` はロゴを隠して丸アイコン、`bg` は半透明の層を重ねた背景）。
  `done` だけは完了時に `popDoneImage()` が画像要素を出して1.5秒で消す。スロットを持たないテーマでは何も読まない。
  object URL を CSS の背景に使うため、CSP の `img-src` に `blob:` を許可している。
- **着せ替えシート**（`openThemeSheet` / `renderThemeSheet`）: テーマを選ぶと `saveThemeId` で保存するだけで、
  適用は他の画面と同じく `subscribeToAppearance` の通知に任せる（ローカル書き込みでも即座に通知が来る）。
  開いている間にテーマ・画像が変わったら中身を描き直す（2回目以降はスライドインを再生しない）。
- 起動時のちらつき防止: `applyTheme` が最後のテーマIDを `localStorage`（`buto-do-theme`）にも保存し、
  `index.html` の `<head>` で同期読み込みする `js/theme-boot.js` が描画前に `data-theme` と
  `<meta name="theme-color">` を当てる。CSPでインラインscriptを許可していないので外部ファイル。
  stylesheet の後に置いているのは、CSS適用済みの `--bg` を読んでステータスバー色を合わせるため。

## らいと（AI秘書）の受け口（`tools/raito-intake/`）

Sparkプランのまま外部からタスクを登録するため、Cloud Functions は使わず、呼び出し側で動くNodeスクリプトにしている
（Functions は Blaze プランが必要）。サーバー側の検証は Firestore ルールが担う。

1. らいと専用の Firebase Auth ユーザー（メール/パスワード）で `signInWithPassword`（Identity Toolkit REST）。
   このパスワードが受け口の共有シークレット。
2. 持ち主の `projects` を読み、プロジェクト名を `projectId` に解決（アプリの `findProjectByName` と同じ照合）。
3. `sourceId` があれば `src_<sha256>` のIDで単体 GET し、あればスキップ。
4. `documents:commit` で `currentDocument.exists=false` を付けて作成し、`createdAt`/`updatedAt` は
   `REQUEST_TIME` 変換で入れる（クライアントの `serverTimestamp()` 相当）。

`firestore.rules` では、らいとのUIDと持ち主のUIDを直書きしたうえで、ドキュメントのキーと型を `addTask` の形に縛っている。
`projectId` は実在チェックもする。許しているのはタスクの create と src_ID の get、projects の read だけ。
アプリ本体のコードには手を入れていない。

## デプロイ・配信

- **Firebase Hosting**を使用（GitHub Pagesは`authDomain`が別ドメインになりiOSのITPで
  ログインループが発生するため不採用。詳細は[README.md](../README.md)）。
- **配信対象**: `firebase.json` は `"public": "."`（プロジェクトフォルダ全体）なので、`ignore` で
  アプリ本体（`index.html`・`manifest.json`・`sw.js`・`css/`・`js/`・`icons/`）以外を除外している。
  ルート直下の画像・zip・動画・Markdown などは拡張子で、`docs/`・`desktop/`・`tools/`・プロモ動画素材は
  フォルダごと除外。
- **Service Worker**（[sw.js](../sw.js)）: `index.html`はnavigateリクエスト時にネットワーク優先
  ＋オフライン時のみキャッシュフォールバック。JS/CSSもネットワーク優先（開発中の変更を
  即時反映するため）でキャッシュはあくまでフォールバック用途。
- **デスクトップ版**（[desktop/](../desktop/)）はElectronラッパーで本番URLをそのまま読み込む
  別配布物。Webアプリ本体のコード変更は`firebase deploy`一発で両方に反映される。
