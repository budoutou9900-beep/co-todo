import { watchAuth, signOutUser, renderGoogleSignInButton, signInDesktop } from "./auth.js";
import { subscribeToTasks, subscribeToProjects, subscribeToAppearance, saveThemeId, addTask, updateTask, addProject, updateProject, deleteTask, deleteProject } from "./db.js";
import { completeTask } from "./tasks.js";
import { THEMES, resolveThemeId, applyTheme, availableThemes, isRedesignTheme, themedColor } from "./themes.js";
import { loadSlotImages, saveSlotImage, deleteSlotImage } from "./theme-images.js";
import { renderWeekView, renderMonthCalendar } from "./calendar.js";
import { renderTodayTimeline, taskSortKey, repeatToLabel } from "./timeline.js";
import { attachDragSort, detachDragSort, isDragActive } from "./drag.js";
import { attachSwipeToDelete, detachAllSwipe, isSwipeActive } from "./swipe.js";
import { isConnected, connectCalendar, disconnectCalendar, fetchEvents, fetchEventsRange, getLastFetchInfo } from "./calendar-sync.js";
import {
  isConnected as isWeatherConnected,
  connectWeather,
  disconnectWeather,
  fetchDailyForecast,
  RAIN_THRESHOLD,
} from "./weather-sync.js";
import { hexToRgb, todayStr, toDateStr, formatHeaderDate, addDays, addMonths, escapeHtml, isLongTermProject } from "./utils.js";

// iOS PWAでキーボードを閉じたあと、100dvhが古い（小さい）高さのまま残り、画面下に空白ができることがある。
// ホーム画面から起動したPWA（standalone）かつ縦向きのときだけ、高さを screen の値で固定する。
// キーボードの開閉には追従させない（visualViewportで追従する方式は過去に不具合が出て戻した）
function applyStandaloneHeight() {
  const standalone = window.navigator.standalone || window.matchMedia("(display-mode: standalone)").matches;
  const portrait = window.innerHeight > window.innerWidth;
  const root = document.documentElement;
  if (standalone && portrait) {
    root.style.setProperty("--app-height", Math.max(screen.width, screen.height) + "px");
    root.classList.add("fixed-app-height");
  } else {
    root.classList.remove("fixed-app-height");
  }
}
applyStandaloneHeight();
window.addEventListener("orientationchange", () => setTimeout(applyStandaloneHeight, 300));
window.addEventListener("pageshow", applyStandaloneHeight);
document.addEventListener("focusout", (e) => {
  if (!/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
  // キーボードが閉じたあとにページ自体のスクロールが残るのも戻す
  setTimeout(() => {
    if (!/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) window.scrollTo(0, 0);
  }, 120);
});

const state = {
  user: null,
  tasks: [],
  projects: [],
  view: "today",
  selectedDate: todayStr(),
  projectTab: "short",
  sheet: { open: false, editingId: null, draft: null },
  toastMsg: null,
  unsubTasks: null,
  unsubProjects: null,
  unsubAppearance: null,
  themeId: "default", // 着せ替えテーマ（js/themes.js）。Firestoreの settings/appearance が真実源
  // 画像スロットの object URL（{ bg: "blob:…" }）。innerHTML の再描画のたびに作り直さないよう state に持つ
  themeImages: {},
  calendarConnected: isConnected(),
  calendarEvents: [],
  calendarDate: null,
  weatherConnected: isWeatherConnected(),
  weatherByDate: {}, // { "YYYY-MM-DD": { precipProb, code } }
  doneCollapsed: true,
  // 今週タブの月カレンダー
  weekCalAnchor: todayStr(), // 表示中の月の基準日
  weekCalEventsByDate: {}, // { "YYYY-MM-DD": [ev,...] }
  weekCalLoadedMonth: null, // 取得済みの月キー "YYYY-MM"
  weekDetailDate: null, // 今週タブ内で選択中の日付詳細（月カレンダーの日付タップで設定）
  reorderMode: false, // 今日タブの並び替えモード（ハンドルで即ドラッグ。保存はしない）
};

const PROJECT_COLORS = [
  "#9580ff", "#5b8aff", "#4ecf8a", "#d4a558", "#ff7c5c",
  "#ff5c9e", "#5cd6ff", "#c5e05c", "#e0985c", "#8a5cff",
  "#5cffcf", "#ff5c5c", "#ffd166", "#7ed957", "#42a5f5",
  "#7986cb", "#e066ff", "#ff85a2", "#26c6da", "#a0785a",
];

// パレットからランダムに1色選ぶ。色かぶりを避けるため、他のプロジェクトが使っていない色を優先し、
// 全色使用済みなら今の色以外から選ぶ。extraUsed は同じ処理内でまだ反映前の作成分を渡す用
function pickProjectColor(currentColor = null, extraUsed = []) {
  const used = new Set([...state.projects.map((p) => p.color), ...extraUsed]);
  const others = PROJECT_COLORS.filter((c) => c !== currentColor);
  const unused = others.filter((c) => !used.has(c));
  const pool = unused.length ? unused : others;
  return pool[Math.floor(Math.random() * pool.length)];
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

let toastTimer = null;
function flash(msg) {
  state.toastMsg = msg;
  renderToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toastMsg = null;
    renderToast();
  }, 1600);
}

function renderToast() {
  const c = $("#toast-container");
  c.innerHTML = state.toastMsg ? `<div class="toast">${escapeHtml(state.toastMsg)}</div>` : "";
}

// ---------- auth ----------
watchAuth(async (user) => {
  state.user = user;
  if (user) {
    $("#login-screen").style.display = "none";
    $("#app-screen").style.display = "flex";
    startSubscriptions();
    if (state.calendarConnected) waitForGisThenRefresh();
    if (state.weatherConnected) refreshWeather();
  } else {
    $("#login-screen").style.display = "flex";
    $("#app-screen").style.display = "none";
    if (state.unsubTasks) state.unsubTasks();
    if (state.unsubProjects) state.unsubProjects();
    if (state.unsubAppearance) state.unsubAppearance();
    // 前のユーザーの画像をログイン画面に残さない（uid が無いので空で読み直される＝解除）
    refreshThemeImages();
    closeThemeSheet();
    projectsSnapshotReceived = false;
  }
});

function showLoginError(e) {
  const el = $("#login-error");
  if (el) el.textContent = `ログインエラー: ${e.code || ""} ${e.message || e}`;
}

// デスクトップ版（Electronラッパー）ではシステムブラウザでのOAuthに固定のボタンを使い、
// それ以外（モバイル/デスクトップのブラウザ）ではGoogle純正の「Googleでログイン」
// ボタンをGISで描画する（詳細は js/auth.js のコメント参照）。
if (window.desktopAuth?.googleOAuth) {
  const btn = $("#login-btn");
  btn.style.display = "flex";
  btn.addEventListener("click", () => signInDesktop().catch(showLoginError));
} else {
  renderGoogleSignInButton($("#google-signin-btn"), showLoginError);
}

$("#signout-btn").addEventListener("click", () => signOutUser());

// ---------- 着せ替えの画像スロット ----------
// 画像は IndexedDB（js/theme-images.js）から読み、object URL を #app-root の CSS変数に渡す。
// 表示は CSS（#app-root.has-theme-<slot>）に任せるので、innerHTML の再描画とは独立している。
// スロットを持たないテーマ（default など）では何も読まず、何も表示しない。
const DISPLAY_SLOTS = ["bg", "empty", "header"]; // done は完了時の演出なので CSS変数を使わない
async function refreshThemeImages() {
  const themeId = state.themeId;
  const uid = state.user?.uid;
  const slots = THEMES[themeId]?.slots || [];
  if (!slots.length && !Object.keys(state.themeImages).length) return;
  const blobs = slots.length && uid ? await loadSlotImages(uid, themeId, slots) : {};
  // 読み込み中にテーマが切り替わっていたら捨てる
  if (themeId !== state.themeId) return;
  Object.values(state.themeImages).forEach((url) => URL.revokeObjectURL(url));
  state.themeImages = Object.fromEntries(Object.entries(blobs).map(([slot, blob]) => [slot, URL.createObjectURL(blob)]));
  const root = $("#app-root");
  for (const slot of DISPLAY_SLOTS) {
    const url = state.themeImages[slot];
    root.classList.toggle(`has-theme-${slot}`, !!url);
    if (url) root.style.setProperty(`--theme-${slot}-image`, `url("${url}")`);
    else root.style.removeProperty(`--theme-${slot}-image`);
  }
}

// タスク完了時、done スロットの画像を画面下から小さく出して1.5秒ほどで消す
function popDoneImage() {
  const url = state.themeImages.done;
  if (!url) return;
  $(".theme-done-pop")?.remove();
  const img = document.createElement("img");
  img.className = "theme-done-pop";
  img.src = url;
  img.alt = "";
  $("#app-root").appendChild(img);
  img.addEventListener("animationend", () => img.remove());
}

// ---------- 着せ替えシート ----------
// テーマ一覧（配色の見本つき、タップで即適用・保存）と、テーマに slots があるときだけ画像スロットの設定を出す。
// 開いている間にテーマ・画像が変わったら（他端末での変更も含む）renderThemeSheet() で中身を描き直す。
const SLOT_LABELS = { bg: "背景", empty: "空のとき", done: "完了したとき", header: "ヘッダー" };
let themeSheetEl = null;

function openThemeSheet() {
  if (themeSheetEl) return;
  themeSheetEl = document.createElement("div");
  themeSheetEl.className = "confirm-overlay";
  themeSheetEl.addEventListener("click", (e) => {
    if (e.target === themeSheetEl) closeThemeSheet();
  });
  $("#app-root").appendChild(themeSheetEl);
  renderThemeSheet();
}

