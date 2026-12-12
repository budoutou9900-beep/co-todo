import { hexToRgb, escapeHtml } from "./utils.js";
import { isRedesignTheme, themedColor } from "./themes.js";

const NEUTRAL = "#5a5a72"; // プロジェクト未紐付けタスクの色（薄いグレー）

function checkSvg() {
  return `<svg width="13" height="11" viewBox="0 0 11 9" fill="none"><path d="M1 4.5l3 3 6-6.5" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="stroke:var(--on-fill);stroke-dasharray:14;animation:checkdraw .35s ease forwards"/></svg>`;
}

// プロジェクトに紐付いていればプロジェクト色、なければグレー
function colorOf(task, projectMap) {
  const p = task.projectId ? projectMap.get(task.projectId) : null;
  return p?.color || NEUTRAL;
}

// 並び替え用のソートキー: order が明示されていればそれ、無ければ createdAt
export function taskSortKey(t) {
  return typeof t.order === "number" ? t.order : t.createdAt?.toMillis ? t.createdAt.toMillis() : 0;
}

function renderTaskCard(t, projectMap) {
  const color = colorOf(t, projectMap);
  const [r, g, b] = hexToRgb(color);
  const project = t.projectId ? projectMap.get(t.projectId) : null;
  const cardStyle = `background:rgba(${r},${g},${b},${t.done ? 0.05 : 0.1});border-left:2.5px solid ${
    t.done ? `rgba(${r},${g},${b},0.4)` : color
  };`;
  const checkStyle = t.done
    ? `background:${color};box-shadow:0 0 12px rgba(${r},${g},${b},0.6)`
    : `border:1.6px solid rgba(${r},${g},${b},0.45)`;
  const titleStyle = t.done
    ? "color:rgba(var(--text-rgb),0.4);text-decoration:line-through;text-decoration-color:rgba(var(--accent-rgb),0.4)"
    : "color:var(--text)";
  const projChip = project
    ? `<span class="task-proj-chip proj-name" style="background:rgba(${r},${g},${b},0.16);color:${color}">${escapeHtml(project.title)}</span>`
    : "";
  const repeatChip = t.repeat && t.repeat.type !== "none" ? `<span class="task-repeat-icon">↻</span>` : "";
  const priority = t.priority === "extra" ? "extra" : "today";
  return `
      <div class="task-row" data-task-id="${t.id}" data-sort-key="${taskSortKey(t)}" data-priority="${priority}">
        <div class="task-card task-card-1line" style="${cardStyle}">
          <div class="task-check" style="${checkStyle}">${t.done ? checkSvg() : ""}</div>
          <div class="task-title-1line" style="${titleStyle}">${escapeHtml(t.title)}</div>
          ${repeatChip}
          ${projChip}
          <span class="drag-handle" aria-hidden="true">⋮⋮</span>
        </div>
      </div>`;
}

// 刷新案テーマ用のタスク行。色は --pc（テーマに合わせて補正したプロジェクト色）だけ渡し、
// 見た目は css/style.css の html[data-theme] 側に任せる。クラス名・DOM構造は
// drag.js / swipe.js / クリック処理が依存しているので既存の行と同じにしている。
// pos: グループ（枠で囲む見た目）の先頭・末尾を表す " rd-first" / " rd-last"
function renderTaskRowRd(t, projectMap, pos = "") {
  const color = themedColor(colorOf(t, projectMap));
  const project = t.projectId ? projectMap.get(t.projectId) : null;
  const label = project ? `<span class="rd-label"><span class="rd-dot"></span><span class="rd-label-text proj-name">${escapeHtml(project.title)}</span></span>` : "";
  const repeatChip = t.repeat && t.repeat.type !== "none" ? `<span class="task-repeat-icon">↻</span>` : "";
  const priority = t.priority === "extra" ? "extra" : "today";
  return `
      <div class="task-row rd-row${pos}${t.done ? " rd-done" : ""}" data-task-id="${t.id}" data-sort-key="${taskSortKey(t)}" data-priority="${priority}">
        <div class="task-card task-card-1line" style="--pc:${color}">
          <div class="task-check">${t.done ? checkSvg() : ""}</div>
          <div class="task-title-1line">${escapeHtml(t.title)}</div>
          ${repeatChip}
          ${label}
          <span class="drag-handle" aria-hidden="true">⋮⋮</span>
        </div>
      </div>`;
}

// 刷新案テーマの予定マーク。縦棒だとタスクの丸と並んだときに予定だと分かりにくかったので、
// デフォルトテーマと同じカレンダーアイコンにした（色は --pc、SVG属性には var() が効かないので style で指定）
export function rdCalIcon() {
  return `<div class="rd-cal-icon"><svg width="12" height="12" viewBox="0 0 22 22" fill="none"><rect x="3" y="5" width="16" height="14" rx="2" stroke-width="1.9" style="stroke:var(--pc)"/><path d="M3 9h16M8 3v4M14 3v4" stroke-width="1.9" stroke-linecap="round" style="stroke:var(--pc)"/></svg></div>`;
}

