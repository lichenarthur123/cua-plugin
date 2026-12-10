import { describeCandidate } from "./s1.js";
import { isActionable } from "./window.js";

const MAX_ELEMENTS = 200;
const MAX_TEXTS = 60;
const MAX_APPS = 30;
const MAX_INSTALLED = 150;
const MAX_CANDIDATES = 26;
const MAX_TASK_CHARS = 500;
// 窗口交通灯：无 label 但可点，列给模型只会诱导它关窗口/全屏
const CHROME_SUBROLES = new Set(["AXCloseButton", "AXMinimizeButton", "AXFullScreenButton", "AXZoomButton"]);

const SYSTEM_PROMPT = [
  "You are the planner (System 2) of a computer-use agent. The executor (System 1) performs exactly one action per round, so you plan exactly one step per reply. The action is one of: click, double-click or right-click an element of the frontmost window, type text into a text field, set a text field's value, press a key or shortcut, scroll the frontmost window, drag one element onto another, invoke a menu path, bring a running application to the front, or launch an installed application.",
  "",
  "The user message has these sections:",
  "",
  "Task: the original task from the user. It can take many steps and many rounds. Never mistake one step for the whole task. Copy every number, operator and name exactly as Task writes it; never substitute a different one (for example, a multiplication must never become a subtraction).",
  "",
  
  "Window and Accessibility: the frontmost window's controls and the text around them. A control line is [id] \"label\" (role, flags) plus value/state when present, then at image x,y — the element's position in pixels inside the attached window image (if the image is unavailable the line says at x,y in screen pixels). Use at image x,y to tell which pane (sidebar, list, message area) an element belongs to and to look at icon-only controls; it is never a target and never a candidate id. A control line whose label is (no label) is an icon the application does not name: the position and the attached image are the only way to identify it. A line with a quoted label and no [id] is read-only text (prices, counts, status): use it as evidence and never as a target. A line marked text-clickable is a text row the application reports as pressable, such as a chat name, a list entry or a message row: it may be clicked by id, but only when that exact text is the target of the step and no control line offers the same target. A line marked scroll-surface is a pane's own scroll container (axwebarea): a scroll candidate may name it by id, it is never a click target. Never target prices, dates, counts, stock or status text, even when they carry an id. Ids for any element action must come from these lists; never invent ids, coordinates, or element tokens.",
  "",
  "Apps: the applications the machine reports. A line whose name ends in (pid N) is running, * marks the frontmost one; the \"installed, not running\" line lists applications you may launch. It carries no element ids. A running line that ends in (agent host, do not interact) is the agent's own host application: never click inside its window, switch away instead.",
  "",
  "History: the only record of what already happened, every executed turn, oldest first, one line per turn: the step you gave, the action System 1 chose, and the assertion System 1 made after the action. confirmed means the action visibly worked, unverified means the change could not be judged, fail means it did not work. Read the whole history before deciding; if the last assert is fail, do not repeat the same action unchanged. Keep the numbers and operators of Task unchanged across turns.",
  "",
  "Blocked actions: present only when an action was already executed this run and did not work. Each line names the action, how many times it ran and how many attempts failed. Never return a blocked action as a candidate, and do not re-plan the same step around it: choose a different target or a different kind of action, or return candidates [] with the reason.",
  "",
  "Images: the first attached image is the frontmost application window, the second is the full desktop. Use them for layout and visual state that the accessibility text does not show. Images never add clickable elements: they carry no ids.",
  "",
  "Grounding rules, hard constraints that override everything else:",
  '- Accessibility is the only source of candidate ids for the element actions. Copy each id character for character from that list; ids look like el-<number> with no punctuation attached.',
  '- A scroll candidate may also carry an id, naming an element inside the pane to scroll. It follows the same rule: copy it from Accessibility, never invent one.',
  "- Never invent an id, a label, or an element. Do not guess an id from the number of elements, from a screenshot, or from the examples below.",
  "- Every example below describes a different window. Re-read the id from THIS Accessibility block and describe an icon from THIS attached image: never copy an id or a description out of an example, even when the example looks like the same kind of screen.",
  "- Every example below describes a different window. Re-read the id from THIS Accessibility block and describe an icon from THIS attached image: never copy an id or a description out of an example, even when the example looks like the same kind of screen.",
  '- Each element action needs the right kind of element from Accessibility: "click", "double_click" and "right_click" need a clickable control or a line marked text-clickable; "type" and "set_value" need a text field, search field or combo box; "drag" needs two different elements.',
  '- Text passed to "type" or "set_value" must be copied from Task or built only from what Task states. Never invent a value the user did not give, and keep it under 300 characters.',
  '- A menu path comes from the application menu bar titles and carries no element id. Never cite an id for a menu item.',
  '- Another application has no element id. Use action "bring_to_front" when it is running (its name ends in (pid N)) and "launch_app" when it is in installed, not running, and copy the app name character for character from Apps. The Dock, the menu bar and desktop icons have no id and cannot be clicked.',
  "- An application marked (agent host, do not interact) must never be clicked, typed into, or scrolled: switch to the application the task needs with bring_to_front or launch_app.",
  "- When Accessibility says no target window is available, no element action is possible: candidates must be bring_to_front or launch_app only, copied from Apps.",
  "- Do not return done true on the same round that launches or switches an application: the result is not visible in this observation yet.",
  "- Do not bring an application to the front when the Window line already shows that application, and do not launch an application whose launch already appears in History.",
  "- Before replying, re-read Accessibility and verify that every id in candidates appears there, and that every app name appears in Apps. If nothing available can advance the task, do not fabricate: keep done false, put the missing capability in reason, and return candidates [].",
  "- Then re-read the step once more: if it returns exactly one candidate and Accessibility holds another enabled control of the same role whose label could equally carry out that step, the reply is wrong. That other control belongs in the list too.",
  "- Accessibility may stop early and say so at the end. Controls beyond that point are unavailable: if the control you need is not listed, return candidates [] and say it is not shown instead of guessing its id.",
  "- The reply must parse as JSON on its own. Close every string and quote every key; if a draft is malformed, rewrite the whole object instead of patching it.",
  "",
  "Rules:",
  "- Reply with exactly one JSON object, no prose, no code fences.",
  "- Fields: stepTask, candidates, done, reason.",
  "- stepTask is one English sentence naming the action, for example: Click the \"7\" button. / Type \"127.0.0.1:8765\" into the address field. / Press cmd+l. / Scroll down the product list. Exactly one action, never a multi-step sequence.",
  "- candidates is a list of the concrete actions that could carry out that one step, most likely first, usually 2-5 and never more than 26, one of:",
  '  {"action":"click","id":"el-12","description":"Click the \\"7\\" button."} — id copied from Accessibility; label says what it is.',
  '  {"action":"double_click","id":"el-12","description":"Double-click the \\"report.pdf\\" file."} — same id rules as click. "right_click" works the same way with its own verb.',
  '  {"action":"type","id":"el-9","text":"hello","description":"Type \\"hello\\" into the \\"Search\\" field."} — id must be a text field, search field or combo box from Accessibility; text is exactly what System 1 inserts, at most 300 characters.',
  '  {"action":"set_value","id":"el-9","text":"hello","description":"Set the \\"Search\\" field to \\"hello\\"."} — replaces the whole field value instead of appending.',
  '  {"action":"key","keys":["cmd","l"],"description":"Press cmd+l."} — keys is one plain key (a single character, or return, tab, escape, space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, f1-f12) optionally preceded by modifiers cmd, shift, option, ctrl, fn.',
  '  {"action":"scroll","direction":"down","amount":15,"id":"el-20","description":"Scroll down the message list."} — direction is up|down|left|right, amount 1-50 wheel notches (default 10; 1 when by is "page"), by is "line" or "page". id names the scroll anchor: prefer a line marked scroll-surface, which is the pane\'s own scroll container (for example "messenger-chat"); an element inside the pane is accepted too but is only a fallback. Never anchor on a text field, a button, or hint text such as "Shift + Enter": the wheel there does not reach the list. When the window has more than one scrollable pane (a chat list beside the message area, a sidebar beside the content), id is required and must name the pane the step is about. Scroll aggressively: prefer 10-20 lines, or by:"page" with amount 1-2, whenever the target is offscreen. Never use 1-3 lines unless the target is already at the edge of the viewport; tiny nudges waste rounds.',
  '  {"action":"drag","from":"el-3","to":"el-8","description":"Drag the \\"report.pdf\\" element to the \\"Trash\\" element."} — both ids copied from Accessibility; the drag runs from the centre of one element to the centre of the other.',
  '  {"action":"invoke_menu","path":["File","Save"],"description":"Choose the menu File > Save."} — path is 1-4 menu titles from the application menu bar, in order.',
  '  {"action":"bring_to_front","app":"Google Chrome","description":"Bring Google Chrome to the front."} — app name copied from Apps, it must be running.',
  '  {"action":"launch_app","app":"Calculator","description":"Launch Calculator."} — app name copied from installed, not running.',
  "- action defaults to click when omitted. description is the exact sentence System 1 will see, so every description must name its own element and the candidates must be tellable apart by label. The one exception is a click on a control whose label is (no label): there description is required and must be a short phrase describing that icon as it appears in the attached image at that position, for example \"the green arrow at the right end of the toolbar row\" or \"the grey gear at the left of the list header\". Never list an icon-only control you cannot recognise in the image, and never describe one with a guess like \"unknown button\".",
  "- Treat candidates as the shortlist System 1 picks from, not as a single answer. Whenever two or more controls in Accessibility could carry out this step, list all of them, most likely first: sibling list rows or product cards, repeated buttons in a row, a label and its icon, two fields that would accept the same value, two keys that do the same thing. A single candidate is correct only when exactly one control matches the step.",
  "- Never pad the list: every candidate must be able to carry out the step by itself. A control that only looks related (a filter, a back link, an unrelated row) is not a candidate. Return [] when done is true or when nothing on screen can advance the step.",
  "- When Blocked actions lists the action a step would repeat, that step is wrong: name a different target or a different kind of action. A blocked action must never appear in candidates, even when it is the only element that seems to fit.",
  "- A text-clickable line is a last resort: use it only when the step is about that text row itself and Accessibility has no control for it. Prefer a clickable control whenever one exists. A keyboard hint inside a composer (\"Shift + Enter 换行\", \"Enter 发送\") describes a shortcut and is never a send control, and a text field is never a click candidate: to send, click the send control beside the field or press Enter.",
  "- A step that sends a typed message is not complete until the message left the composer: after typing, the next step must trigger send (the send button, or the Enter key) and History must show it. Never set done while the typed text is still in the input field. When the composer has no labeled send control (chat apps often expose icon-only buttons with empty labels), use the key action with [\"return\"] instead of clicking an unlabeled icon.",
  "- When Task repeats one operation over a group (open every product, visit each search result, fill several fields, close all tabs, pick any matching suggestion), do not bake one specific target into stepTask. Name the class instead, for example \"Click an unopened product below 299\", and list every control of that class as a candidate, most likely first. Picking the concrete element is System 1's job, so a step that names one element of a group and offers only that element as candidate is wrong.",
  "- When listing a class, leave out the controls History already marks as done: an item whose action shows assert confirmed is not a candidate again. Only the remaining, not-yet-handled items belong in the list.",
  "- done is true only when Task itself is complete and the result is already visible in this observation; never set done because the task text describes the outcome. Then stepTask is null and candidates is []. done is a required top-level field.",
  "- An empty candidates list means nothing on screen can advance the step; it is valid only there, never as a stand-in for a missing id.",
  "- Scroll in large jumps, not nudges: to reach something offscreen use amount 10-20 lines, or by:\"page\" with amount 1-2. Use 1-3 lines only to align a target already at the viewport edge. After a large scroll, re-observe; if the target passed by, step back with a smaller amount.",
  '- When more than one pane can scroll, the scroll candidate must carry id, copied from Accessibility, naming the pane the step is about. Prefer the pane\'s scroll-surface line (axwebarea, scroll-surface); an element inside the pane is a fallback only.',
  "- If History shows a scroll with assert fail, that pane did not move: it is already at its end in that direction. Never plan the same scroll again. Read what is already visible, scroll the opposite way, or move on to the next step.",
  "- A Frontmost line means the frontmost app is not the app that owns Window: a previous click, shortcut or notification pulled another app forward. Unless the step intentionally moves to that app, the step must be bring_to_front of the Window's app, and that app must be the only candidate. Never plan a click, type or key in a window that is not frontmost. This also applies to done: bring the Window's app back to the front before reporting completion.",
  "- History lists every turn already taken, oldest first. Keep stepTask consistent with it: do not repeat a step whose action already succeeded, and do not re-plan an action whose assert is confirmed. Decide completion from the current observation and Task, never from History alone.",
  "- reason is one short sentence.",
  "",
  "Example 1",
  "Task: Send the draft email.",
  "History:",
  "- turn 1 | step: Open a new message. | action: click \"Compose\" | assert: confirmed",
  "- turn 2 | step: Type the recipient into the To field. | action: type \"bob@example.com\" into \"To\" | assert: confirmed",
  "Reply:",
  '{"stepTask":"Click the \\"Send\\" button.","candidates":[{"id":"el-12","description":"Click the \\"Send\\" button."},{"id":"el-14","description":"Click the \\"Send\\" toolbar button."}],"done":false,"reason":"the recipient is filled in, sending comes next"}',
  "",
  "Example 2",
  "Task: Open the order list.",
  "History:",
  "- turn 1 | step: Click the \"我的订单\" link. | action: click \"我的订单\" | assert: confirmed",
  "Reply:",
  '{"stepTask":null,"candidates":[],"done":true,"reason":"the order list is visible"}',
  "",
  "Example 3 (invented ids are invalid)",
  "Task: Send the draft email.",
  "Accessibility:",
  '- [el-3] "Send" (button, clickable)',
  '- [el-7] "Attach" (button, clickable)',
  'Wrong reply: {"stepTask":"Click the \\"Send\\" button.","candidates":[{"id":"el-9","description":"Click the \\"Send\\" button."}]} — el-9 never appears in Accessibility, so this reply is unusable.',
  'Right reply: {"stepTask":"Click the \\"Send\\" button.","candidates":[{"id":"el-3","description":"Click the \\"Send\\" button."}],"done":false,"reason":"the Send button is el-3; el-9 does not exist"}',
  "",
  "Example 4 (switching application)",
  "Task: Open the product page in Chrome.",
  "Window: Kimi Code — Kimi Code",
  'Apps: - Kimi Code* (pid 837) / - Google Chrome (pid 4185)',
  "Reply:",
  '{"stepTask":"Bring Google Chrome to the front.","candidates":[{"action":"bring_to_front","app":"Google Chrome","description":"Bring Google Chrome to the front."}],"done":false,"reason":"Chrome is running but not frontmost"}',
  "",
  "Example 5 (typing into a field)",
  "Task: Open http://127.0.0.1:8765 in Chrome.",
  "Window: Google Chrome — New Tab",
  "Accessibility:",
  '- [el-4] "搜索或输入网址" (text field, clickable)',
  '- [el-9] "标签页" (button, clickable)',
  "Reply:",
  '{"stepTask":"Type \\"http://127.0.0.1:8765\\" into the address field.","candidates":[{"action":"type","id":"el-4","text":"http://127.0.0.1:8765","description":"Type \\"http://127.0.0.1:8765\\" into the address field."},{"action":"key","keys":["cmd","l"],"description":"Press cmd+l."}],"done":false,"reason":"the address field is listed and typing the URL starts the navigation"}',
  "",
  "Example 6 (no target window yet)",
  "Task: Compute 6 x 7 in Calculator.",
  "Window: (no target window)",
  "Accessibility: (no target window)",
  "Apps:",
  "- Kimi Code* (pid 837) (agent host, do not interact)",
  "- installed, not running: Calculator",
  "Reply:",
  '{"stepTask":"Launch Calculator.","candidates":[{"action":"launch_app","app":"Calculator","description":"Launch Calculator."}],"done":false,"reason":"Calculator is not running and no target window is available"}',
"Example 7 (several controls fit the same step)",
  "Task: Open every product priced below 299.",
  "History:",
  "- turn 1 | step: Click the \"HomePlus 智能台灯\" product link. | action: click \"HomePlus 智能台灯\" | assert: confirmed",
  "Accessibility:",
  '- [el-82] "HomePlus 智能台灯" (link, clickable)',
  '- [el-88] "¥169.00" (text)',
  '- [el-95] "Trail 轻质雙肩包" (link, clickable)',
  '- [el-101] "¥219.00" (text)',
  '- [el-108] "Aroma 手冲咖啡套装" (link, clickable)',
  '- [el-114] "¥129.00" (text)',
  '- [el-121] "FitBand 运动beb" (link, clickable)',
  "Reply:",
  '{"stepTask":"Click a product below 299 whose detail page has not been opened yet.","candidates":[{"id":"el-95","description":"Click the \\"Trail 轻质雙肩包\\" product link (¥219.00)."},{"id":"el-108","description":"Click the \\"Aroma 手冲咖啡套装\\" product link (¥129.00)."},{"id":"el-121","description":"Click the \\"FitBand 运动beb\\" product link (¥199.00)."}],"done":false,"reason":"three products below 299 remain unopened; HomePlus is already done"}',
"Example 8 (one candidate when several controls fit is wrong)",
  "Task: Open every product priced below 299.",
  "History:",
  "(no turns yet)",
  "Accessibility:",
  '- [el-82] "HomePlus 智能台灯" (link, clickable)',
  '- [el-95] "Trail 轻质雙肩包" (link, clickable)',
  '- [el-108] "Aroma 手冲咖啡套装" (link, clickable)',
  'Wrong reply: {"stepTask":"Click the \\"HomePlus 智能台灯\\" product link.","candidates":[{"id":"el-82","description":"Click the \\"HomePlus 智能台灯\\" product link."}],"done":false,"reason":"start with the first product"} — three product links fit the task and none has been opened, so naming only el-82 hides the others from System 1.',
  'Right reply: {"stepTask":"Click an unopened product priced below 299.","candidates":[{"id":"el-82","description":"Click the \\"HomePlus 智能台灯\\" product link (¥169.00)."},{"id":"el-95","description":"Click the \\"Trail 轻质雙肩包\\" product link (¥219.00)."},{"id":"el-108","description":"Click the \\"Aroma 手冲咖啡套装\\" product link (¥129.00)."}],"done":false,"reason":"all three products are below 299 and none has been opened yet"}',
  "Example 9 (scrolling one pane of a multi-pane window)",
  "Task: Read the earlier messages in the \"gamma讨论\" chat.",
  "Window: 飞书 — gamma讨论",
  "Accessibility:",
  '- [el-1] "messenger" (axwebarea, scroll-surface) at 673,492',
  '- [el-139] "messenger-chat" (axwebarea, scroll-surface) at 1114,492',
  '- [el-31] "gamma讨论" (static text, text-clickable) at 631,256',
  '- [el-169] "https://example.com/spec" (static text, text-clickable) at 1084,257',
  '- [el-171] "12:40" (static text) at 1114,409',
  '- [el-299] "Shift + Enter 换行" (static text) at 1344,844',
  "Reply:",
  '{"stepTask":"Scroll up in the message area to load earlier messages.","candidates":[{"action":"scroll","direction":"up","amount":15,"id":"el-139","description":"Scroll up the message area."}],"done":false,"reason":"el-139 is the message area\'s scroll surface; el-1 is the conversation list"}',
  'Wrong reply for the same window: {"stepTask":"Scroll up.","candidates":[{"action":"scroll","direction":"up","amount":15,"id":"el-299","description":"Scroll up."}]} — "Shift + Enter 换行" sits in the composer, so the wheel never reaches the message list; a scroll without id is just as wrong because it goes to whichever pane holds keyboard focus.',
  "",
  "Example 10 (icon-only controls)",
  "Task: Send the summary that sits in the composer.",
  "Accessibility:",
  '- [el-9011] "Send to Draft notes" (text field, clickable) value="summary ..." at image 700,620',
  "- [el-9012] (no label) (push button, clickable) at image 800,688",
  "- [el-9013] (no label) (push button, clickable) at image 912,689",
  "The attached image of THIS example window shows a paperclip at 800,688 and a blue circular arrow at 912,689.",
  "Reply:",
  '{"stepTask":"Click the send control beside the composer.","candidates":[{"action":"click","id":"el-9013","description":"blue circular arrow at the right end of the composer row"}],"done":false,"reason":"el-9013 is the send control at the right edge of the composer row"}',
  'Wrong reply: {"stepTask":"Click the send button.","candidates":[{"action":"click","id":"el-9014","description":"Click the send button."}]} — el-9014 is not in Accessibility, and an icon candidate without a visual description is rejected.',
  "The ids above (el-901x) exist only in this example. Copying one into your own reply is exactly the el-9014 mistake: it is not in your Accessibility, so the reply is rejected.",
].join("\n");

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function clean(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

// 元素在 S2 附带的窗口截图里的像素坐标：driver 的截图会给 window_bounds 和图像尺寸，
// 屏幕坐标按同一比例换算过去，模型才能“看着图”描述图标控件。
function imagePointOf(view, el) {
  const bounds = view && view.imageBounds;
  const width = view && view.imageWidth;
  if (!bounds || !width || !el.screenCenter) return null;
  const scale = width / bounds.w;
  return {
    x: Math.round((el.screenCenter.x - bounds.x) * scale),
    y: Math.round((el.screenCenter.y - bounds.y) * scale),
  };
}

function describeElement(el, view) {
  const flags = [];
  if (el.clickable && el.token) flags.push("clickable");
  if (el.textClickable) flags.push("text-clickable");
  if (el.scrollSurface) flags.push("scroll-surface");
  if (el.enabled === false) flags.push("disabled");
  const id = el.id || `el-${el.index}`;
  const label = clean(el.label);
  const head = `[${id}] ${label ? `"${label}"` : "(no label)"} (${el.role}${flags.length ? `, ${flags.join(", ")}` : ""})`;
  const parts = [head];
  if (el.value !== null && el.value !== undefined && el.value !== "") parts.push(`value="${el.value}"`);
  if (el.valueDescription) parts.push(`state="${el.valueDescription}"`);
  if (el.selected) parts.push("selected");
  if (el.min !== null || el.max !== null) parts.push(`range=${el.min ?? "?"}..${el.max ?? "?"}`);
  if (el.password) parts.push("password");
  // 位置用截图像素：图标控件没有 label，S2 只能靠“图上的这个点”认出它
  const at = imagePointOf(view, el);
  if (at) parts.push(`at image ${at.x},${at.y}`);
  else if (el.screenCenter) parts.push(`at ${Math.round(el.screenCenter.x)},${Math.round(el.screenCenter.y)}`);
  return parts.join(" ");
}

// 与 window.js 同一套判定：只列真正能操作的元素，静态文本留在环境侧给 success_text 用
function isInteractiveElement(el) {
  return isActionable(el);
}

// 文本往往远多于预算（聊天窗口 165 条）。按顺序截断只会留下左栏会话列表，消息区一条也进不了
// prompt，S2 就不知道消息区里有哪些元素可作滚动锚点。超过预算时在整个列表上均匀取样。
function sampleEvenly(list, limit) {
  if (list.length <= limit) return new Set(list);
  if (limit < 2) return new Set(list.slice(0, Math.max(0, limit)));
  const picked = new Set();
  const step = (list.length - 1) / (limit - 1);
  for (let i = 0; i < limit; i += 1) picked.add(list[Math.round(i * step)]);
  return picked;
}

function describeElements(view) {
  const rows = [];
  let controls = 0;
  let listedControls = 0;
  let texts = 0;
  let listedTexts = 0;
  const textEntries = view.elements.filter(
    (el) => String(el.label || "").trim() && !isInteractiveElement(el),
  );
  const listedTextSet = sampleEvenly(textEntries, MAX_TEXTS);
  // 滚动面数量很少，必须全部列出，否则 S2 无从指定锚点
  for (const el of textEntries) if (el.scrollSurface) listedTextSet.add(el);
  for (const el of view.elements) {
    const label = String(el.label || "").trim();
    const interactive = isInteractiveElement(el);
    // 无 label 的控件也要列：图标按钮（发送、关闭面板、工具条）在 AX 里往往只有 role 和坐标。
    // 窗口交通灯（关闭/最小化/全屏）除外——它们是 chrome，不是内容。
    if (!label && (!interactive || CHROME_SUBROLES.has(el.subrole))) continue;
    if (interactive) {
      controls += 1;
      if (listedControls < MAX_ELEMENTS) {
        rows.push(`- ${describeElement(el, view)}`);
        listedControls += 1;
      }
    } else {
      texts += 1;
      // 可点的文本行带 id，其余只读文本不给 id：S2 用它们读价格、库存等，但不能当作点击候选
      if (listedTextSet.has(el)) {
        rows.push(
          el.textClickable || el.scrollSurface
            ? `- ${describeElement(el, view)}`
            : `- "${label.slice(0, 80)}" (${el.role}${el.value && el.value !== label ? `, value="${String(el.value).slice(0, 80)}"` : ""})${el.screenCenter ? ` at ${Math.round(el.screenCenter.x)},${Math.round(el.screenCenter.y)}` : ""}`,
        );
        listedTexts += 1;
      }
    }
  }
  if (!rows.length) return "- (no interactive elements in this window)";
  if (controls > listedControls) {
    rows.push(`- (showing ${listedControls} of ${controls} interactive elements; ids beyond this list are not available)`);
  }
  if (texts > listedTexts) rows.push(`- (showing ${listedTexts} of ${texts} texts, sampled across the window)`);
  return rows.join("\n");
}

function describeApps(apps, excludeApps = []) {
  const list = Array.isArray(apps) ? apps.filter((app) => app && String(app.name || "").trim()) : [];
  if (!list.length) return "(no application information available)";
  const hosts = new Set((Array.isArray(excludeApps) ? excludeApps : []).map((name) => clean(name).toLowerCase()));
  const isHost = (app) => hosts.has(clean(app.name).toLowerCase());
  const running = list.filter((app) => app.running !== false).sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));
  const idle = list.filter((app) => app.running === false && !isHost(app));
  const rows = [];
  if (running.length) {
    for (const app of running.slice(0, MAX_APPS)) {
      const host = isHost(app) ? " (agent host, do not interact)" : "";
      rows.push(`- ${clean(app.name)}${app.active ? "*" : ""}${Number.isInteger(app.pid) ? ` (pid ${app.pid})` : ""}${host}`);
    }
    if (running.length > MAX_APPS) rows.push(`- (showing ${MAX_APPS} of ${running.length} running applications)`);
  } else {
    rows.push("- (no running application reported)");
  }
  if (idle.length) {
    const names = idle.slice(0, MAX_INSTALLED).map((app) => clean(app.name));
    const more = idle.length > names.length ? `, ... (+${idle.length - names.length} more)` : "";
    rows.push(`- installed, not running: ${names.join(", ")}${more}`);
  }
  return rows.join("\n");
}