function closeThemeSheet() {
  themeSheetEl?.remove();
  themeSheetEl = null;
}

function renderThemeSheet() {
  if (!themeSheetEl) return;
  const themeId = state.themeId;
  const slots = THEMES[themeId]?.slots || [];
  // 中身の描き直し（テーマ選択・画像変更）でスライドインを再生しないよう、2回目以降はアニメを止める
  const staticClass = themeSheetEl.firstChild ? " theme-sheet-static" : "";
  const cards = availableThemes(state.user?.uid)
    .map(
      (t) => `
      <div class="theme-card${t.id === themeId ? " theme-card-active" : ""}" data-theme-pick="${t.id}">
        <div class="theme-preview" data-preview="${t.id}"><span class="tp-card"></span><span class="tp-dot"></span></div>
        <div class="theme-card-label">${escapeHtml(t.label)}</div>
      </div>`
    )
    .join("");
  const slotRows = slots
    .map((slot) => {
      const url = state.themeImages[slot];
      return `
      <div class="theme-slot-row">
        <div class="theme-slot-thumb">${url ? `<img src="${url}" alt="">` : ""}</div>
        <div class="theme-slot-label">${SLOT_LABELS[slot] || slot}</div>
        <button class="theme-slot-btn" data-slot-pick="${slot}">${url ? "変更" : "画像を選ぶ"}</button>
        ${url ? `<button class="theme-slot-btn theme-slot-del" data-slot-del="${slot}">削除</button>` : ""}
        <input type="file" accept="image/*" hidden data-slot-input="${slot}">
      </div>`;
    })
    .join("");
  themeSheetEl.innerHTML = `
    <div class="confirm-sheet theme-sheet${staticClass}">
      <div class="confirm-title">着せ替え</div>
      <div class="theme-grid">${cards}</div>
      ${
        slots.length
          ? `<div class="theme-slot-section">
              <div class="theme-slot-title">画像</div>
              ${slotRows}
              <div class="theme-slot-note">画像はこの端末にだけ保存されます</div>
            </div>`
          : ""
      }
      <button class="confirm-btn-cancel" id="theme-sheet-close">閉じる</button>
    </div>`;
  themeSheetEl.querySelector("#theme-sheet-close").addEventListener("click", closeThemeSheet);
  themeSheetEl.querySelectorAll("[data-theme-pick]").forEach((el) =>
    el.addEventListener("click", async () => {
      const id = el.dataset.themePick;
      if (id === state.themeId) return;
      // 適用は Firestore の通知（subscribeToAppearance）に任せる。ローカルの書き込みでも即座に通知が来る
      try {
        await saveThemeId(id);
      } catch (e) {
        console.error("テーマの保存に失敗:", e);
        flash("テーマを保存できませんでした");
      }
    })
  );
  themeSheetEl.querySelectorAll("[data-slot-pick]").forEach((btn) =>
    // iOS Safari はユーザー操作の同期処理内で click() しないとファイル選択が開かない
    btn.addEventListener("click", () => themeSheetEl.querySelector(`[data-slot-input="${btn.dataset.slotPick}"]`).click())
  );
  themeSheetEl.querySelectorAll("[data-slot-input]").forEach((input) =>
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file || !state.user) return;
      try {
        await saveSlotImage(state.user.uid, state.themeId, input.dataset.slotInput, file);
        await refreshThemeImages();
        renderThemeSheet();
      } catch (e) {
        console.error("画像の保存に失敗:", e);
        flash("画像を保存できませんでした");
      }
    })
  );
  themeSheetEl.querySelectorAll("[data-slot-del]").forEach((btn) =>
    btn.addEventListener("click", () => confirmDeleteSlotImage(btn.dataset.slotDel))
  );
}

function confirmDeleteSlotImage(slot) {
  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">「${SLOT_LABELS[slot] || slot}」の画像を削除しますか？</div>
      <div class="confirm-body">この端末に保存した画像を削除します。</div>
      <button class="confirm-btn-delete">削除する</button>
      <button class="confirm-btn-cancel">キャンセル</button>
    </div>`;
  overlay.querySelector(".confirm-btn-delete").addEventListener("click", async () => {
    overlay.remove();
    if (!state.user) return;
    try {
      await deleteSlotImage(state.user.uid, state.themeId, slot);
      await refreshThemeImages();
      renderThemeSheet();
    } catch (e) {
      console.error("画像の削除に失敗:", e);
      flash("画像を削除できませんでした");
    }
  });
  overlay.querySelector(".confirm-btn-cancel").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  $("#app-root").appendChild(overlay);
}

function startSubscriptions() {
  state.unsubTasks = subscribeToTasks((tasks) => {
    state.tasks = tasks;
    carryOverOverdueTasks();
    requestRender();
  });
  state.unsubProjects = subscribeToProjects((projects) => {
    state.projects = projects;
    projectsSnapshotReceived = true;
    requestRender();
    maybeOpenImportModal();
  });
  state.unsubAppearance = subscribeToAppearance((themeId) => {
    state.themeId = resolveThemeId(themeId, state.user?.uid);
    applyTheme(state.themeId);
    refreshThemeImages().then(renderThemeSheet);
    // テーマによって描画するマークアップ・文言が変わるので描き直す
    requestRender();
  });
}

// 期限切れの未完了タスクを今日に引き継ぐ。
// - 対象: date が今日より前 かつ 未完了 かつ 繰り返しなし
// - date を今日に上書き（元の日付は残さないシンプル方式）
// - 更新後はそのタスクの date が今日になるため再実行で再マッチしない
//
// 書き込みが失敗し続けるタスク（例: サーバー側では削除済みだがローカルの
// IndexedDBキャッシュに古いコピーが残っている場合、更新先ドキュメントが
// 存在せずFirestoreが拒否する）があると、失敗→ロールバック→onSnapshot再発火→
// 再試行…が高速ループし、該当タスクが表示/非表示を繰り返して操作不能になる
// 不具合があった（デスクトップ版で発生）。一度失敗したタスクIDはセッション中は
// 再試行しないことでこのループを断ち切る。
let carryOverRunning = false;
const carryOverFailedIds = new Set();
async function carryOverOverdueTasks() {
  if (carryOverRunning) return;
  const today = todayStr();
  const overdue = state.tasks.filter(
    (t) =>
      !t.done &&
      t.date &&
      t.date < today &&
      (!t.repeat || t.repeat.type === "none") &&
      !carryOverFailedIds.has(t.id)
  );
  if (overdue.length === 0) return;
  carryOverRunning = true;
  try {
    const results = await Promise.allSettled(overdue.map((t) => updateTask(t.id, { date: today })));
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        carryOverFailedIds.add(overdue[i].id);
        console.error("タスクの引き継ぎに失敗:", overdue[i].id, r.reason);
      }
    });
  } finally {
    carryOverRunning = false;
  }
}

// ---------- tab navigation ----------
$$(".tab-item").forEach((el) => {
  el.addEventListener("click", () => {
    state.view = el.dataset.view;
    state.reorderMode = false;
    renderScreen();
    updateTabBar();
    // 今週タブに来たら月カレンダーの予定を取得（連携済みのとき）
    if (state.view === "week") refreshWeekCalendar();
  });
});

function updateTabBar() {
  // --nav-active / --nav-idle は刷新案テーマだけが定義する（default は従来の色にフォールバック）
  const active = "var(--nav-active, var(--accent))";
  const idle = "var(--nav-idle, rgba(var(--text-rgb),0.28))";
  ["today", "week", "projects"].forEach((v) => {
    const isActive = state.view === v;
    $(`#tab-icon-${v}`).style.color = isActive ? active : idle;
    const label = $(`[data-label="${v}"]`);
    label.style.color = isActive ? active : idle;
    label.style.fontWeight = isActive ? "600" : "400";
  });
  // プロジェクト追加FABはプロジェクトタブのときだけ表示
  const projFab = $("#add-project-fab");
  if (projFab) projFab.style.display = state.view === "projects" ? "flex" : "none";
}

// ---------- screen rendering ----------
let lastRenderedHtml = null;
let lastRenderedView = null;
function renderScreen() {
  const content = $("#screen-content");
  let html;
  if (state.view === "today") html = renderTodayScreen();
  else if (state.view === "week") html = renderWeekScreen();
  else html = renderProjectsScreen();
  // 同じHTMLなら DOM を作り直さない。Firestoreが同一データで再通知しても
  // ノードが再生成されず、進行中のアニメ（checkdraw）が乱れない。
  if (html === lastRenderedHtml) return;
  // 同じビュー内の再描画では、ユーザーがスクロールしていた位置を保持する。
  // ビューを切り替えたときは先頭に戻す。
  const keepScroll = lastRenderedView === state.view;
  const prevScroll = keepScroll ? $(".task-list-scroll")?.scrollTop ?? 0 : 0;
  lastRenderedHtml = html;
  lastRenderedView = state.view;
  content.innerHTML = html;
  // ビュー切替のときだけフェードイン。同一ビューのデータ更新では付けない
  // （タスク完了などの再描画で画面全体が一瞬暗くなるのを防ぐ）。
  if (!keepScroll) $(".screen")?.classList.add("screen-enter");
  wireScreenEvents();
  if (keepScroll) {
    const sc = $(".task-list-scroll");
    if (sc) sc.scrollTop = prevScroll;
  }
}