function renderCalEventRowRd(ev, pos = "") {
  const color = ev.color ? themedColor(ev.color) : "var(--cal)";
  return `
      <div class="task-row cal-event-row rd-row${pos}" data-sort-key="${calSortKey(ev)}" data-priority="today" style="cursor:default">
        <div class="task-card task-card-1line" style="--pc:${color}">
          ${rdCalIcon()}
          <div class="task-title-1line">${escapeHtml(ev.summary)}</div>
          <span class="rd-label">${calEventTimeLabel(ev)}</span>
        </div>
      </div>`;
}

// 一続きの行に先頭・末尾の印を付ける（枠で囲むテーマで角丸・区切り線を出すため）
function rowPos(i, n) {
  return (i === 0 ? " rd-first" : "") + (i === n - 1 ? " rd-last" : "");
}

const CAL_COLOR_FALLBACK = "78,197,212"; // カレンダー色が取得できない場合のフォールバック（シアン）

function hm(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function calEventTimeLabel(ev) {
  if (ev.allDay) return "終日";
  const s = hm(ev.start);
  const e = ev.end ? hm(ev.end) : null;
  return e ? `${s}–${e}` : s;
}

// カレンダー予定のソートキー: 終日は最上部固定、時刻ありは開始時刻のepoch ms
function calSortKey(ev) {
  if (ev.allDay) return -Infinity;
  return new Date(ev.start).getTime();
}

function renderCalEventCard(ev) {
  const rgb = ev.color ? hexToRgb(ev.color).join(",") : CAL_COLOR_FALLBACK;
  return `
      <div class="task-row cal-event-row" data-sort-key="${calSortKey(ev)}" data-priority="today" style="cursor:default">
        <div class="task-card task-card-1line" style="background:rgba(${rgb},0.08);border-left:2.5px solid rgb(${rgb});">
          <div class="task-check" style="border:none;background:rgba(${rgb},0.16)">
            <svg width="14" height="14" viewBox="0 0 22 22" fill="none"><rect x="3" y="5" width="16" height="14" rx="2" stroke="rgb(${rgb})" stroke-width="1.6"/><path d="M3 9h16M8 3v4M14 3v4" stroke="rgb(${rgb})" stroke-width="1.6" stroke-linecap="round"/></svg>
          </div>
          <div class="task-title-1line" style="color:var(--text)">${escapeHtml(ev.summary)}</div>
          <span class="task-proj-chip" style="background:rgba(${rgb},0.16);color:rgb(${rgb})">${calEventTimeLabel(ev)}</span>
        </div>
      </div>`;
}

// 1日分の未完了タスクと予定を、タイムラインと同じ順（予定と「今日中」タスクをソートキーで混在 →
// +αタスク）に並べた [{ kind: "cal" | "task", data }] を返す。今週ビューも日付詳細での並び替え結果を
// そのまま反映できるよう、この順序の決め方を共有している。
export function orderDayItems(undoneTasks, calEvents = []) {
  const merged = [
    ...calEvents.map((ev) => ({ kind: "cal", key: calSortKey(ev), data: ev })),
    ...undoneTasks.filter((t) => t.priority !== "extra").map((t) => ({ kind: "task", key: taskSortKey(t), data: t })),
  ].sort((a, b) => a.key - b.key);
  const extras = undoneTasks
    .filter((t) => t.priority === "extra")
    .sort((a, b) => taskSortKey(a) - taskSortKey(b))
    .map((t) => ({ kind: "task", data: t }));
  return [...merged, ...extras];
}

export function repeatToLabel(repeat) {
  if (!repeat || repeat.type === "none") return null;
  if (repeat.type === "interval") return repeat.interval === 1 ? "毎日" : `${repeat.interval}日ごと`;
  if (repeat.type === "weekly") {
    const dows = ["日", "月", "火", "水", "木", "金", "土"];
    return "毎週 " + (repeat.days || []).map((d) => dows[d]).join("・") + "曜";
  }
  return null;
}

// 並び順:
//   - カレンダーの終日予定が一番上
//   - 次にカレンダーの時刻予定（時刻順）
//   - 未完了タスク（order 昇順 = 入れた順 / 手動並び替え順）
//   - 完了タスクは折りたたみ「完了済み」セクションにまとめて下部へ
export function renderTodayTimeline(tasks, calEvents = [], projects = [], doneCollapsed = true) {
  if (isRedesignTheme()) return renderTodayTimelineRd(tasks, calEvents, projects, doneCollapsed);
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const undone = tasks.filter((t) => !t.done);
  const todayUndone = undone.filter((t) => t.priority !== "extra");
  const extraUndone = undone.filter((t) => t.priority === "extra");
  const done = tasks.filter((t) => t.done).sort((a, b) => taskSortKey(a) - taskSortKey(b));

  // 「今日中」タスクとカレンダー予定を1つのリストに統合し、ソートキー昇順で並べる。
  // これにより「予定と予定の間」にタスクを配置できる（並び替えで order を更新）。
  // 終日予定は -Infinity で常に最上部。「+α」タスクは別セクションに分離。
  const merged = [
    ...calEvents.map((ev) => ({ kind: "cal", key: calSortKey(ev), data: ev })),
    ...todayUndone.map((t) => ({ kind: "task", key: taskSortKey(t), data: t })),
  ].sort((a, b) => a.key - b.key);

  const parts = merged.map((item) =>
    item.kind === "cal" ? renderCalEventCard(item.data) : renderTaskCard(item.data, projectMap)
  );

  parts.push(`<div class="extra-section-header"><span class="extra-section-title">+α</span></div>`);
  if (extraUndone.length) {
    parts.push(
      ...extraUndone
        .sort((a, b) => taskSortKey(a) - taskSortKey(b))
        .map((t) => renderTaskCard(t, projectMap))
    );
  } else {
    // +αが0件でもドラッグの受け皿になるよう、data-task-id無し（ドラッグ開始対象外）の
    // .task-row を置く。drag.js の隣接行判定にはこの行も含まれるため、
    // ここへドロップすると priority: "extra" を継承できる。
    parts.push(
      '<div class="task-row extra-drop-zone" data-priority="extra" data-sort-key="Infinity"><div class="empty-state extra-empty">+αのタスクはありません</div></div>'
    );
  }

  if (done.length) {
    parts.push(`
      <div class="done-section-header" id="done-section-toggle">
        <span class="done-section-title">完了済みタスク</span>
        <span class="done-section-count">${done.length}</span>
        <span class="done-section-chevron${doneCollapsed ? "" : " open"}">▾</span>
      </div>`);
    if (!doneCollapsed) {
      parts.push(`<div class="done-section-list">${done
        .map((t) => renderTaskCard(t, projectMap))
        .join("")}</div>`);
    }
  }
  return parts.join("");
}

// 刷新案テーマ版。並び順・セクション構成・ドラッグ用の属性は既存版と同じで、文言と行の見た目だけ違う。
function renderTodayTimelineRd(tasks, calEvents, projects, doneCollapsed) {
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const undone = tasks.filter((t) => !t.done);
  const todayUndone = undone.filter((t) => t.priority !== "extra");
  const extraUndone = undone
    .filter((t) => t.priority === "extra")
    .sort((a, b) => taskSortKey(a) - taskSortKey(b));
  const done = tasks.filter((t) => t.done).sort((a, b) => taskSortKey(a) - taskSortKey(b));
  const merged = [
    ...calEvents.map((ev) => ({ kind: "cal", key: calSortKey(ev), data: ev })),
    ...todayUndone.map((t) => ({ kind: "task", key: taskSortKey(t), data: t })),
  ].sort((a, b) => a.key - b.key);

  const parts = merged.map((item, i) => {
    const pos = rowPos(i, merged.length);
    return item.kind === "cal" ? renderCalEventRowRd(item.data, pos) : renderTaskRowRd(item.data, projectMap, pos);
  });

  // 見出しの文言はテーマで違う（葡萄だけ「+α」）。両方出してCSSで片方を隠す
  parts.push(
    `<div class="extra-section-header"><span class="extra-section-title"><span class="rd-extra-long">余裕があれば</span><span class="rd-extra-short">+α</span></span></div>`
  );
  if (extraUndone.length) {
    parts.push(...extraUndone.map((t, i) => renderTaskRowRd(t, projectMap, rowPos(i, extraUndone.length))));
  } else {
    parts.push(
      '<div class="task-row extra-drop-zone" data-priority="extra" data-sort-key="Infinity"><div class="empty-state extra-empty">なし</div></div>'
    );
  }

  if (done.length) {
    parts.push(`
      <div class="done-section-header" id="done-section-toggle">
        <span class="done-section-title">完了済み</span>
        <span class="done-section-count">${done.length}</span>
        <span class="done-section-chevron${doneCollapsed ? "" : " open"}">›</span>
      </div>`);
    if (!doneCollapsed) {
      parts.push(`<div class="done-section-list">${done.map((t) => renderTaskRowRd(t, projectMap)).join("")}</div>`);
    }
  }
  return parts.join("");
}