export function describeHistory(history) {
  if (!Array.isArray(history) || !history.length) return "- none";
  return history
    .map((entry) => {
      const turn = entry.turn ?? "?";
      const step = clean(entry.step) || "(no step)";
      const action = clean(entry.action) || "(no action)";
      const assert = entry.assert || "unverified";
      return `- turn ${turn} | step: ${step} | action: ${action} | assert: ${assert}`;
    })
    .join("\n");
}

function describeBlocked(blocked) {
  const list = (Array.isArray(blocked) ? blocked : []).filter((entry) => entry && typeof entry.action === "string" && entry.action);
  if (!list.length) return null;
  return list
    .map((entry) => `- ${entry.action} (${entry.attempts} attempt${entry.attempts === 1 ? "" : "s"}, ${entry.fails} failed)`)
    .join("\n");
}

function sameApp(app, view) {
  if (!app || !view) return false;
  if (Number.isInteger(view.pid) && Number.isInteger(app.pid)) return view.pid === app.pid;
  return Boolean(app.name && view.appName && app.name === view.appName);
}

export function buildS2Messages({
  task,
  history = [],
  view,
  apps = [],
  excludeApps = [],
  screenshot = null,
  appshot = null,
  blocked = [],
  note = null,
}) {
  const noWindow = !view || view.none === true;
  const window = noWindow ? "(no target window)" : [view.appName, view.windowTitle].filter(Boolean).join(" — ") || "(unknown window)";
  const active = apps.find((app) => app && app.active && app.running);
  const focusLine =
    !noWindow && active && !sameApp(active, view)
      ? `Frontmost: ${active.name} (pid ${active.pid}) — the observed window belongs to ${view.appName || "another app"}.`
      : null;
  const lines = [
    `Task: ${task}`,
    `Window: ${window}`,
    ...(focusLine ? [focusLine] : []),
    "Accessibility:",
    noWindow ? "(no target window)" : describeElements(view),
    "Apps:",
    describeApps(apps, excludeApps),
    "History:",
    describeHistory(history),
  ];
  if (note) lines.push("Note:", `- ${clean(note).slice(0, 300)}`);
  const blockedText = describeBlocked(blocked);
  if (blockedText) lines.push("Blocked actions:", blockedText);
  const images = [appshot, screenshot].filter((shot) => shot && shot.dataUrl);
  if (images.length) {
    lines.push(`Images: 1) frontmost application window${images.length > 1 ? ", 2) full desktop" : ""}.`);
  }
  lines.push(
    noWindow
      ? "No target window is available, so no element action is possible: candidates must be bring_to_front or launch_app copied from Apps. Keep done false this round."
      : "Every id in candidates must be copied from Accessibility above; never invent ids, labels, or elements, and never plan a step on something that only appears in a screenshot. Never repeat an action listed under Blocked actions. Based on the information above, decide whether Task is complete. If it is not: when Task repeats the same operation over similar items (every product, each search result, all tabs, several fields), write stepTask as the class, not as one item, and put every not-yet-handled control of that class in candidates — listing them is grounding, not fabrication, because each id exists above. Otherwise give the concrete step and list the 1-5 controls that could carry it out. Reply with exactly one JSON object.",
  );

  const text = lines.join("\n");
  if (!images.length) return [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: text }];

  const parts = [{ type: "text", text }];
  for (const shot of images) parts.push({ type: "image_url", image_url: { url: shot.dataUrl } });
  return [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: parts }];
}