// Firestoreの onSnapshot は1操作で複数回（ローカル反映＋サーバー確定＋
// 繰り返しタスクの追加など）短時間に連続発火する。そのたびに画面全体を
// 作り直すと checkdraw アニメが途中で再起動して「ぶれる」ため、
// requestAnimationFrame で1フレームに集約して1回だけ描画する。
// また、ドラッグ並び替え/スワイプ削除のジェスチャー中に自分と無関係な
// Firestore更新（他デバイスでの編集、期限切れ自動繰り上げ等）が飛んでくると
// wireScreenEvents() 内での detachDragSort/attachSwipeToDelete の再アタッチが
// 進行中のジェスチャーを内部状態ごと吹き飛ばしてしまう（スマホでたまにタスクの
// ドラッグが反応しなくなる不具合の一因）。ジェスチャー中は再描画を保留し、
// 終了を待ってから反映する。
let renderQueued = false;
function requestRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (isDragActive() || isSwipeActive()) {
      requestRender(); // ジェスチャー終了まで次フレームに持ち越す
      return;
    }
    renderScreen();
  });
}

// 画面タイトルの日付。刷新案テーマでは曜日を小さく分けて「11月2日 月曜日」の形にする
function headerDateHtml(dateStr) {
  if (!isRedesignTheme()) return formatHeaderDate(dateStr);
  const d = new Date(dateStr + "T00:00:00");
  return `${d.getMonth() + 1}月${d.getDate()}日<span class="rd-title-dow">${"日月火水木金土"[d.getDay()]}曜日</span>`;
}

// 並び替えモードの切り替えピル（今日タブと、カレンダータブの日付詳細で共用）
function reorderChipHtml() {
  const label = state.reorderMode ? "完了" : isRedesignTheme() ? "並び替え" : "↕ 並び替え";
  return `<div id="reorder-toggle" class="cal-chip reorder-chip${state.reorderMode ? " on" : ""}">${label}</div>`;
}

function renderTodayScreen() {
  const dayTasks = state.tasks.filter((t) => t.date === state.selectedDate);
  const doneN = dayTasks.filter((t) => t.done).length;
  // カレンダー予定は選択日のものだけ表示（取得済みの日付が一致するとき）
  const events = state.calendarConnected && state.calendarDate === state.selectedDate ? state.calendarEvents : [];
  // 刷新案テーマでは絵文字をやめ、小さなドット＋文言のピルにする
  const rd = isRedesignTheme();
  const chipText = (emoji, text) => (rd ? `<span class="rd-chip-dot"></span>${text}` : `${emoji} ${text}`);
  const calChip = state.calendarConnected
    ? `<div id="cal-toggle" class="cal-chip on">${chipText("📅", "カレンダー")}</div>`
    : `<div id="cal-toggle" class="cal-chip">${rd ? chipText("", "カレンダー連携") : "📅 連携"}</div>`;
  const weatherChip = state.weatherConnected
    ? `<div id="weather-toggle" class="cal-chip weather-chip on">${chipText("☂", "天気")}</div>`
    : `<div id="weather-toggle" class="cal-chip weather-chip">${chipText("☂", "天気")}</div>`;
  const forecast = state.weatherByDate[state.selectedDate];
  // ヘッダーの日付横に収まるコンパクトな天気表示（アイコン・気温・ラベル）。
  // 傘が必要かどうかの注意文だけは独立した帯でタイムライン上部に残す。
  const weatherHeader = forecast
    ? `<div class="weather-header">
        <span class="weather-header-icon">${forecast.icon}</span>
        <div class="weather-header-info">
          <div class="weather-header-temp">${Math.round(forecast.tempMax)}°<span class="weather-header-temp-min">/${Math.round(forecast.tempMin)}°</span></div>
          <div class="weather-header-label">${escapeHtml(forecast.label)}</div>
        </div>
      </div>`
    : "";
  const umbrellaBanner =
    forecast && forecast.precipProb >= RAIN_THRESHOLD
      ? `<div class="umbrella-banner">☂ 傘を忘れずに（降水確率${forecast.precipProb}%）</div>`
      : "";
  return `
    <div class="screen${state.reorderMode ? " reorder-mode" : ""}">
      <div class="screen-header">
        <div style="display:flex;justify-content:space-between;align-items:flex-start">
          <div>
            <div class="eyebrow">${rd ? "今日" : "TODAY"}</div>
            <div class="title-lg">${headerDateHtml(state.selectedDate)}</div>
          </div>
          ${
            // 刷新案テーマでは完了数を日付の右に出す（見出し行はピルだけで幅がいっぱいになるため）
            rd
              ? `<div class="rd-header-side">${weatherHeader}<div class="timeline-done">${doneN} / ${dayTasks.length} 完了</div></div>`
              : weatherHeader
          }
        </div>
      </div>
      <div class="timeline-label-row">
        <div class="timeline-label">タイムライン</div>
        <div class="timeline-tools" style="display:flex;align-items:center;gap:10px">
          ${reorderChipHtml()}
          ${calChip}
          ${weatherChip}
          ${rd ? "" : `<div class="timeline-done">${doneN} / ${dayTasks.length} 完了</div>`}
        </div>
      </div>
      <div class="task-list-scroll scroll">
        <div class="task-list-pad">
          ${umbrellaBanner}
          ${renderTodayTimeline(dayTasks, events, state.projects, state.doneCollapsed)}
        </div>
      </div>
    </div>`;
}

function renderWeekScreen() {
  // 「今週」は暦週（月〜日等）ではなく、常に「今日から7日間」のローリング表示にする。
  const weekStart = todayStr();
  const { html, total } = renderWeekView(state.tasks, weekStart, state.projects, state.weekCalEventsByDate, state.weatherByDate);
  const weekEndDay = addDays(weekStart, 6);
  const rangeLabel = `${new Date(weekStart + "T00:00:00").getMonth() + 1}月 ${new Date(
    weekStart + "T00:00:00"
  ).getDate()}–${new Date(weekEndDay + "T00:00:00").getDate()}`;
  const monthCal = renderMonthCalendar(
    state.tasks,
    state.weekCalEventsByDate,
    state.projects,
    state.weekCalAnchor,
    state.weekDetailDate
  );
  // 月カレンダーで日付をタップしたら、タブを切り替えずに今週タブ内でその日のタイムラインを見せる
  let bodyHtml;
  if (state.weekDetailDate) {
    const d = state.weekDetailDate;
    const dayTasks = state.tasks.filter((t) => t.date === d);
    const doneN = dayTasks.filter((t) => t.done).length;
    const events = state.weekCalEventsByDate[d] || [];
    bodyHtml = `
      <div class="week-detail-header">
        <div class="week-detail-title">${headerDateHtml(d)}</div>
        <div class="week-detail-close" id="week-detail-close-btn">✕</div>
      </div>
      <div class="timeline-label-row">
        <div class="timeline-label">タイムライン</div>
        <div class="timeline-tools" style="display:flex;align-items:center;gap:10px">
          ${reorderChipHtml()}
          <div class="timeline-done">${doneN} / ${dayTasks.length} 完了</div>
        </div>
      </div>
      <div class="task-list-pad">${renderTodayTimeline(dayTasks, events, state.projects, state.doneCollapsed)}</div>`;
  } else {
    bodyHtml = `
      <div style="padding:0 16px">
        ${html || '<div class="empty-state">該当するタスクはありません</div>'}
      </div>`;
  }
  // 並び替えモードは日付詳細を開いているときだけ有効（.reorder-mode でドラッグハンドルが出る）
  const reorder = state.reorderMode && state.weekDetailDate;
  return `
    <div class="screen${reorder ? " reorder-mode" : ""}">
      <div class="screen-header" style="padding-bottom:12px">
        <div class="eyebrow muted">${isRedesignTheme() ? "カレンダー" : "CALENDAR"}</div>
        <div style="display:flex;justify-content:space-between;align-items:flex-end">
          <div class="title-md">${rangeLabel}</div>
          <div style="font-size:11.5px;color:rgba(var(--text-rgb),0.32)">${total}件</div>
        </div>
      </div>
      <div class="task-list-scroll scroll" style="padding:0 0 120px">
        ${monthCal}
        ${bodyHtml}
      </div>
    </div>`;
}

