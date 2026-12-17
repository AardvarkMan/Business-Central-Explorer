import { randomBytes } from "node:crypto";
import { EventTimeline } from "./eventTimeline";

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function createEventTimelineHtml(timeline: EventTimeline): string {
  const nonce = randomBytes(16).toString("hex");
  const entries = timeline.entries.map((entry) => ({
    kind: entry.kind, name: entry.name, publisher: entry.object.name, packageName: entry.object.packageName,
    line: entry.line, sourcePath: (entry.callSite ?? entry.object).sourcePath,
    context: entry.context, detail: entry.detail,
  }));
  const serialized = JSON.stringify(entries).replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>Integration Event Timeline</title>
<style nonce="${nonce}">
body { font-family: var(--vscode-font-family); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); padding: 16px; }
h1 { font-size: 22px; } h2 { font-size: 18px; }
.notice { border-left: 3px solid var(--vscode-editorWarning-foreground); padding: 10px; background: var(--vscode-textBlockQuote-background); }
.toolbar, .legend { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin: 16px 0; }
button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 1px solid transparent; padding: 7px 12px; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
button:focus-visible, .event:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 3px; }
.layout { display: grid; grid-template-columns: minmax(400px, 1fr) minmax(280px, 1fr); gap: 20px; align-items: start; }
.diagram { overflow: auto; max-height: 75vh; border: 1px solid var(--vscode-panel-border); }
svg { display: block; width: 100%; min-width: 440px; }
svg text { fill: var(--vscode-editor-foreground); font-family: var(--vscode-font-family); font-size: 14px; }
.event { cursor: pointer; }
.event rect { fill: var(--vscode-editor-background); stroke-width: 2; }
.integration rect { stroke: var(--vscode-charts-blue, #3794ff); }
.external rect { stroke: var(--vscode-charts-purple, #b180d7); }
.business rect { stroke: var(--vscode-charts-green, #89d185); }
.event.selected rect { fill: var(--vscode-editor-inactiveSelectionBackground); stroke-width: 4; }
.connector { stroke: var(--vscode-descriptionForeground); stroke-width: 2; stroke-dasharray: 4 6; }
.muted { color: var(--vscode-descriptionForeground); }
.details { position: sticky; top: 16px; overflow-wrap: anywhere; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--vscode-textCodeBlock-background); padding: 12px; }
li { margin-bottom: 8px; }
.coverage { margin-top: 20px; }
.coverage summary { cursor: pointer; font-size: 18px; font-weight: bold; }
@media (max-width: 760px) { .layout { grid-template-columns: 1fr; } .details { position: static; } }
</style>
</head>
<body>
<h1>Integration Event Timeline</h1>
<p>Discover Integration, Business and External Business Event publishers that provide extension points during this process. Stock platform calls are omitted; unresolved paths are documented under coverage limitations.</p>
<p>${escapeHtml(timeline.object.name)}.${escapeHtml(timeline.procedure)} — line ${timeline.startLine}</p>
<p class="notice"><strong>Possible paths, not an observed runtime trace.</strong> Numbers and dotted connectors show display order only. Alternative branches and subscribers may execute in a different order or not at all.</p>
<div class="legend"><span>Blue: Integration Event</span><span>Green: Business Event</span><span>Purple: External Business Event</span></div>
<div class="toolbar">
<button id="previous">Previous entries</button><span id="range" aria-live="polite"></span><button id="next">Next entries</button>
</div>
<div class="layout"><div id="diagram" class="diagram"></div><section id="details" class="details" aria-live="polite"></section></div>
<details class="coverage">
<summary>Coverage and ordering limitations</summary>
<ul>${timeline.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul>
</details>
<script nonce="${nonce}">
const entries = ${serialized};
const vscode = acquireVsCodeApi();
const diagram = document.getElementById("diagram");
const details = document.getElementById("details");
const previous = document.getElementById("previous");
const next = document.getElementById("next");
const range = document.getElementById("range");
const pageSize = 25;
let page = 0;
let selected = -1;
function node(tag, text) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}
function svgNode(tag, attributes, text) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}
function shorten(value, length = 70) { return value.length > length ? value.slice(0, length - 3) + "..." : value; }
function selectEntry(index) {
  selected = index;
  const entry = entries[index];
  for (const element of diagram.querySelectorAll(".event")) {
    const active = Number(element.dataset.index) === index;
    element.classList.toggle("selected", active);
    element.setAttribute("aria-pressed", String(active));
  }
  details.replaceChildren(node("h2", (index + 1) + ". " + entry.name),
    node("p", entry.kind + " · " + entry.publisher + " · " + entry.packageName),
    node("p", "Call/source location: " + entry.sourcePath + ":" + entry.line));
  const goToCall = node("button", "Go to event call");
  goToCall.type = "button";
  goToCall.addEventListener("click", () => vscode.postMessage({ type: "openTimelineCallSite", index }));
  details.append(goToCall);
  if (entry.context.length) {
    details.append(node("h3", "Path and ordering"));
    const list = node("ul");
    for (const label of entry.context) list.append(node("li", label));
    details.append(list);
  }
  if (entry.detail) {
    if (entry.detail.comment) details.append(node("p", entry.detail.comment));
    details.append(node("pre", entry.detail.definition));
    if (entry.detail.parameters.length) {
      details.append(node("h3", "Parameters"));
      const parameters = node("ul");
      for (const parameter of entry.detail.parameters) parameters.append(node("li",
        (parameter.byReference ? "var " : "") + parameter.name + ": " + parameter.type));
      details.append(parameters);
    }
    if (entry.detail.attributeArguments.length) details.append(node("p", "Attribute arguments: " + entry.detail.attributeArguments.join(", ")));
  } else details.append(node("p", "Publisher documentation/signature is unavailable."));
}
function renderPage() {
  diagram.replaceChildren();
  const start = page * pageSize;
  const visible = entries.slice(start, start + pageSize);
  previous.disabled = page === 0;
  next.disabled = start + pageSize >= entries.length;
  range.textContent = entries.length ? "Showing " + (start + 1) + "–" + (start + visible.length) + " of " + entries.length : "No resolved timeline entries";
  if (!visible.length) {
    diagram.append(node("p", "No event publisher calls were resolved in the remaining source."));
    details.replaceChildren();
    return;
  }
  const svg = svgNode("svg", { viewBox: "0 0 700 " + (visible.length * 150 + 30), role: "group", "aria-label": "Possible event paths in display order" });
  visible.forEach((entry, offset) => {
    const index = start + offset;
    const y = offset * 150 + 20;
    if (offset) svg.append(svgNode("line", { x1: 350, y1: y - 40, x2: 350, y2: y, class: "connector" }));
    const kind = entry.kind === "Integration Event" ? "integration" : entry.kind === "External Business Event" ? "external" : "business";
    const group = svgNode("g", { class: "event " + kind, tabindex: "0", role: "button", "aria-label": (index + 1) + ". " + entry.kind + ": " + entry.name, "aria-pressed": "false" });
    group.dataset.index = String(index);
    group.append(svgNode("title", {}, entry.context.join("\\n") || "Source-order entry; execution remains subject to runtime conditions"),
      svgNode("rect", { x: 20, y, width: 660, height: 110, rx: 8 }),
      svgNode("text", { x: 35, y: y + 25 }, shorten((index + 1) + ". " + entry.name)),
      svgNode("text", { x: 35, y: y + 49 }, entry.kind),
      svgNode("text", { x: 35, y: y + 73 }, shorten(entry.publisher + " · line " + entry.line)));
    const uncertain = entry.context.filter((label) => /conditional|alternative|repeat|unknown|uncertain|depends/i.test(label));
    group.append(svgNode("text", { x: 35, y: y + 97 }, shorten(uncertain[uncertain.length - 1] || "Source-order path; select for documentation")));
    group.addEventListener("click", () => selectEntry(index));
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectEntry(index); }
    });
    svg.append(group);
  });
  diagram.append(svg);
  selectEntry(selected >= start && selected < start + visible.length ? selected : start);
  diagram.scrollTop = 0;
}
previous.addEventListener("click", () => { if (page > 0) { page--; renderPage(); } });
next.addEventListener("click", () => { if ((page + 1) * pageSize < entries.length) { page++; renderPage(); } });
renderPage();
</script>
</body>
</html>`;
}