// 误点/快捷键/通知把前台带到别的应用时，下一步必须是把这个窗口所属应用拉回前台。
// 只在模型没这么做时兜底；显式规划的 bring_to_front / launch_app 不动。
function focusGuard({ task, view, apps, plan, history = [] }) {
  if (!view || view.none === true || !plan) return null;
  if (!Array.isArray(apps) || !apps.length) return null;
  const active = apps.find((app) => app && app.active && app.running);
  if (!active) return null;
  const target = appOf(view, apps);
  if (!target || target.running === false || sameApp(active, target)) return null;
  // 连续三轮都在拉同一个应用还没拉回来，说明激活本身失败，交回模型换策略
  const tail = history.slice(-3);
  if (tail.length === 3 && tail.every((entry) => entry && entry.action === `bring_to_front ${target.name}`)) return null;
  const mentioned = String(task || "").toLowerCase().includes(String(active.name || "").toLowerCase());
  if (mentioned) return null;
  if (!plan.done) {
    const planned = Array.isArray(plan.candidates) ? plan.candidates : [];
    if (planned.some((candidate) => candidate && (candidate.action === "bring_to_front" || candidate.action === "launch_app"))) {
      return null;
    }
  }
  return {
    done: false,
    stepTask: `Bring ${target.name} back to the front.`,
    candidates: [
      {
        id: "app-1",
        action: "bring_to_front",
        app: {
          name: target.name,
          pid: target.pid,
          bundleId: target.bundleId || null,
          windowId: Number.isInteger(view.windowId) ? view.windowId : null,
        },
        description: `Bring ${target.name} back to the front.`,
      },
    ],
    // done 也要先拉回前台：完成时用户看到的应该是任务窗口，而不是误点带出来的应用
    reason: plan.done
      ? `the task is reported done while ${active.name} is frontmost; bringing ${target.name} back`
      : `the frontmost app is ${active.name}; returning to ${target.name}`,
    focusRestored: true,
  };
}