// 1プロジェクト分のカードHTMLを生成する（長期/短期どちらのグループでも共用）。
function renderProjectCard(p) {
  const subs = state.tasks
    .filter((t) => t.projectId === p.id)
    .sort((a, b) => taskSortKey(a) - taskSortKey(b));
  const doneN = subs.filter((t) => t.done).length;
  const pct = subs.length ? Math.round((doneN / subs.length) * 100) : 0;
  const [r, g, b] = hexToRgb(p.color || "#9580ff");
  const dueWarn = p.dueDate && p.dueDate < todayStr();
  if (isRedesignTheme()) return renderProjectCardRd(p, subs, doneN, pct, dueWarn);
  const subRows = subs
    .map((t) => {
      const checkStyle = t.done
        ? `background:rgba(${r},${g},${b},0.9)`
        : `border:1.3px solid rgba(${r},${g},${b},0.4)`;
      const textStyle = t.done
        ? `color:rgba(var(--text-rgb),0.4);text-decoration:line-through;text-decoration-color:rgba(${r},${g},${b},0.4)`
        : "color:rgba(var(--text-rgb),0.78)";
      return `
      <div class="subtask-row" data-task-id="${t.id}" data-sort-key="${t.order ?? ""}">
        <div class="subtask-check" style="${checkStyle}">${
        t.done
          ? '<svg width="8" height="6" viewBox="0 0 9 7" fill="none"><path d="M1 3.5l2.5 2.5L8 .5" style="stroke:var(--on-fill)" stroke-width="1.4" stroke-linecap="round"/></svg>'
          : ""
      }</div>
        <div class="subtask-text" style="${textStyle}">${escapeHtml(t.title)}</div>
      </div>`;
    })
    .join("");
  return `
  <div class="project-card" data-project-id="${p.id}">
    <div class="project-top-bar" style="background:linear-gradient(90deg,${p.color},rgba(${r},${g},${b},0.3))"></div>
    <div class="project-swipe-area">
      <div class="project-header-row" data-toggle-project="${p.id}">
        <div>
          <div class="project-name">${escapeHtml(p.title)}</div>
        </div>
        <div style="text-align:right">
          <div class="project-pct" style="color:${p.color}">${pct}%</div>
          <div class="project-pct-label">完了</div>
        </div>
      </div>
      <div class="project-bar-track">
        <div class="project-bar-fill" style="width:${pct}%;background:linear-gradient(90deg,${p.color},rgba(${r},${g},${b},0.65));box-shadow:0 0 8px rgba(${r},${g},${b},0.5)"></div>
      </div>
      <div class="project-footer-row">
        <div class="project-footer-left">
          <div>
            <div class="project-stat-val">${doneN} / ${subs.length}</div>
            <div class="project-stat-label">タスク完了</div>
          </div>
          <div data-edit-project="${p.id}" style="cursor:pointer">
            <div class="project-due" style="color:${dueWarn ? "var(--warn)" : "rgba(var(--text-rgb),0.65)"}">${
    p.dueDate || "—"
  }</div>
            <div class="project-stat-label">締切</div>
          </div>
          <button class="project-color-btn" data-shuffle-color="${p.id}" aria-label="色を変える">
            <div class="project-color-swatch" style="background:${p.color};box-shadow:0 0 6px rgba(${r},${g},${b},0.6)"></div>
            <div class="project-stat-label">色</div>
          </button>
        </div>
        <div class="project-expand-hint">${p.open ? "閉じる ▲" : "開く ▼"}</div>
      </div>
      ${
        p.open
          ? `<div class="project-subtasks">${subRows || '<div class="project-stat-label">小タスクなし</div>'}
            <div class="add-subtask-btn" data-add-subtask="${p.id}">＋ タスクを追加</div>
          </div>`
          : ""
      }
    </div>
  </div>`;
}

// 刷新案テーマ版のプロジェクトカード。data-* 属性・クラス名（クリック/スワイプ処理が依存）は
// 既存版と同じで、グラデーションや発光をやめ、色は --pc（テーマ補正済み）だけ渡してCSSに任せる。
function renderProjectCardRd(p, subs, doneN, pct, dueWarn) {
  const today = todayStr();
  const when = (date) => {
    if (!date) return "";
    if (date === today) return "今日";
    const d = new Date(date + "T00:00:00");
    return `${d.getMonth() + 1}/${d.getDate()}`;
  };
  // 並び順は既存版と同じ（小タスクのドラッグ並び替えが隣接行の data-sort-key を使うため）
  const subRows = subs
    .map(
      (t) => `
      <div class="subtask-row${t.done ? " rd-done" : ""}" data-task-id="${t.id}" data-sort-key="${t.order ?? ""}">
        <div class="subtask-check">${
          t.done
            ? '<svg width="9" height="7" viewBox="0 0 9 7" fill="none"><path d="M1 3.5l2.5 2.5L8 .5" style="stroke:var(--chk-mark)" stroke-width="1.4" stroke-linecap="round"/></svg>'
            : ""
        }</div>
        <div class="subtask-text">${escapeHtml(t.title)}</div>
        ${t.date ? `<span class="rd-sub-when">${when(t.date)}</span>` : ""}
      </div>`
    )
    .join("");
  return `
  <div class="project-card" data-project-id="${p.id}" style="--pc:${themedColor(p.color || "#9580ff")}">
    <div class="project-swipe-area">
      <div class="project-header-row" data-toggle-project="${p.id}">
        <div class="rd-card-name"><span class="rd-dot"></span><span class="project-name">${escapeHtml(p.title)}</span></div>
        <div class="project-pct">${pct}%</div>
      </div>
      <div class="project-bar-track"><div class="project-bar-fill" style="width:${pct}%"></div></div>
      <div class="project-footer-row">
        <div class="project-footer-left">
          <span>${doneN} / ${subs.length} 完了</span>
          <span data-edit-project="${p.id}" class="rd-due${dueWarn ? " rd-warn" : ""}">締切 ${p.dueDate || "—"}</span>
          <button class="project-color-btn" data-shuffle-color="${p.id}" aria-label="色を変える"><span class="project-color-swatch"></span>色</button>
        </div>
        <div class="project-expand-hint">${p.open ? "閉じる" : "開く"}</div>
      </div>
      ${
        p.open
          ? `<div class="project-subtasks">${subRows || '<div class="project-stat-label">小タスクなし</div>'}
            <div class="add-subtask-btn" data-add-subtask="${p.id}">＋ タスクを追加</div>
          </div>`
          : ""
      }
    </div>
  </div>`;
}

// 締切未設定を先頭に、それ以降は締切日の早い順に並べる比較関数。
function byDueDate(a, b) {
  if (!a.dueDate && !b.dueDate) return 0;
  if (!a.dueDate) return -1;
  if (!b.dueDate) return 1;
  return a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0;
}

function renderProjectsScreen() {
  // 締切日から長期/短期を自動判定し、タブで切り替えて表示する（締切まで15日以上先=長期）。
  // 各グループ内は締切日の早い順（未設定は最後）に並べる。
  const longTerm = state.projects.filter(isLongTermProject).sort(byDueDate);
  const shortTerm = state.projects.filter((p) => !isLongTermProject(p)).sort(byDueDate);
  const groups = { short: shortTerm, long: longTerm };
  const activeProjects = groups[state.projectTab] || shortTerm;
  const cards = activeProjects.map(renderProjectCard).join("");
  const tabHtml = (tab, label, count) => `
    <div class="project-tab-opt${state.projectTab === tab ? " project-tab-opt-active" : ""}" data-project-tab="${tab}">
      <span>${label}</span><span class="project-group-count">${count}</span>
    </div>`;
  return `
    <div class="screen">
      <div class="screen-header" style="padding-bottom:14px">
        <div class="eyebrow muted">${isRedesignTheme() ? `${state.projects.length}件` : "PROJECTS"}</div>
        <div class="title-md">プロジェクト</div>
      </div>
      <div class="project-tab-toggle">
        ${tabHtml("short", "短期", shortTerm.length)}
        ${tabHtml("long", "長期", longTerm.length)}
      </div>
      <div class="task-list-scroll scroll" style="padding:0 16px 120px">
        ${cards || '<div class="empty-state">プロジェクトがありません</div>'}
      </div>
    </div>`;
}

