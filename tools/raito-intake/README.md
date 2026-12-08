# らいと用タスク受け口（raito-intake）

AI秘書「らいと」が、タップなしで Buto-do にタスクを直接登録するためのスクリプト。
Spark（無料）プランのまま動かすため、Cloud Functions は使わない。呼び出し側で
[add-tasks.mjs](add-tasks.mjs) を実行すると、らいと専用の Firebase Auth ユーザーでログインし、
Firestore REST API で持ち主の `users/{uid}/tasks` に書き込む。

らいとに許しているのは「持ち主のタスクの新規作成」と「プロジェクト名の読み取り」だけ。
[firestore.rules](../../firestore.rules) の `isRaito` / `isValidRaitoTask` で制限している。
既存タスクの更新・削除、タスク一覧の読み取りはできない。

このフォルダは Hosting の配信対象外（`firebase.json` の `ignore` に `tools/**` を入れている）。

## 初回セットアップ（1回だけ）

1. **メール/パスワード認証を有効にする**: Firebase コンソール → Authentication →
   ログイン方法 →「メール/パスワード」を有効化する（「メールリンク」は不要）。
   アプリのログイン画面は Google ログインのままで、家族の見た目は変わらない。
2. **らいと専用ユーザーを作る**: Authentication → ユーザー →「ユーザーを追加」。
   メールアドレスは実在しなくてよい（例: `raito@butodo.invalid`）。パスワードは長いランダム文字列にする。
   これが受け口の共有シークレットになる。
3. **UIDを2つ控える**: 同じユーザー一覧の「ユーザー UID」列から
   - 持ち主（自分の Google アカウント）の UID
   - 2 で作ったらいとの UID
4. **ルールにUIDを入れてデプロイ**: [firestore.rules](../../firestore.rules) の `isRaito` にある2つのUID（設定済み。らいとユーザーを作り直したら差し替える）を確認して、次を実行する。

   ```powershell
   firebase deploy --only firestore:rules
   ```

5. **環境変数を設定する**（らいとを実行する環境に設定。ユーザー環境変数なら一度設定すれば残る）。

   ```powershell
   [Environment]::SetEnvironmentVariable("BUTODO_RAITO_EMAIL", "raito@butodo.invalid", "User")
   ```
   ```powershell
   [Environment]::SetEnvironmentVariable("BUTODO_RAITO_PASSWORD", "<2で決めたパスワード>", "User")
   ```
   ```powershell
   [Environment]::SetEnvironmentVariable("BUTODO_OWNER_UID", "<持ち主のUID>", "User")
   ```

   設定後は新しいターミナルを開き直す。パスワードを変えたいときは、コンソールでらいとユーザーの
   パスワードを再設定してから、`BUTODO_RAITO_PASSWORD` を更新する。
   受け口を止めたいときは、コンソールでらいとユーザーを「無効化」すればすぐ止まる。

## 呼び出し方

```powershell
node tools/raito-intake/add-tasks.mjs tasks.json
```

標準入力からも渡せる。`--dry-run` を付けると、書き込まずに結果だけ返す（認証・プロジェクト解決・重複判定まで実行する）。

### リクエスト

```json
{
  "tasks": [
    {
      "title": "見積書を送る",
      "date": "2026-11-21",
      "project": "Buto-do",
      "priority": "today",
      "sourceId": "raito-2026-11-21-mail-123"
    }
  ]
}
```

| キー | 必須 | 説明 |
|---|---|---|
| `title` | ○ | 前後の空白は除去。1〜200文字 |
| `date` | | `YYYY-MM-DD`。省略/`null` で日付なし。形式違いはそのタスクだけエラー |
| `project` | | プロジェクト名。アプリと同じく前後の空白と大文字小文字を無視した完全一致で `projectId` に解決する。見つからなければ `projectId: null` で登録し、`warning` を返す（取り込みリンクと違い、プロジェクトの新規作成はしない） |
| `priority` | | `"today"`（既定）か `"extra"`（＋α）。それ以外の値はエラー |
| `sourceId` | | 重複防止用のID（200文字まで）。同じ `sourceId` のタスクが既にあればスキップする。アプリでそのタスクを削除したあとに同じ `sourceId` を送ると、もう一度登録される |

一度に送れるのは100件まで。

### レスポンス（標準出力のJSON）

```json
{
  "ok": true,
  "dryRun": false,
  "added": 1,
  "skipped": 1,
  "errors": [],
  "results": [
    { "index": 0, "title": "見積書を送る", "status": "added", "id": "src_…", "projectId": "abc123" },
    { "index": 1, "title": "請求書を確認", "status": "skipped", "reason": "同じ sourceId のタスクが既にあります", "id": "src_…" },
    { "index": 2, "title": "買い物", "status": "added", "id": "…", "projectId": null,
      "warning": "プロジェクト「私用」が見つからないため projectId: null で登録しました" }
  ]
}
```

全体が失敗したときは `{ "ok": false, "status": 401, "error": "…" }` の形になる
（`status`: 401 = 認証失敗・環境変数なし、403 = ルールにUIDが入っていない／持ち主のUIDが違う、400 = 入力不正）。

| 終了コード | 意味 |
|---|---|
| 0 | 全件成功（スキップ含む） |
| 1 | 認証・入力エラーなどで何も登録していない |
| 2 | 一部のタスクがエラー（`errors` に理由） |

パスワードやトークンはログにも出力にも出さない。

## 登録されるドキュメント

[js/db.js](../../js/db.js) の `addTask` と同じ形にしている。違いは `sourceId` が入ることだけで、アプリはこのフィールドを読まない。

```
{ title, date, projectId, priority, done: false, order: Date.now()+i,
  createdAt: サーバー時刻, updatedAt: サーバー時刻, sourceId? }
```

ドキュメントIDは、`sourceId` があれば `src_` + sha256(sourceId) の先頭40桁、無ければ20文字のランダム英数字。

## 動作確認

```powershell
node tools/raito-intake/add-tasks.mjs tools/raito-intake/test-task.json
```

- `added: 1` と、プロジェクトが見つからない旨の `warning` が返る
- アプリの今日タブに「テスト：らいと受け口の動作確認（消してOK）」が出る（日付は `test-task.json` の `date`）
- もう一度実行すると `skipped: 1` になる（重複防止の確認）
- 確認が終わったら、アプリでテストタスクを左スワイプして削除する