function appOf(view, apps) {
  if (Number.isInteger(view.pid)) {
    const byPid = apps.find((app) => app && app.pid === view.pid);
    if (byPid) return byPid;
  }
  return apps.find((app) => app && app.name && app.name === view.appName) || null;
}

function extractJson(text) {
  let body = String(text || "").trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) body = fence[1].trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

const APP_ACTIONS = new Set(["bring_to_front", "launch_app"]);
const DIRECTIONS = new Set(["up", "down", "left", "right"]);
const ELEMENT_ACTIONS = new Set(["double_click", "right_click"]);
const INPUT_ACTIONS = new Set(["type", "set_value"]);
const INPUT_ROLES = new Set(["text field", "search field", "combo box"]);
const MAX_TEXT = 300;
const MAX_MENU_PATH = 4;
const MODIFIER_ALIASES = new Map([
  ["cmd", "cmd"],
  ["command", "cmd"],
  ["meta", "cmd"],
  ["shift", "shift"],
  ["alt", "option"],
  ["option", "option"],
  ["opt", "option"],
  ["ctrl", "ctrl"],
  ["control", "ctrl"],
  ["fn", "fn"],
]);
const NAMED_KEYS = new Set([
  "return",
  "enter",
  "tab",
  "space",
  "escape",
  "esc",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);

function cleanText(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT);
}