function wireScreenEvents() {
  // today: calendar 連携トグル
  const calToggle = $("#cal-toggle");
  if (calToggle) calToggle.addEventListener("click", onCalendarToggle);
  // today: 天気連携トグル（傘リマインダー用）
  const weatherToggle = $("#weather-toggle");
  if (weatherToggle) weatherToggle.addEventListener("click", onWeatherToggle);
  // today: 並び替えモードの切り替え
  const reorderToggle = $("#reorder-toggle");
  if (reorderToggle)
    reorderToggle.addEventListener("click", () => {
      state.reorderMode = !state.reorderMode;
      renderScreen();
    });
  // week: 日別詳細インライン表示を閉じる
  const weekDetailClose = $("#week-detail-close-btn");
  if (weekDetailClose)
    weekDetailClose.addEventListener("click", () => {
      state.weekDetailDate = null;
      state.reorderMode = false;
      renderScreen();
    });
  // today: 完了済みセクションの開閉
  const doneToggle = $("#done-section-toggle");
  if (doneToggle)
    doneToggle.addEventListener("click", () => {
      state.doneCollapsed = !state.doneCollapsed;
      renderScreen();
    });
  // projects: 短期/長期タブ切り替え
  $$("[data-project-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      state.projectTab = el.dataset.projectTab;
      renderScreen();
    });
  });
  // today: タスク行 = タップで編集、チェック領域だけ完了トグル
  $$(".task-row").forEach((el) => {
    const taskId = el.dataset.taskId;
    if (!taskId) return; // カレンダー予定は読み取り専用
    const check = el.querySelector(".task-check");
    if (check) {
      check.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleTask(taskId);
      });
    }
    el.addEventListener("click", () => openSheet({ taskId }));
  });
  // week: タップで編集（カレンダー予定行は data-task-id が無いので読み取り専用）
  $$(".week-task-row").forEach((el) => {
    const taskId = el.dataset.taskId;
    if (!taskId) return;
    el.addEventListener("click", () => openSheet({ taskId }));
  });
  // week: 月カレンダーのセル = 今週タブ内にその日の詳細（予定＋タスク）をインライン表示。
  // 同じ日をもう一度タップしたら閉じる。矢印 = 月移動
  $$(".mc-cell").forEach((el) => {
    el.addEventListener("click", () => {
      const d = el.dataset.date;
      state.weekDetailDate = state.weekDetailDate === d ? null : d;
      // 別の日に切り替えたら並び替えモードは解除する（開いたまま気づかずスワイプ削除が効かない状態を残さない）
      state.reorderMode = false;
      renderScreen();
    });
  });
  $$("[data-cal-nav]").forEach((el) => {
    el.addEventListener("click", () => {
      const dir = el.dataset.calNav === "prev" ? -1 : 1;
      const a = new Date(state.weekCalAnchor + "T00:00:00");
      state.weekCalAnchor = toDateStr(new Date(a.getFullYear(), a.getMonth() + dir, 1));
      renderScreen();
      refreshWeekCalendar();
    });
  });
  // projects: toggle open
  $$("[data-toggle-project]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.toggleProject;
      const p = state.projects.find((x) => x.id === id);
      p.open = !p.open;
      renderScreen();
      // Firestoreにも保存しないと、他のプロジェクトを編集した際の再購読で
      // open状態がリセットされてしまう（onSnapshotは毎回全件を返すため）。
      updateProject(id, { open: p.open }).catch((e) => console.error("開閉状態の保存に失敗:", e));
    });
  });
  // projects: 締切表示のタップでプロジェクト編集モーダルを開く（開閉トグルとは独立させる）
  $$("[data-edit-project]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const p = state.projects.find((x) => x.id === el.dataset.editProject);
      if (p) openProjectModal(p);
    });
  });
  // projects: 色の見本をタップするとパレットを開く。以前はタップ即ランダム変更だったが、
  // 開閉や締切をタップするついでに触れて「いつの間にか色が変わる」原因になっていたので選択式にした
  $$("[data-shuffle-color]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const p = state.projects.find((x) => x.id === el.dataset.shuffleColor);
      if (p) openProjectColorPicker(p);
    });
  });
  // projects: 小タスク = タップで編集、チェックだけ完了トグル
  $$(".subtask-row").forEach((el) => {
    const taskId = el.dataset.taskId;
    const check = el.querySelector(".subtask-check");
    if (check) {
      check.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleTask(taskId);
      });
    }
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      openSheet({ taskId });
    });
  });
  // projects: 小タスクを追加
  $$("[data-add-subtask]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      openSheet({ projectId: el.dataset.addSubtask });
    });
  });
  // タブ切り替え時に前回のイベントをすべて解除
  detachAllSwipe();
  detachDragSort();
  if (state.view === "today" || (state.view === "week" && state.weekDetailDate)) {
    const pad = $(".task-list-pad");
    if (pad) {
      // 「今日中」「+α」セクションをまたいで移動したら priority も更新する。
      // 隣接する行（カレンダー予定行にも data-priority="today" が付与されている）の
      // priority を優先的に継承。
      // 「+α」見出しより後ろに置かれたら extra、手前なら today（隣接行だけだと
      // 最後の予定の下＝見出し直前の位置が today/extra のどちらか判別できない）。
      const computeExtraPriority = (prevRow, nextRow, el) => {
        const header = pad.querySelector(".extra-section-header");
        if (header && el) {
          return { priority: header.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING ? "extra" : "today" };
        }
        const p = prevRow?.dataset.priority || nextRow?.dataset.priority || "today";
        return { priority: p };
      };
      // 並び替えモード中はハンドルでの即ドラッグ＋スワイプ削除なし（誤削除防止）
      const reorder = state.reorderMode && (state.view === "today" || (state.view === "week" && !!state.weekDetailDate));
      attachDragSort(
        pad,
        (id) => state.tasks.find((t) => t.id === id),
        ".task-row[data-task-id]",
        computeExtraPriority,
        reorder ? ".drag-handle" : null
      );
      // 左スワイプでタスクを削除
      if (!reorder)
        attachSwipeToDelete(pad, {
          rowSelector: ".task-row[data-task-id]",
          foregroundSelector: ".task-card",
          getId: (row) => row.dataset.taskId,
          onDelete: (id) => deleteTaskById(id),
        });
    }
  } else {
    if (state.view === "projects") {
      const scroll = $(".task-list-scroll");
      // 左スワイプでプロジェクト（＋所属タスク）を削除
      if (scroll)
        attachSwipeToDelete(scroll, {
          rowSelector: ".project-card",
          foregroundSelector: ".project-swipe-area",
          getId: (row) => row.dataset.projectId,
          onDelete: (id, row) => confirmDeleteProject(id, row),
        });
      // 展開中プロジェクトの subtask リストに並び替えを attach
      $$(".project-subtasks").forEach((container) => {
        attachDragSort(container, (id) => state.tasks.find((t) => t.id === id), ".subtask-row[data-task-id]");
      });
    }
  }
}

async function deleteTaskById(id) {
  try {
    await deleteTask(id);
    flash("タスクを削除しました");
  } catch (e) {
    console.error("タスク削除に失敗:", e);
    flash("削除に失敗しました");
  }
}

function confirmDeleteProject(id, row) {
  // スワイプを閉じるため一旦元に戻す
  const fg = row?.querySelector(".project-swipe-area");
  if (fg) { fg.style.transition = ""; fg.style.transform = ""; }

  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  const p = state.projects.find((x) => x.id === id);
  const childCount = state.tasks.filter((t) => t.projectId === id).length;
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">「${escapeHtml(p?.title ?? "")}」を削除しますか？</div>
      <div class="confirm-body">${
        childCount
          ? `所属タスク ${childCount} 件は削除されず、プロジェクトとの紐づけだけ外れます。`
          : ""
      }プロジェクトの削除は取り消せません。</div>
      <button class="confirm-btn-delete">削除する</button>
      <button class="confirm-btn-cancel">キャンセル</button>
    </div>`;
  overlay.querySelector(".confirm-btn-delete").addEventListener("click", async () => {
    overlay.remove();
    await deleteProjectById(id);
  });
  overlay.querySelector(".confirm-btn-cancel").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById("app-root").appendChild(overlay);
}

async function deleteProjectById(id) {
  try {
    // 所属タスクは残し、プロジェクトとの紐づけだけ外してからプロジェクト本体を削除する。
    // 日付未設定のタスクはプロジェクト内でしか見えなかったため、紐づけを外すとどの画面にも
    // 出なくなる。見失わないよう今日の日付を入れる。
    const today = todayStr();
    const children = state.tasks.filter((t) => t.projectId === id);
    await Promise.all(
      children.map((t) => updateTask(t.id, { projectId: null, ...(t.date ? {} : { date: today }) }))
    );
    await deleteProject(id);
    flash("プロジェクトを削除しました");
  } catch (e) {
    console.error("プロジェクト削除に失敗:", e);
    flash("削除に失敗しました");
  }
}

async function toggleTask(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  if (!task.done) {
    await completeTask(task);
    flash("完了 — おつかれさま ✦");
    popDoneImage();
  } else {
    await updateTask(taskId, { done: false });
  }
}

// ---------- Google カレンダー連携 ----------
async function onCalendarToggle() {
  if (state.calendarConnected) {
    disconnectCalendar();
    state.calendarConnected = false;
    state.calendarEvents = [];
    state.calendarDate = null;
    renderScreen();
    flash("カレンダー連携を解除しました");
    return;
  }
  try {
    await connectCalendar();
    state.calendarConnected = true;
    renderScreen();
    await refreshCalendar(state.selectedDate, true);
  } catch (e) {
    flash("連携失敗: " + (e?.message || e?.error || e));
  }
}

// GISスクリプト(accounts.google.com/gsi/client)は async 読み込みのため、
// ログイン直後の自動取得では読み込み完了を最大5秒待ってから silent 取得する。
function waitForGisThenRefresh(attempt = 0) {
  if (typeof google !== "undefined" && google.accounts?.oauth2) {
    refreshCalendar(state.selectedDate);
    return;
  }
  if (attempt >= 25) return; // 約5秒で諦める（次のユーザー操作で再試行される）
  setTimeout(() => waitForGisThenRefresh(attempt + 1), 200);
}

// 今週タブの月カレンダー：表示中の月（グリッドに出る前後の週も含む）の予定を取得。
// 同じ月を取得済みならスキップ。
let weekCalLoading = false;
async function refreshWeekCalendar() {
  if (!state.calendarConnected) return;
  const a = new Date(state.weekCalAnchor + "T00:00:00");
  const monthKey = `${a.getFullYear()}-${a.getMonth() + 1}`;
  if (weekCalLoading || state.weekCalLoadedMonth === monthKey) return;
  // グリッドは当月1日のある週の日曜〜6週後まで。前後の余白も含めて取得する。
  const first = new Date(a.getFullYear(), a.getMonth(), 1);
  const gridStart = new Date(a.getFullYear(), a.getMonth(), 1 - first.getDay());
  const gridEnd = new Date(gridStart);
  gridEnd.setDate(gridStart.getDate() + 41);
  weekCalLoading = true;
  try {
    state.weekCalEventsByDate = await fetchEventsRange(toDateStr(gridStart), toDateStr(gridEnd));
    state.weekCalLoadedMonth = monthKey;
    if (state.view === "week") renderScreen();
  } catch (e) {
    console.error("月カレンダー取得エラー", e);
  } finally {
    weekCalLoading = false;
  }
}

async function refreshCalendar(dateStr, notify = false) {
  if (!state.calendarConnected) return;
  try {
    const events = await fetchEvents(dateStr);
    state.calendarEvents = events;
    state.calendarDate = dateStr;
    if (state.view === "today") renderScreen();
    if (notify) {
      const info = getLastFetchInfo();
      flash(
        events.length
          ? `予定 ${events.length} 件（${info.calendars}カレンダー）`
          : `この日の予定なし（${info.calendars}カレンダー確認）`
      );
    }
  } catch (e) {
    console.error("カレンダー取得エラー", e);
    flash("予定取得エラー: " + (e?.message || e?.error || e));
  }
}

// ---------- 天気連携（傘リマインダー） ----------
async function onWeatherToggle() {
  if (state.weatherConnected) {
    disconnectWeather();
    state.weatherConnected = false;
    state.weatherByDate = {};
    renderScreen();
    flash("天気連携を解除しました");
    return;
  }
  try {
    await connectWeather();
    state.weatherConnected = true;
    renderScreen();
    await refreshWeather(true);
  } catch (e) {
    flash("連携失敗: " + (e?.message || e?.error || e));
  }
}

async function refreshWeather(notify = false) {
  if (!state.weatherConnected) return;
  try {
    state.weatherByDate = await fetchDailyForecast();
    if (state.view === "today") renderScreen();
    if (notify) flash("天気予報を取得しました");
  } catch (e) {
    console.error("天気予報取得エラー", e);
    flash("天気予報の取得に失敗しました: " + (e?.message || e));
  }
}

// プロジェクトの追加・編集フォーム。window.prompt() はデスクトップ版（Electron）で
// ネイティブ実装が無く即座にnullを返すため使えない（ボタンが反応しないように見える
// 不具合の原因だった）。アプリ内モーダルで全プラットフォームで動くようにする。
// existingProject を渡すと編集モード（タイトル・締切日をプリフィルし、保存でupdateProject）。
function openProjectModal(existingProject = null) {
  const isEdit = !!existingProject;
  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">${isEdit ? "プロジェクトを編集" : "プロジェクトを追加"}</div>
      <input id="new-project-title" class="field-input add-project-input" placeholder="プロジェクト名を入力" autocomplete="off" value="${isEdit ? escapeHtml(existingProject.title) : ""}" />
      <div class="field-box-label" style="margin:14px 0 6px">締切日（任意）</div>
      <input type="date" id="new-project-due" class="date-input-native add-project-input" value="${isEdit ? existingProject.dueDate || "" : ""}" />
      <button class="confirm-btn-delete confirm-btn-primary" id="new-project-save" ${isEdit ? "" : "disabled"}>${isEdit ? "保存する" : "追加する"}</button>
      <button class="confirm-btn-cancel">キャンセル</button>
    </div>`;
  const titleInput = overlay.querySelector("#new-project-title");
  const dueInput = overlay.querySelector("#new-project-due");
  const saveBtn = overlay.querySelector("#new-project-save");
  const cancelBtn = overlay.querySelector(".confirm-btn-cancel");
  const updateSaveEnabled = () => {
    saveBtn.disabled = !titleInput.value.trim();
  };
  titleInput.addEventListener("input", updateSaveEnabled);
  const save = async () => {
    const title = titleInput.value.trim();
    if (!title) return;
    overlay.remove();
    if (isEdit) {
      await updateProject(existingProject.id, { title, dueDate: dueInput.value || null });
      flash("プロジェクトを更新しました");
    } else {
      const color = pickProjectColor();
      await addProject({ title, color, dueDate: dueInput.value || null, open: true });
      flash("プロジェクトを追加しました");
    }
  };
  saveBtn.addEventListener("click", save);
  titleInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    save();
  });
  cancelBtn.addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById("app-root").appendChild(overlay);
  titleInput.focus();
}

