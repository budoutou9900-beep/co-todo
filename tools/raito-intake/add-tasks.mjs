#!/usr/bin/env node
// Buto-do タスク受け口（らいと用）。依存パッケージなし、Node 18+ で動く。
//
// Sparkプランのまま（Cloud Functions なし）で外部からタスクを登録するため、サーバーではなく
// 呼び出し側で動くスクリプトにしている。らいと専用の Firebase Auth ユーザー（メール/パスワード）で
// ログインし、Firestore REST API で持ち主の users/{uid}/tasks に書き込む。
// 書ける範囲は firestore.rules の isRaito / isValidRaitoTask で「タスクの新規作成だけ」に絞ってある。
//
// 使い方:
//   node tools/raito-intake/add-tasks.mjs tasks.json      # ファイルから
//   cat tasks.json | node tools/raito-intake/add-tasks.mjs  # 標準入力から
//   --dry-run を付けると書き込まずに結果だけ返す
//
// 入力: { "tasks": [ { "title", "date"?, "project"?, "priority"?, "sourceId"? } ] }
// 出力: 標準出力にJSON（README.md 参照）。終了コード 0=成功 / 1=認証・入力エラー / 2=一部失敗
//
// 必要な環境変数（値はログに出さない）:
//   BUTODO_RAITO_EMAIL     らいと専用ユーザーのメールアドレス
//   BUTODO_RAITO_PASSWORD  そのパスワード（＝受け口の共有シークレット）
//   BUTODO_OWNER_UID       書き込み先（持ち主）の uid
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";

// Webアプリ用の公開値（js/firebase-config.js と同じ。秘密ではない）
const API_KEY = process.env.BUTODO_API_KEY || "AIzaSyBjT81eGVLFWWlgovF-QfjOPJ19uWvFKOw";
const PROJECT_ID = "co-todo-5660c";
const DOCS = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

// 既存の取り込みリンク（app.js の IMPORT_MAX_*）と同じ上限
const MAX_TASKS = 100;
const MAX_TITLE = 200;
const MAX_SOURCE_ID = 200;

// fetch 直後に process.exit() すると Windows の Node が libuv のアサーションで落ちる
// （fetch の keep-alive 接続が閉じきっていないため）。exitCode を立てて自然終了させる。
class Done extends Error {}
function out(result, code) {
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = code;
  throw new Done();
}

function readInput() {
  const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const text = readFileSync(file ?? 0, "utf8");
  return JSON.parse(text.replace(/^﻿/, ""));
}

// 文字数はサロゲートペアを1文字と数える（app.js の Array.from(...).slice と同じ）
const charLen = (s) => Array.from(s).length;

// Node の fetch は通信エラーを「fetch failed」とだけ言うので、接続先と cause（ENOTFOUND 等）を付け足す。
// URL には API キー（公開値）しか載らず、パスワードやトークンは含まれない
async function fetchWithCause(label, url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    const c = e.cause;
    const detail = c ? [c.code, c.message].filter(Boolean).join(" ") : e.message;
    throw new Error(`${label}への接続に失敗: ${detail}`);
  }
}