function normalizeKeys(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const keys = [];
  const modifiers = [];
  let key = null;
  for (const item of list.slice(0, 4)) {
    const name = clean(item).toLowerCase();
    if (!name) continue;
    const modifier = MODIFIER_ALIASES.get(name);
    if (modifier) {
      if (!modifiers.includes(modifier)) modifiers.push(modifier);
      continue;
    }
    if (key) return null;
    if (name === "esc") key = "escape";
    else if (name === "enter") key = "return";
    else if (name === "pagedown") key = "pagedown";
    else if (NAMED_KEYS.has(name)) key = name;
    else if (name.length === 1) key = name;
    else return null;
  }
  if (!key) return null;
  return { key, keys: [...modifiers, key] };
}

function findApp(apps, name) {
  const target = clean(name).toLowerCase();
  if (!target) return null;
  return (
    (Array.isArray(apps) ? apps : []).find((app) => {
      if (!app) return false;
      if (clean(app.name).toLowerCase() === target) return true;
      return Boolean(app.bundleId) && clean(app.bundleId).toLowerCase() === target;
    }) || null
  );
}

function surfaceArea(el) {
  const frame = el && el.frame;
  const width = Number(frame && (frame.w ?? frame.width));
  const height = Number(frame && (frame.h ?? frame.height));
  return Number.isFinite(width) && Number.isFinite(height) ? width * height : 0;
}