function openProjectColorPicker(project) {
  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  const swatches = PROJECT_COLORS.map(
    (c) =>
      `<button class="color-pick${c === project.color ? " on" : ""}" data-pick-color="${c}" style="background:${themedColor(c)}" aria-label="${c}"></button>`
  ).join("");
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">「${escapeHtml(project.title)}」の色</div>
      <div class="color-pick-grid">${swatches}</div>
      <button class="confirm-btn-cancel">キャンセル</button>
    </div>`;
  overlay.querySelectorAll("[data-pick-color]").forEach((btn) => {
    btn.addEventListener("click", () => {
      overlay.remove();
      const color = btn.dataset.pickColor;
      if (color === project.color) return;
      updateProject(project.id, { color }).catch((err) => {
        console.error("色の変更に失敗:", err);
        flash("色の変更に失敗しました");
      });
    });
  });
  overlay.querySelector(".confirm-btn-cancel").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById("app-root").appendChild(overlay);
}

// ---------- AIタスク一括追加 ----------
// AIチャット等で生成させたJSON配列（「タスクコード」）を貼り付けると複数タスクをまとめて
// 作成できる機能。フォーマットは [{ title, date?, project?, priority? }, ...] か、
// 単純な文字列配列（各要素をtitleのみのタスクにする）のどちらかを許容する。
const BULK_ADD_EXAMPLE = `[
  { "title": "タスク名", "date": "2026-07-10", "project": "プロジェクト名", "priority": "today" },
  { "title": "日付未定のタスク" }
]`;

// テキストをパースしてタスク配列を返す。不正な形式なら null、
// 個々の要素がtitleを欠く場合はその要素だけスキップする。
function parseBulkTasks(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  const tasks = [];
  for (const item of data) {
    if (typeof item === "string") {
      const title = item.trim();
      if (title) tasks.push({ title });
      continue;
    }
    if (item && typeof item === "object" && typeof item.title === "string" && item.title.trim()) {
      tasks.push({
        title: item.title.trim(),
        date: typeof item.date === "string" && item.date ? item.date : null,
        project: typeof item.project === "string" ? item.project.trim() : "",
        priority: item.priority === "extra" ? "extra" : "today",
      });
    }
  }
  return tasks;
}

function openBulkAddModal() {
  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">AIタスク一括追加</div>
      <div class="confirm-body">AIに生成させたJSON形式の「タスクコード」を貼り付けると、まとめてタスクを作成します。例:</div>
      <pre class="bulk-add-example">${escapeHtml(BULK_ADD_EXAMPLE)}</pre>
      <textarea id="bulk-add-input" class="field-input add-project-input bulk-add-textarea" placeholder="ここにJSONを貼り付け"></textarea>
      <button class="confirm-btn-delete confirm-btn-primary" id="bulk-add-save">追加する</button>
      <button class="confirm-btn-cancel">キャンセル</button>
    </div>`;
  const textInput = overlay.querySelector("#bulk-add-input");
  const saveBtn = overlay.querySelector("#bulk-add-save");
  const cancelBtn = overlay.querySelector(".confirm-btn-cancel");
  saveBtn.addEventListener("click", async () => {
    const tasks = parseBulkTasks(textInput.value.trim());
    if (!tasks) {
      flash("JSON形式で入力してください");
      return;
    }
    if (tasks.length === 0) {
      flash("追加できるタスクがありませんでした");
      return;
    }
    overlay.remove();
    await addBulkTasks(tasks);
  });
  cancelBtn.addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById("app-root").appendChild(overlay);
  textInput.focus();
}

// parseBulkTasks の結果をFirestoreに登録する（一括追加モーダルと取り込みリンクで共用）
// 前後の空白違い（"Buto-do " など）で別プロジェクトが作られ、同名で色違いのプロジェクトが
// 増えるのを防ぐため、比較は trim してから行う
const projectNameKey = (name) => name.trim().toLowerCase();
function findProjectByName(name) {
  return name ? state.projects.find((p) => projectNameKey(p.title) === projectNameKey(name)) : null;
}

// 未作成のプロジェクト名は先にまとめて作成する。同名（大文字小文字違い含む）は1つにまとめ、
// onSnapshot の反映を待たずに使えるよう作成したIDを手元の Map で引く
async function ensureProjectsByName(tasks) {
  const ids = new Map();
  const createdColors = [];
  for (const t of tasks) {
    if (!t.project) continue;
    const key = projectNameKey(t.project);
    if (ids.has(key)) continue;
    const existing = findProjectByName(t.project);
    if (existing) {
      ids.set(key, existing.id);
      continue;
    }
    const color = pickProjectColor(null, createdColors);
    const ref = await addProject({ title: t.project.trim(), color, dueDate: null, open: true });
    ids.set(key, ref.id);
    createdColors.push(color);
  }
  return { ids, created: createdColors.length };
}

async function addBulkTasks(tasks) {
  const { ids: projectIds, created } = await ensureProjectsByName(tasks);
  const now = Date.now();
  await Promise.all(
    tasks.map((t, i) => {
      return addTask({
        title: t.title,
        date: t.date || null,
        projectId: (t.project && projectIds.get(t.project.toLowerCase())) || null,
        priority: t.priority === "extra" ? "extra" : "today",
        order: now + i,
      });
    })
  );
  flash(
    created
      ? `${tasks.length}件のタスクとプロジェクト${created}件を追加しました`
      : `${tasks.length}件のタスクを追加しました`
  );
}

// ---------- 取り込みリンク ----------
// https://…/#import=<タスクコード> を開くと、確認モーダルを経てタスクを一括追加する。
// クエリではなくハッシュを使うのは、タスク内容をサーバー（Hostingのアクセスログ等）に送らないため。
// リンクは誰でも作れる外部入力なので、確認ボタンを押すまで絶対に書き込まない。
const IMPORT_STORAGE_KEY = "pendingImportTasks";
const IMPORT_MAX_TASKS = 100;
const IMPORT_MAX_TITLE = 200;
let projectsSnapshotReceived = false;
let importModalShown = false;