async function signIn(email, password) {
  const res = await fetchWithCause(
    "ログイン（identitytoolkit.googleapis.com）",
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const body = await res.json().catch(() => ({}));
  // 失敗理由のコード（INVALID_LOGIN_CREDENTIALS / OPERATION_NOT_ALLOWED / USER_DISABLED 等）は
  // 秘密ではないので返す。原因の切り分けに要る
  if (!res.ok) return { error: body.error?.message ?? `HTTP ${res.status}` };
  return { token: body.idToken };
}

const SIGN_IN_HINTS = {
  INVALID_LOGIN_CREDENTIALS: "メールアドレスかパスワードが違います",
  INVALID_PASSWORD: "パスワードが違います",
  EMAIL_NOT_FOUND: "そのメールアドレスのユーザーがいません",
  INVALID_EMAIL: "メールアドレスの形式が不正です",
  OPERATION_NOT_ALLOWED: "メール/パスワード認証が有効になっていません",
  USER_DISABLED: "らいとユーザーが無効化されています",
};

async function api(token, path, init = {}) {
  return fetchWithCause("Firestore（firestore.googleapis.com）", `${DOCS}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
  });
}

async function apiError(res) {
  try {
    const body = await res.json();
    return `${res.status} ${body.error?.status ?? ""} ${body.error?.message ?? ""}`.trim();
  } catch {
    return `${res.status}`;
  }
}

async function listProjects(token, ownerUid) {
  const projects = [];
  let pageToken = "";
  do {
    const q = `?pageSize=300&mask.fieldPaths=title${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const res = await api(token, `/users/${ownerUid}/projects${q}`);
    if (!res.ok) throw new Error(`プロジェクト一覧の取得に失敗: ${await apiError(res)}`);
    const body = await res.json();
    for (const d of body.documents ?? []) {
      const title = d.fields?.title?.stringValue;
      if (typeof title === "string") projects.push({ id: d.name.split("/").pop(), title });
    }
    pageToken = body.nextPageToken ?? "";
  } while (pageToken);
  return projects;
}

// app.js の findProjectByName と同じく、大文字小文字を無視した完全一致。
// 既存の取り込みリンクは見つからない名前のプロジェクトを新規作成するが、受け口では作らず null にする。
function findProjectByName(projects, name) {
  return projects.find((p) => p.title.trim().toLowerCase() === name.trim().toLowerCase()) ?? null;
}

// sourceId を決め打ちのドキュメントIDにして重複を防ぐ（同じ sourceId → 同じID）。
// Firestore のID制約（"/" 不可など）を避けるためハッシュにする。
const docIdForSource = (sourceId) =>
  "src_" + createHash("sha256").update(sourceId, "utf8").digest("hex").slice(0, 40);

// Firestore の自動IDと同じ20文字の英数字
function randomDocId() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(randomBytes(20), (b) => chars[b % chars.length]).join("");
}

function validate(t) {
  if (!t || typeof t !== "object") return { error: "タスクがオブジェクトではありません" };
  const title = typeof t.title === "string" ? t.title.trim() : "";
  if (!title) return { error: "title が空です" };
  if (charLen(title) > MAX_TITLE) return { error: `title が${MAX_TITLE}文字を超えています` };
  if (t.date != null && !(typeof t.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t.date))) {
    return { error: "date は YYYY-MM-DD 形式で指定してください" };
  }
  if (t.priority != null && t.priority !== "today" && t.priority !== "extra") {
    return { error: 'priority は "today" か "extra" です' };
  }
  if (t.project != null && typeof t.project !== "string") return { error: "project は文字列です" };
  if (t.sourceId != null) {
    if (typeof t.sourceId !== "string" || !t.sourceId) return { error: "sourceId は空でない文字列です" };
    if (charLen(t.sourceId) > MAX_SOURCE_ID) return { error: `sourceId が${MAX_SOURCE_ID}文字を超えています` };
  }
  return {
    task: {
      title,
      date: t.date ?? null,
      project: t.project?.trim() || "",
      priority: t.priority === "extra" ? "extra" : "today",
      sourceId: t.sourceId ?? null,
    },
  };
}