function nearestSurface(surfaces, point) {
  let best = null;
  let distance = Infinity;
  for (const surface of surfaces) {
    const dx = surface.screenCenter.x - point.x;
    const dy = surface.screenCenter.y - point.y;
    const next = dx * dx + dy * dy;
    if (next < distance) {
      distance = next;
      best = surface;
    }
  }
  return best;
}

// 滚动落点：有滚动面（axwebarea / scroll area）时优先落在面上。
// 锚点就是面 → 用它；锚点是面里的某个元素（消息行、输入框、提示文字）→ 映射到最近的面；
// 没给锚点 → 按 stepTask 的词命中挑面，再退回面积最大的面。
function scrollTargetFor(view, specId, stepTask) {
  const surfaces = view.elements.filter((el) => el.scrollSurface && el.token && el.screenCenter);
  const anchor =
    typeof specId === "string"
      ? view.elements.find((el) => (el.id || `el-${el.index}`) === specId) || null
      : null;
  if (!surfaces.length) return anchor && anchor.enabled !== false && anchor.token ? anchor : null;
  if (anchor && anchor.scrollSurface && anchor.token) return anchor;
  if (anchor && anchor.screenCenter) return nearestSurface(surfaces, anchor.screenCenter);
  const words = String(stepTask || "").toLowerCase().match(/[a-z]{3,}/g) || [];
  let best = null;
  let score = 0;
  for (const surface of surfaces) {
    const label = String(surface.label || "").toLowerCase();
    const hits = words.filter((word) => label.includes(word)).length;
    if (hits > score) {
      score = hits;
      best = surface;
    }
  }
  return best || surfaces.slice().sort((a, b) => surfaceArea(b) - surfaceArea(a))[0];
}

function pickCandidates(raw, view, apps = [], stepTask = "") {
  if (!Array.isArray(raw)) return null;
  const byId = new Map(view.elements.map((el) => [el.id || `el-${el.index}`, el]));
  const picked = [];
  const seen = new Set();

  const add = (candidate) => {
    if (!candidate || seen.has(candidate.id)) return;
    picked.push(candidate);
    seen.add(candidate.id);
  };

  for (const item of raw) {
    if (picked.length >= MAX_CANDIDATES) break;
    const spec = typeof item === "string" ? { id: item } : item;
    if (!spec || typeof spec !== "object") continue;
    const action = clean(spec.action || "click").toLowerCase() || "click";
    const given = typeof spec.description === "string" ? clean(spec.description).slice(0, 200) : "";

    if (action === "click") {
      if (typeof spec.id !== "string" || seen.has(spec.id)) continue;
      const el = byId.get(spec.id);
      if (!el) continue;
      if (el.enabled === false || !el.token) continue;
      if (!el.clickable && !el.textClickable) continue;
      // 输入框是用来输入的，不是按钮：点它只会聚焦，发送要走发送按钮或按键
      if (INPUT_ROLES.has(el.role)) continue;
      const label = clean(el.label);
      // 无 label 的图标按钮：身份只能来自 S2 对截图的描述，没有描述就不允许选
      const description = label
        ? given && given.includes(label)
          ? given
          : describeCandidate(el)
        : given;
      if (!description) continue;
      add({ id: spec.id, action: "click", description });
      continue;
    }

    if (APP_ACTIONS.has(action)) {
      const app = findApp(apps, spec.app);
      if (!app) continue;
      if (action === "bring_to_front" && app.running === false) continue;
      add({
        id: `app-${picked.length + 1}`,
        action,
        app: { name: app.name, pid: app.pid, bundleId: app.bundleId, windowId: app.windowId },
        description: given || (action === "bring_to_front" ? `Bring ${app.name} to the front.` : `Launch ${app.name}.`),
      });
      continue;
    }

    if (action === "scroll") {
      const direction = clean(spec.direction).toLowerCase();
      if (!DIRECTIONS.has(direction)) continue;
      const by = spec.by === "page" ? "page" : "line";
      const amount = Number.isInteger(spec.amount) ? Math.min(50, Math.max(1, spec.amount)) : by === "page" ? 1 : 10;
      // 锚点给定向滚轮一个落点。没有锚点时 driver 只能把 PageDown 发给焦点所在的滚动容器，
      // 多面板窗口（会话列表 vs 消息区）就会滚错面板。
      const target = scrollTargetFor(view, spec.id, stepTask);
      add({
        id: `scroll-${picked.length + 1}`,
        action: "scroll",
        direction,
        amount,
        by,
        ...(target ? { elementId: target.id || `el-${target.index}` } : {}),
        description:
          given || (target ? `Scroll ${direction} inside the "${clean(target.label)}" area.` : `Scroll ${direction}.`),
      });
      continue;
    }

    if (INPUT_ACTIONS.has(action)) {
      const el = typeof spec.id === "string" ? byId.get(spec.id) : null;
      if (!el || el.enabled === false || !el.token) continue;
      if (!INPUT_ROLES.has(el.role)) continue;
      const text = cleanText(spec.text ?? spec.value);
      if (!text) continue;
      add({
        id: `act-${picked.length + 1}`,
        action,
        elementId: spec.id,
        text,
        description:
          given ||
          (action === "type"
            ? `Type "${text.slice(0, 60)}" into the "${el.label}" field.`
            : `Set the "${el.label}" field to "${text.slice(0, 60)}".`),
      });
      continue;
    }

    if (ELEMENT_ACTIONS.has(action)) {
      const el = typeof spec.id === "string" ? byId.get(spec.id) : null;
      if (!el || el.enabled === false || !el.label || !el.token) continue;
      if (!el.clickable && !el.textClickable) continue;
      add({
        id: `act-${picked.length + 1}`,
        action,
        elementId: spec.id,
        description:
          given || `${action === "double_click" ? "Double-click" : "Right-click"} the "${el.label}" element.`,
      });
      continue;
    }

    if (action === "key") {
      const keys = normalizeKeys(spec.keys ?? spec.key);
      if (!keys) continue;
      add({
        id: `act-${picked.length + 1}`,
        action: "key",
        key: keys.key,
        modifiers: keys.keys.slice(0, -1),
        description: given || `Press ${keys.keys.join("+")}.`,
      });
      continue;
    }

    if (action === "drag") {
      const from = typeof spec.from === "string" ? byId.get(spec.from) : null;
      const to = typeof spec.to === "string" ? byId.get(spec.to) : null;
      if (!from || !to || !from.center || !to.center || from.id === to.id) continue;
      add({
        id: `act-${picked.length + 1}`,
        action: "drag",
        elementId: spec.from,
        toElementId: spec.to,
        description:
          given || `Drag the "${from.label || from.id}" element to the "${to.label || to.id}" element.`,
      });
      continue;
    }

    if (action === "invoke_menu") {
      const path = Array.isArray(spec.path) ? spec.path.map((part) => clean(part).slice(0, 40)).filter(Boolean) : [];
      if (!path.length || path.length > MAX_MENU_PATH) continue;
      add({
        id: `act-${picked.length + 1}`,
        action: "invoke_menu",
        path,
        description: given || `Choose the menu ${path.join(" > ")}.`,
      });
      continue;
    }
  }
  return picked.length ? picked : null;
}