// base64url(UTF-8) → 失敗したら URIエンコードされたJSON の順に試す。
// atob は1バイト=1文字のバイナリ文字列を返すので、日本語が化けないよう TextDecoder で戻す。
function decodeImportCode(code) {
  try {
    const b64 = code.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const tasks = parseBulkTasks(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (tasks) return tasks;
  } catch {}
  try {
    return parseBulkTasks(decodeURIComponent(code));
  } catch {
    return null;
  }
}

// 外部入力なので一括追加モーダルより厳しめに整える（件数・文字数の上限、日付形式）
function sanitizeImportTasks(tasks) {
  return tasks.slice(0, IMPORT_MAX_TASKS).map((t) => ({
    title: Array.from(t.title).slice(0, IMPORT_MAX_TITLE).join(""),
    date: typeof t.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? t.date : null,
    project: typeof t.project === "string" ? Array.from(t.project).slice(0, IMPORT_MAX_TITLE).join("") : "",
    priority: t.priority === "extra" ? "extra" : "today",
  }));
}

// 起動時に一度だけ呼ぶ。ハッシュはすぐ消し、内容は sessionStorage に退避する
// （ハッシュを残すとリロードのたびに再度取り込まれて二重登録になるため）。
// ログイン待ちの間にリダイレクト方式の認証でページ遷移しても sessionStorage なら残る。
function captureImportLink() {
  const m = location.hash.match(/^#import=([\s\S]*)$/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  const tasks = m[1] ? decodeImportCode(m[1]) : null;
  if (!tasks || tasks.length === 0) {
    flash("取り込みリンクを読み取れませんでした");
    return;
  }
  try {
    sessionStorage.setItem(IMPORT_STORAGE_KEY, JSON.stringify(sanitizeImportTasks(tasks)));
  } catch (e) {
    console.error("取り込みリンクの退避に失敗:", e);
    flash("取り込みリンクを読み取れませんでした");
  }
}

function takePendingImport() {
  try {
    const raw = sessionStorage.getItem(IMPORT_STORAGE_KEY);
    sessionStorage.removeItem(IMPORT_STORAGE_KEY);
    // sessionStorage の中身も念のため再検証する
    const tasks = raw ? parseBulkTasks(raw) : null;
    return tasks && tasks.length ? sanitizeImportTasks(tasks) : null;
  } catch {
    return null;
  }
}

// プロジェクト名の照合に state.projects が要るので、ログイン済みかつ
// プロジェクトの初回スナップショットを受け取ってから開く
function maybeOpenImportModal() {
  if (importModalShown || !state.user || !projectsSnapshotReceived) return;
  let raw = null;
  try { raw = sessionStorage.getItem(IMPORT_STORAGE_KEY); } catch {}
  if (!raw) return;
  importModalShown = true;
  openImportModal();
}

function openImportModal() {
  // 開いた時点で退避分は消す（追加中にリロードされても二重登録しないように）
  const tasks = takePendingImport();
  if (!tasks) {
    flash("取り込みリンクを読み取れませんでした");
    return;
  }
  const rows = tasks
    .map((t) => {
      const meta = [];
      if (t.date) meta.push(escapeHtml(t.date));
      if (t.project) {
        meta.push(
          findProjectByName(t.project)
            ? escapeHtml(t.project)
            : `${escapeHtml(t.project)}<span class="import-note">（新しく作成）</span>`
        );
      }
      if (t.priority === "extra") meta.push("+α");
      return `<li class="import-row">
        <div class="import-row-title">${escapeHtml(t.title)}</div>
        ${meta.length ? `<div class="import-row-meta">${meta.join(" ・ ")}</div>` : ""}
      </li>`;
    })
    .join("");
  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">${tasks.length}件のタスクを追加しますか？</div>
      <div class="confirm-body">取り込みリンクから読み取った内容です。確認してから追加してください。</div>
      <ul class="import-list">${rows}</ul>
      <button class="confirm-btn-delete confirm-btn-primary" id="import-save">追加する</button>
      <button class="confirm-btn-cancel">キャンセル</button>
    </div>`;
  overlay.querySelector("#import-save").addEventListener("click", async () => {
    overlay.remove();
    await addBulkTasks(tasks);
  });
  overlay.querySelector(".confirm-btn-cancel").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById("app-root").appendChild(overlay);
}

// ---------- bottom sheet (add/edit task) ----------
// 繰り返しの選択肢。「毎週」は曜日も選ぶため、ピッカー側で別に扱う。
const REPEAT_OPTIONS = [
  { type: "none", days: [], interval: 0 },
  { type: "interval", days: [], interval: 1 },
  { type: "interval", days: [], interval: 3 },
];

$("#open-sheet-btn").addEventListener("click", () => openSheet());
$("#add-project-fab").addEventListener("click", () => openProjectModal());
$("#bulk-add-btn").addEventListener("click", () => openBulkAddModal());
$("#theme-btn").addEventListener("click", () => openThemeSheet());

function defaultDraft() {
  return {
    title: "",
    date: state.selectedDate,
    repeat: REPEAT_OPTIONS[0],
    projectIndex: 0,
    priority: "today",
  };
}

// 引数: { taskId } で編集モード、{ projectId } で新規（プロジェクトをプリセット）。
// 引数なし or 空オブジェクトで通常の新規追加。
function openSheet(opts = {}) {
  const { taskId, projectId, date } = opts;
  if (taskId) {
    const t = state.tasks.find((x) => x.id === taskId);
    if (!t) return;
    state.sheet = {
      open: true,
      editingId: taskId,
      draft: {
        title: t.title,
        date: t.date || state.selectedDate,
        // 選択肢に無い設定（5日ごと等）も、編集して保存しただけで消えないようそのまま持つ
        repeat: { type: t.repeat?.type || "none", days: t.repeat?.days || [], interval: t.repeat?.interval || 0 },
        projectIndex: t.projectId ? state.projects.findIndex((p) => p.id === t.projectId) + 1 : 0,
        priority: t.priority === "extra" ? "extra" : "today",
      },
    };
  } else {
    const draft = defaultDraft();
    if (date) draft.date = date;
    if (projectId) {
      const idx = state.projects.findIndex((p) => p.id === projectId);
      if (idx >= 0) draft.projectIndex = idx + 1;
    }
    state.sheet = { open: true, editingId: null, draft };
  }
  renderSheet(true);
  // ⑤ iOSではユーザータップの直接の同期実行内でfocus()を呼ばないとキーボードが
  // 開かないため、setTimeoutを挟まず同期でフォーカスする
  $("#draft-title-input")?.focus();
}

function closeSheet() {
  state.sheet = { open: false, editingId: null, draft: null };
  renderSheet();
}

function renderSheet(animate = false) {
  const c = $("#sheet-container");
  if (!state.sheet.open) {
    c.innerHTML = "";
    return;
  }
  const d = state.sheet.draft;
  const isEdit = !!state.sheet.editingId;
  const projNames = ["なし", ...state.projects.map((p) => p.title)];
  const projColors = ["rgba(var(--line-rgb),0.25)", ...state.projects.map((p) => p.color)];
  const titleOk = d.title && d.title.trim();
  const repeatLabel = repeatToLabel(d.repeat);
  c.innerHTML = `
    <div class="sheet-overlay${animate ? " animate-in" : ""}">
      <div class="sheet-backdrop" id="sheet-backdrop"></div>
      <div class="sheet scroll">
        <div class="sheet-handle-wrap"><div class="sheet-handle"></div></div>
        <div class="sheet-header">
          <div class="sheet-cancel" id="sheet-cancel-btn">キャンセル</div>
          <div class="sheet-title">${isEdit ? "タスクを編集" : "タスクを追加"}</div>
          <div class="sheet-save" id="sheet-save-btn" style="color:${titleOk ? "var(--accent)" : "rgba(var(--accent-rgb),0.4)"}">保存</div>
        </div>
        <div class="sheet-body">
          <div class="field-title">
            <div class="field-label">タイトル</div>
            <input id="draft-title-input" class="field-input" placeholder="タスク名を入力" value="${escapeHtml(d.title)}" enterkeyhint="next" autocomplete="off" />
          </div>
          <div class="field-row2">
            <div class="field-box">
              <div class="field-box-label">日付</div>
              <input type="date" id="draft-date-input" class="date-input-native" value="${d.date || ""}" />
            </div>
            <div class="field-box" id="draft-project-box">
              <div class="field-box-label">プロジェクト</div>
              <div class="field-proj-row">
                <div class="proj-dot" style="background:${projColors[d.projectIndex]}"></div>
                <div style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(projNames[d.projectIndex])}</div>
              </div>
            </div>
          </div>
          <div class="field-tappable" id="draft-repeat-box">
            <div>
              <div class="field-box-label">繰り返し</div>
              <div class="field-box-val-sm${repeatLabel ? " field-repeat-on" : ""}">${repeatLabel || "なし"}</div>
            </div>
            <svg width="13" height="13" viewBox="0 0 12 12" fill="none"><path d="M2 6a4 4 0 014-4h2M10 6a4 4 0 01-4 4H4" style="stroke:rgba(var(--accent-rgb),0.6)" stroke-width="1.3" stroke-linecap="round"/><path d="M8 1l2 1.5-2 1.5M4 8L2 9.5 4 11" style="stroke:rgba(var(--accent-rgb),0.6)" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </div>
          <div class="field-box-label" style="margin:14px 0 6px">優先度</div>
          <div class="priority-toggle">
            <div class="priority-opt${d.priority !== "extra" ? " priority-opt-active" : ""}" data-priority="today">今日中</div>
            <div class="priority-opt${d.priority === "extra" ? " priority-opt-active" : ""}" data-priority="extra">+α</div>
          </div>
          ${isEdit ? `
          <div class="field-box-label" style="margin:14px 0 6px">先送り</div>
          <div class="postpone-row">
            <div class="postpone-btn" data-postpone="1d">明日</div>
            <div class="postpone-btn" data-postpone="1w">1週間後</div>
            <div class="postpone-btn" data-postpone="1m">1か月後</div>
          </div>` : ""}
        </div>
      </div>
    </div>`;
  wireSheetEvents();
}

function wireSheetEvents() {
  $("#sheet-backdrop").addEventListener("click", closeSheet);
  $("#sheet-cancel-btn").addEventListener("click", closeSheet);
  const titleInput = $("#draft-title-input");
  titleInput.addEventListener("input", (e) => {
    state.sheet.draft.title = e.target.value;
    $("#sheet-save-btn").style.color = e.target.value.trim() ? "var(--accent)" : "rgba(var(--accent-rgb),0.4)";
  });
  titleInput.addEventListener("keydown", (e) => {
    // IME変換中のEnter（confirm）は無視する
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    state.sheet.draft.title = e.target.value;
    saveDraftAndContinue();
  });
  $("#draft-date-input").addEventListener("change", (e) => {
    state.sheet.draft.date = e.target.value || null;
  });
  $("#draft-repeat-box").addEventListener("click", openRepeatPicker);
  $("#draft-project-box").addEventListener("click", openProjectPicker);
  $$(".priority-opt").forEach((el) => {
    el.addEventListener("click", () => {
      state.sheet.draft.priority = el.dataset.priority;
      renderSheet();
    });
  });
  $("#sheet-save-btn").addEventListener("click", saveDraftTask);
  $$(".postpone-btn").forEach((el) => {
    el.addEventListener("click", () => postponeTask(el.dataset.postpone));
  });
}

// 編集中タスクの日付だけを即時更新して先送りする（他の未保存の編集内容は保存しない）。
async function postponeTask(kind) {
  const taskId = state.sheet.editingId;
  if (!taskId) return;
  const today = todayStr();
  const newDate =
    kind === "1d" ? addDays(today, 1) : kind === "1w" ? addDays(today, 7) : addMonths(today, 1);
  try {
    await updateTask(taskId, { date: newDate });
  } catch (err) {
    console.error("先送りに失敗:", err);
    return;
  }
  closeSheet();
}

// タスク編集シート内「プロジェクト」欄のピッカー。日付ピッカーと同様、
// 一覧から1つ選ぶ体験にするため、タップ巡回方式をやめて選択肢を並べる。
function openProjectPicker() {
  const projNames = ["なし", ...state.projects.map((p) => p.title)];
  const projColors = ["rgba(var(--line-rgb),0.25)", ...state.projects.map((p) => p.color)];
  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  const rows = projNames
    .map(
      (name, i) => `
      <div class="picker-row${i === state.sheet.draft.projectIndex ? " picker-row-active" : ""}" data-picker-idx="${i}">
        <div class="proj-dot" style="background:${projColors[i]}"></div>
        <div class="picker-row-label">${escapeHtml(name)}</div>
      </div>`
    )
    .join("");
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">プロジェクトを選択</div>
      <div class="picker-list">${rows}</div>
    </div>`;
  overlay.querySelectorAll("[data-picker-idx]").forEach((el) => {
    el.addEventListener("click", () => {
      state.sheet.draft.projectIndex = Number(el.dataset.pickerIdx);
      overlay.remove();
      renderSheet();
    });
  });
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById("app-root").appendChild(overlay);
}

// タスク編集シート内「繰り返し」欄のピッカー。以前はタップのたびに値が切り替わる方式で、
// 欄に触れただけで意図せず繰り返しタスクになっていたため、一覧から選んだときだけ変わるようにした。
function openRepeatPicker() {
  const d = state.sheet.draft;
  const current = d.repeat;
  const isWeekly = current.type === "weekly";
  // 「毎週」を初めて選ぶときは、タスクの日付の曜日を選択済みにしておく
  const days = new Set(
    isWeekly && current.days.length ? current.days : [new Date((d.date || todayStr()) + "T00:00:00").getDay()]
  );
  const overlay = document.createElement("div");
  overlay.className = "confirm-overlay";
  const rows = REPEAT_OPTIONS.map((r, i) => {
    const active = r.type === current.type && r.interval === current.interval;
    return `
      <div class="picker-row${active ? " picker-row-active" : ""}" data-repeat-idx="${i}">
        <div class="picker-row-label">${repeatToLabel(r) || "なし"}</div>
      </div>`;
  }).join("");
  const dayButtons = ["日", "月", "火", "水", "木", "金", "土"]
    .map((label, i) => `<button type="button" class="priority-opt repeat-day" data-repeat-day="${i}" aria-label="${label}曜日">${label}</button>`)
    .join("");
  overlay.innerHTML = `
    <div class="confirm-sheet">
      <div class="confirm-title">繰り返しを選択</div>
      <div class="picker-list">
        ${rows}
        <div class="picker-row${isWeekly ? " picker-row-active" : ""}" data-repeat-weekly>
          <div class="picker-row-label">毎週（曜日を選ぶ）</div>
        </div>
        <div class="repeat-weekly-panel" ${isWeekly ? "" : "hidden"}>
          <div class="repeat-days">${dayButtons}</div>
          <button type="button" class="confirm-btn-delete confirm-btn-primary" data-repeat-apply></button>
        </div>
      </div>
      <button type="button" class="confirm-btn-cancel">キャンセル</button>
    </div>`;

  const choose = (repeat) => {
    d.repeat = repeat;
    overlay.remove();
    renderSheet();
  };
  const weeklyRepeat = () => ({ type: "weekly", days: [...days].sort(), interval: 0 });
  const applyBtn = overlay.querySelector("[data-repeat-apply]");
  const refreshDays = () => {
    overlay.querySelectorAll("[data-repeat-day]").forEach((el) => {
      const on = days.has(Number(el.dataset.repeatDay));
      el.classList.toggle("priority-opt-active", on);
      el.setAttribute("aria-pressed", String(on));
    });
    applyBtn.disabled = days.size === 0;
    applyBtn.textContent = days.size ? `${repeatToLabel(weeklyRepeat())}に設定` : "曜日を選んでください";
  };
  refreshDays();

  overlay.querySelectorAll("[data-repeat-idx]").forEach((el) => {
    el.addEventListener("click", () => choose(REPEAT_OPTIONS[Number(el.dataset.repeatIdx)]));
  });
  // 「毎週」は曜日欄を開くだけで、「設定」を押すまで確定しない
  overlay.querySelector("[data-repeat-weekly]").addEventListener("click", () => {
    const panel = overlay.querySelector(".repeat-weekly-panel");
    panel.hidden = false;
    panel.scrollIntoView({ block: "nearest" });
  });
  overlay.querySelectorAll("[data-repeat-day]").forEach((el) => {
    el.addEventListener("click", () => {
      const day = Number(el.dataset.repeatDay);
      if (!days.delete(day)) days.add(day);
      refreshDays();
    });
  });
  applyBtn.addEventListener("click", () => choose(weeklyRepeat()));
  overlay.querySelector(".confirm-btn-cancel").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById("app-root").appendChild(overlay);
}

// draftをFirestoreに書き込む。成功すればtrueを返す。
async function commitDraft() {
  const d = state.sheet.draft;
  if (!d.title || !d.title.trim()) {
    flash("タイトルを入力してください");
    return false;
  }
  const projIdx = d.projectIndex;
  const projectId = projIdx > 0 ? state.projects[projIdx - 1].id : null;
  const payload = {
    title: d.title.trim(),
    date: d.date || null,
    projectId,
    priority: d.priority === "extra" ? "extra" : "today",
    repeat: d.repeat,
  };
  if (state.sheet.editingId) {
    await updateTask(state.sheet.editingId, payload);
    flash("タスクを更新しました");
  } else {
    await addTask(payload);
    flash("タスクを追加しました");
  }
  return true;
}

async function saveDraftTask() {
  if (await commitDraft()) closeSheet();
}

// Enter キーで保存して連続入力。シートは閉じず、タイトルだけクリアして
// 日付・プロジェクト・優先度は維持する。繰り返しだけは「なし」に戻す
// （残すと、1件だけのつもりの設定が後続のタスク全部に付いてしまうため）。
async function saveDraftAndContinue() {
  if (state.sheet.editingId) {
    // 編集モード中はEnterで通常保存（次へではなく確定）
    if (await commitDraft()) closeSheet();
    return;
  }
  if (!(await commitDraft())) return;
  state.sheet.draft = { ...state.sheet.draft, title: "", repeat: REPEAT_OPTIONS[0] };
  renderSheet(); // animate-in なしで再描画
  $("#draft-title-input")?.focus();
}

// ---------- 日付またぎの追従 ----------
// 今日タブは常に state.selectedDate が「今日」を指す前提で動いている。
// PWAを日をまたいで開きっぱなしにすると selectedDate が前日のまま固まり、
// carryOverOverdueTasks が date を新しい今日に書き換えても表示フィルタ
// (selectedDate)とズレて消えて見える問題があったため、日付変化を検知したら
// selectedDate を更新し、引き継ぎ判定もやり直す。
let lastKnownToday = todayStr();
function syncSelectedDateToToday() {
  const today = todayStr();
  if (lastKnownToday === today) return;
  lastKnownToday = today;
  carryOverOverdueTasks();
  state.selectedDate = today;
  if (state.view === "today") renderScreen();
}
setInterval(syncSelectedDateToToday, 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncSelectedDateToToday();
});

// ---------- init ----------
captureImportLink();
// 開いたままのタブのURL欄に取り込みリンクを貼った場合はリロードされずハッシュだけ変わる
window.addEventListener("hashchange", () => {
  if (!location.hash.startsWith("#import=")) return;
  captureImportLink();
  importModalShown = false;
  maybeOpenImportModal();
});
updateTabBar();