// db.js の addTask と同じ形: { title, date, projectId, priority, done: false, order, createdAt, updatedAt }
// createdAt / updatedAt は serverTimestamp() 相当のサーバー変換で入れる
async function createTask(token, ownerUid, docId, task, projectId, order) {
  const fields = {
    title: { stringValue: task.title },
    date: task.date ? { stringValue: task.date } : { nullValue: null },
    projectId: projectId ? { stringValue: projectId } : { nullValue: null },
    priority: { stringValue: task.priority },
    done: { booleanValue: false },
    order: { integerValue: String(order) },
  };
  if (task.sourceId) fields.sourceId = { stringValue: task.sourceId };
  const res = await api(token, ":commit", {
    method: "POST",
    body: JSON.stringify({
      writes: [
        {
          update: { name: `projects/${PROJECT_ID}/databases/(default)/documents/users/${ownerUid}/tasks/${docId}`, fields },
          currentDocument: { exists: false },
          updateTransforms: [
            { fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" },
            { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
          ],
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`登録に失敗: ${await apiError(res)}`);
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const { BUTODO_RAITO_EMAIL: email, BUTODO_RAITO_PASSWORD: password, BUTODO_OWNER_UID: ownerUid } = process.env;
  if (!email || !password || !ownerUid) {
    out({ ok: false, status: 401, error: "BUTODO_RAITO_EMAIL / BUTODO_RAITO_PASSWORD / BUTODO_OWNER_UID が未設定です" }, 1);
  }

  let input;
  try {
    input = readInput();
  } catch {
    out({ ok: false, status: 400, error: "入力がJSONとして読めません" }, 1);
  }
  const tasks = input?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) out({ ok: false, status: 400, error: "tasks が空か配列ではありません" }, 1);
  if (tasks.length > MAX_TASKS) out({ ok: false, status: 400, error: `tasks は一度に${MAX_TASKS}件までです` }, 1);

  const signInResult = await signIn(email, password);
  if (!signInResult.token) {
    const code = signInResult.error.split(/[\s:]/)[0];
    const hint = SIGN_IN_HINTS[code] ?? "原因不明";
    out({ ok: false, status: 401, error: `認証に失敗しました（${hint}）`, code: signInResult.error }, 1);
  }
  const token = signInResult.token;

  let projects;
  try {
    projects = await listProjects(token, ownerUid);
  } catch (e) {
    // らいとのUIDがルールに登録されていない・持ち主UIDが違う場合もここに来る
    out({ ok: false, status: 403, error: e.message }, 1);
  }

  const results = [];
  const now = Date.now();
  for (const [index, raw] of tasks.entries()) {
    const { task, error } = validate(raw);
    if (error) {
      results.push({ index, title: raw?.title ?? null, status: "error", error });
      continue;
    }
    const r = { index, title: task.title };
    try {
      let projectId = null;
      if (task.project) {
        projectId = findProjectByName(projects, task.project)?.id ?? null;
        if (!projectId) r.warning = `プロジェクト「${task.project}」が見つからないため projectId: null で登録しました`;
      }
      const docId = task.sourceId ? docIdForSource(task.sourceId) : randomDocId();
      if (task.sourceId) {
        const res = await api(token, `/users/${ownerUid}/tasks/${docId}?mask.fieldPaths=title`);
        if (res.ok) {
          results.push({ index, title: task.title, status: "skipped", reason: "同じ sourceId のタスクが既にあります", id: docId });
          continue;
        }
        if (res.status !== 404) throw new Error(`重複チェックに失敗: ${await apiError(res)}`);
      }
      // 既存の一括追加（addBulkTasks）と同じく、入力順に並ぶよう now + i
      if (!dryRun) await createTask(token, ownerUid, docId, task, projectId, now + index);
      results.push({ ...r, status: dryRun ? "would_add" : "added", id: docId, projectId });
    } catch (e) {
      results.push({ ...r, status: "error", error: e.message });
    }
  }

  const count = (s) => results.filter((r) => r.status === s).length;
  const errors = results.filter((r) => r.status === "error").map(({ index, title, error }) => ({ index, title, error }));
  out(
    {
      ok: errors.length === 0,
      dryRun,
      added: count(dryRun ? "would_add" : "added"),
      skipped: count("skipped"),
      errors,
      results,
    },
    errors.length ? 2 : 0
  );
}

main().catch((e) => {
  if (e instanceof Done) return;
  try {
    out({ ok: false, status: 500, error: e.message }, 1);
  } catch {}
});