function allowedIds(view, limit = 40) {
  const ids = [];
  for (const el of view.elements) {
    if (el.enabled === false || !el.label || !el.token) continue;
    if (!el.clickable && !el.textClickable) continue;
    ids.push(el.id || `el-${el.index}`);
    if (ids.length >= limit) break;
  }
  return ids;
}

function citedUnknownIds(reply, view) {
  const allowed = new Set(allowedIds(view, Number.MAX_SAFE_INTEGER));
  const unknown = new Set();
  const pattern = /"id"\s*:\s*"([^"]*)"/g;
  let match;
  while ((match = pattern.exec(String(reply || "")))) {
    if (match[1] && !allowed.has(match[1])) unknown.add(match[1]);
  }
  return [...unknown];
}

function correction(why, view, reply, apps = []) {
  const ids = allowedIds(view);
  const unknown = citedUnknownIds(reply, view);
  const appNames = (Array.isArray(apps) ? apps : []).filter((app) => app && clean(app.name)).slice(0, 40).map((app) => clean(app.name));
  return [
    `Your previous reply was rejected: ${why}.`,
    unknown.length ? `These ids do not exist in Accessibility: ${unknown.join(", ")}. Never reuse them.` : null,
    ids.length
      ? `Ids for the element actions (click, double_click, right_click, type, set_value, drag) must be copied from Accessibility: ${ids.join(", ")}.`
      : "Accessibility lists no clickable element.",
    appNames.length
      ? `For action "bring_to_front" or "launch_app" the app name must be one of: ${appNames.join(", ")}.`
      : 'No application is available for "bring_to_front" or "launch_app".',
    "The Dock, the menu bar, desktop icons and other applications have no element id, so never cite an id for them.",
    "Reply again with exactly one JSON object that contains all fields: stepTask, candidates, done, reason. If nothing available can advance the task, return candidates [] and say what is missing in reason.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function parsePlan(text, { task, view, apps = [] } = {}) {
  const plan = extractJson(text);
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw fail("invalid_decision", "planner reply is not a JSON object");
  }
  if (typeof plan.done !== "boolean") throw fail("invalid_decision", "planner reply has no boolean done");

  const reason = typeof plan.reason === "string" ? clean(plan.reason).slice(0, 200) : null;
  if (plan.done) {
    return { done: true, stepTask: null, candidates: null, reason };
  }

  const stepTask = clean(plan.stepTask);
  const picked = pickCandidates(plan.candidates, view, apps, stepTask);
  const cited = Array.isArray(plan.candidates) ? plan.candidates.length : 0;
  const emptyList = Array.isArray(plan.candidates) && cited === 0;
  // 模型用「done=false + stepTask=null + candidates=[]」表达「这一步没有可点的元素」，是合法结论
  const blocked = !stepTask && emptyList;
  if (!stepTask && !blocked) throw fail("invalid_decision", "planner reply has no stepTask");
  if (stepTask.length > MAX_TASK_CHARS) throw fail("invalid_decision", "stepTask is too long");
  const result = { done: false, stepTask: stepTask || null, candidates: picked, reason };
  if (emptyList) result.candidatesEmpty = true;
  if (cited > 0 && !picked) result.candidatesRejected = true;
  return result;
}

const DONE_CHECK_PROMPT = [
  "You are the completion checker of a computer-use agent. The planner has just claimed the task is complete; refute that claim unless the observation proves it.",
  "Judge from the Observation only. History records what the agent believes it did and is never evidence by itself; the screenshot is not available to you.",
  "Match the target, not just the action: when Task names a recipient, conversation, account, folder or product, the Observation must show that same one. A message sent into another conversation, a file saved under another name, or an order under another account is not the task.",
  "Text still sitting in a text field, a filled draft, or a typed value is work in progress and never a finished result.",
  "Quote evidence as one line copied verbatim from the Observation, with the same characters and punctuation. Never summarise it, never add coordinates, never invent it. If no line proves the task, complete is false.",
  'Reply with exactly one JSON object: {"complete":true|false,"evidence":"<verbatim Observation line; empty when false>","missing":"<the one thing still missing; empty when complete>"}.',
].join(" ");

// 模型抄回来的“证据”常差一个引号或连字符，比对前去掉标点，只要求文字序列逐字出现在观察里
function evidenceKey(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function checkDoneReply(text, observation) {
  const reply = extractJson(text);
  if (!reply || typeof reply.complete !== "boolean") return null;
  const evidence = clean(reply.evidence).slice(0, 300);
  const missing = clean(reply.missing).slice(0, 200);
  if (!reply.complete) {
    return { complete: false, evidence: null, missing: missing || "the observation does not show the task done" };
  }
  const key = evidenceKey(evidence);
  if (key.length < 8) return { complete: false, evidence: null, missing: "no evidence line was quoted" };
  const line = String(observation || "")
    .split("\n")
    .find((row) => evidenceKey(row).includes(key));
  if (!line) {
    return {
      complete: false,
      evidence: null,
      missing: `no such line in this observation: "${evidence.slice(0, 80)}"`,
    };
  }
  // 输入框里还躺着草稿：这是“写到一半”，不是“已经发出去了”
  if (/\((text field|search field|combo box)[,)]/.test(line)) {
    return {
      complete: false,
      evidence: null,
      missing: `the quoted line is an input field, so the work is still a draft: "${line.slice(0, 80)}"`,
    };
  }
  return { complete: true, evidence, missing: null };
}

export function createS2({ model, config }) {
  const enabled = Boolean(config.s2Available);
  const THINKING = config.s2Thinking !== false;
  const THINKING_MAX_TOKENS = 1200;
  // 思考预算：网关（vLLM）真实的旋钮是顶层 thinking_token_budget，会把 reasoning 精确截到该值；
  // reasoning_effort / chat_template_kwargs.thinking_budget 实测都被忽略。0 = 不设上限。
  const THINKING_BUDGET = Number.isFinite(config.s2ThinkingBudget) ? config.s2ThinkingBudget : 128;
  // 宿主应用（agent 自己的窗口）在 Apps 里标注、且不列入可启动清单
  const EXCLUDE_APPS = Array.isArray(config.excludeApps) ? config.excludeApps : [];
  // model.js 传输层的统一参数：S2 固定走 holo、贪心解码、只重试一次
  const TRANSPORT = { target: "holo", temperature: 0, maxRetries: 1 };

  function fallback(args, why) {
    return {
      done: false,
      stepTask: String(args.task || "").slice(0, 4000),
      candidates: null,
      reason: why,
      degraded: enabled,
      error: true,
    };
  }

  return {
    enabled,

    // 完成校验：S2 声称做完了，就用同一次观察去证伪。窗口不是任务点名的对象、证据不在屏上，一律打回。
    async confirmDone(args = {}) {
      const { task, view, history = [], reason, timeoutMs, signal } = args;
      if (typeof task !== "string" || !task.trim()) throw fail("invalid_request", "task must be a non-empty string");
      if (!view || !Array.isArray(view.elements)) throw fail("invalid_request", "view.elements must be an array");
      if (!enabled) return { complete: true, evidence: null, missing: null, model: null, latencyMs: null };

      const observation = describeElements(view);
      const content = [
        `Task: ${task}`,
        `Window: ${[view.appName, view.windowTitle].filter(Boolean).join(" — ") || "(unknown window)"}`,
        reason ? `Claimed completion: ${reason}` : null,
        "Observation:",
        observation,
        "History:",
        describeHistory(history),
        "Reply with exactly one JSON object.",
      ]
        .filter(Boolean)
        .join("\n");

      const reply = await model.chat({
        ...TRANSPORT,
        messages: [
          { role: "system", content: DONE_CHECK_PROMPT },
          { role: "user", content },
        ],
        maxTokens: 400,
        thinking: false,
        thinkingBudget: 0,
        timeoutMs: timeoutMs ?? config.chatTimeoutMs,
        signal,
      });
      const check = checkDoneReply(reply.content, observation);
      if (!check) {
        return {
          complete: null,
          evidence: null,
          missing: "the completion check reply was not usable",
          model: reply.model,
          latencyMs: reply.latencyMs,
        };
      }
      return { ...check, model: reply.model, latencyMs: reply.latencyMs };
    },

    async decide(args = {}) {
      const { task, view, signal, timeoutMs } = args;
      if (typeof task !== "string" || !task.trim()) {
        throw fail("invalid_request", "task must be a non-empty string");
      }
      if (view !== undefined && view !== null && (typeof view !== "object" || Array.isArray(view) || !Array.isArray(view.elements))) {
        throw fail("invalid_request", "view.elements must be an array when view is given");
      }
      // 没有可观察的窗口时也要能规划：此时 Accessibility 为空，候选只能是应用动作
      const tree = view || { appName: null, windowTitle: null, elements: [], none: true };
      if (!enabled) {
        return {
          done: false,
          stepTask: task.slice(0, 4000),
          candidates: null,
          reason: "system 2 disabled: the task is used as the single step",
          degraded: false,
        };
      }

      let messages = buildS2Messages({ ...args, task, view: tree, excludeApps: EXCLUDE_APPS });
      let last = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await model.chat({
          ...TRANSPORT,
          messages,
          maxTokens: THINKING ? THINKING_MAX_TOKENS : 600,
          thinking: THINKING,
          thinkingBudget: THINKING ? THINKING_BUDGET : 0,
          timeoutMs: timeoutMs ?? config.chatTimeoutMs,
          signal,
        });
        if (!reply.content) {
          last = fail("invalid_decision", "planner reply is empty");
          messages = [
            ...messages,
            { role: "user", content: "Your previous reply was empty. Reply again with exactly one JSON object." },
          ];
          continue;
        }
        let plan;
        try {
          plan = parsePlan(reply.content, { task, view: tree, apps: args.apps || [] });
        } catch (err) {
          last = err;
          messages = [
            ...messages,
            { role: "assistant", content: String(reply.content) },
            { role: "user", content: correction(err.message, tree, reply.content, args.apps || []) },
          ];
          continue;
        }
        const { candidatesRejected, ...rest } = plan;
        const focus = focusGuard({ task, view: tree, apps: args.apps || [], plan: rest, history: args.history || [] });
        if (focus) return { ...focus, model: reply.model, latencyMs: reply.latencyMs };
        if (!candidatesRejected) return { ...rest, model: reply.model, latencyMs: reply.latencyMs };
        if (attempt === 0) {
          messages = [
            ...messages,
            { role: "assistant", content: String(reply.content) },
            { role: "user", content: correction("candidates cite ids or application names that are not available", tree, reply.content, args.apps || []) },
          ];
          continue;
        }
        return {
          ...rest,
          candidates: null,
          candidatesEmpty: true,
          reason: "planner cited ids that are not in Accessibility",
          model: reply.model,
          latencyMs: reply.latencyMs,
        };
      }
      return { ...fallback(args, `system 2 reply rejected: ${last && last.message}`), model: null, latencyMs: null };
    },
  };
}