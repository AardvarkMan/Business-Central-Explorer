import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script, createContext } from "node:vm";
import test from "node:test";
import { parseAlFile } from "../alParser";
import { EventTimeline, isTimelineSource } from "../eventTimeline";
import { createEventTimelineHtml } from "../eventTimelineView";
import { Element } from "./helpers/dom";

function timeline(count: number): EventTimeline {
  const object = parseAlFile({
    path: "source.al", sourceType: "workspace", packageName: "Test",
    content: "codeunit 1 Publisher { procedure Start() begin end; }",
  }, { name: "Test", path: "app.json" })[0];
  object.sourceText = "PRIVATE SOURCE MUST NOT APPEAR";
  return {
    object, procedure: "Start", startLine: 1, warnings: ["Subscriber order is unknown."],
    entries: Array.from({ length: count }, (_, index) => ({
      kind: index % 3 === 0 ? "Integration Event" : index % 3 === 1 ? "External Business Event" : "Business Event",
      name: `Event${index}`, object, line: index + 1,
      context: ["Conditional: if Ready", "Subscriber unknown order"],
      detail: index === 0 ? {
        name: "Event0", line: 4, definition: "procedure Event0(Id: Text)", comment: "Publisher documentation.",
        parameters: [{ name: "Id", type: "Text", byReference: false }], attributeArguments: ["false", "false"],
      } : undefined,
    })),
  };
}

test("timeline graph pages nodes, exposes event documentation on selection and preserves uncertainty labels", () => {
  const html = createEventTimelineHtml(timeline(60));
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1];
  const elements = new Map(["diagram", "details", "previous", "next", "range"]
    .map((name) => [name, new Element("div")]));
  const messages: unknown[] = [];
  const context = createContext({
    document: {
      getElementById: (id: string) => elements.get(id),
      createElement: (tag: string) => new Element(tag),
      createElementNS: (_namespace: string, tag: string) => new Element(tag),
    },
    acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
  });
  new Script(script).runInContext(context, { timeout: 1000 });
  const nodes = () => elements.get("diagram")!.querySelectorAll(".event");
  const goToCall = () => elements.get("details")!.all().find((element) => element.text === "Go to event call")!;
  assert.equal(nodes().length, 25);
  assert.equal(nodes()[0].attributes.get("aria-pressed"), "true");
  assert.ok(nodes()[0].className.includes("integration"));
  assert.ok(nodes()[1].className.includes("external"));
  assert.ok(nodes()[2].className.includes("business"));
  assert.ok(elements.get("details")!.all().some((element) => element.text === "Publisher documentation."));
  goToCall().dispatch("click");
  nodes()[1].dispatch("click");
  assert.equal(nodes()[1].attributes.get("aria-pressed"), "true");
  assert.ok(elements.get("details")!.all().some((element) => element.text === "Subscriber unknown order"));
  goToCall().dispatch("click");
  elements.get("next")!.dispatch("click");
  assert.equal(nodes()[0].dataset.index, "25");
  goToCall().dispatch("click");
  assert.equal(nodes().length, 25);
  elements.get("next")!.dispatch("click");
  assert.equal(nodes().length, 10);
  assert.equal(elements.get("next")!.disabled, true);
  assert.equal(JSON.stringify(messages), '[{"type":"openTimelineCallSite","index":0},{"type":"openTimelineCallSite","index":1},{"type":"openTimelineCallSite","index":25}]');
});

async function navigationFixture(data: EventTimeline, failSourceOpen = false, output = "timeline") {
  data.object.sourcePath = "C:\\project\\publisher.al";
  let receive: (message: unknown) => Promise<void> = async () => {};
  const opened: Array<{ scheme: string; path: string }> = [];
  const editors: Array<{ selection?: { start: { line: number } }; revealed?: { start: { line: number } } }> = [];
  const errors: string[] = [];
  const markdownDocuments: string[] = [];
  let panelCount = 0;
  let markdownGenerated = 0;
  const uri = (scheme: string, path: string) => ({ scheme, path, fsPath: path, toString: () => `${scheme}:${path}` });
  const sourceUri = uri("file", data.object.sourcePath);
  const vscode = {
    TreeItem: class {},
    Uri: { file: (path: string) => uri("file", path), from: ({ scheme, path }: { scheme: string; path: string }) => uri(scheme, path) },
    ViewColumn: { One: 1, Beside: 2 },
    TextEditorRevealType: { InCenter: 1 },
    Position: class { constructor(public line: number, public character: number) {} },
    Selection: class { constructor(public start: { line: number }, public end: { line: number }) {} },
    Range: class { constructor(public start: { line: number }, public end: { line: number }) {} },
    languages: { setTextDocumentLanguage: async () => {} },
    workspace: {
      textDocuments: [],
      openTextDocument: async (input: { scheme?: string; path?: string; language?: string; content?: string }) => {
        if (input.language === "markdown") markdownDocuments.push(input.content!);
        if (input.scheme) {
          if (failSourceOpen) throw new Error("Source could not be read");
          opened.push({ scheme: input.scheme, path: input.path! });
        }
        return { lineCount: 100 };
      },
    },
    window: {
      activeTextEditor: {
        document: { uri: sourceUri, languageId: "al", isClosed: false, getText: () => data.object.sourceText },
        selection: { active: { line: 0, character: 0 } },
      },
      showTextDocument: async () => {
        const editor = {
          viewColumn: 1, selection: undefined,
          revealed: undefined as { start: { line: number } } | undefined,
          revealRange(range: { start: { line: number } }) { this.revealed = range; },
        };
        editors.push(editor);
        return editor;
      },
      createWebviewPanel: () => {
        panelCount++;
        return {
          viewColumn: 2, onDidDispose: () => {}, dispose: () => {},
          webview: { html: "", onDidReceiveMessage: (listener: typeof receive) => {
            receive = listener;
            return { dispose: () => {} };
          } },
        };
      },
      showErrorMessage: (message: string) => errors.push(message),
      showWarningMessage: (message: string) => errors.push(message),
    },
  };
  const context = createContext({
    exports: {},
    process,
    Error,
    testOutput: output,
    testAnalysis: { objects: [data.object], packages: [] },
    require: (name: string) => {
      if (name === "vscode") return vscode;
      if (name.startsWith("node:")) return require(name);
      if (name === "./eventTimeline") return {
        isTimelineSource, createEventTimeline: () => data, createEventTimelineMarkdown: () => {
          markdownGenerated++;
          return "Documentation";
        },
      };
      if (name === "./eventTimelineView") return { createEventTimelineHtml: () => "" };
      return {};
    },
  });
  new Script(readFileSync(require.resolve("../extension"), "utf8") +
    "\nanalysis = testAnalysis; refreshAnalysis = async () => {}; globalThis.startTimeline = () => generateEventOutput(testOutput);" +
    "\nglobalThis.embeddedSources = embeddedSourceDocuments;")
    .runInContext(context, { timeout: 1000 });
  await context.startTimeline();
  assert.deepEqual(errors, []);
  return { receive: (message: unknown) => receive(message), opened, editors, errors, markdownDocuments, panelCount, markdownGenerated,
    embeddedSources: context.embeddedSources as Map<string, string> };
}

test("generating a timeline opens only the graph without generating a Markdown document", async () => {
  const navigation = await navigationFixture(timeline(1));
  assert.equal(navigation.panelCount, 1);
  assert.equal(navigation.markdownGenerated, 0);
  assert.deepEqual(navigation.markdownDocuments, []);
  assert.equal(navigation.editors.length, 0);
  await navigation.receive({ type: "openTimelineDocumentation" });
  assert.equal(navigation.editors.length, 0);
});

test("generating event documentation opens only Markdown without creating a timeline graph", async () => {
  const navigation = await navigationFixture(timeline(1), false, "documentation");
  assert.equal(navigation.panelCount, 0);
  assert.equal(navigation.markdownGenerated, 1);
  assert.deepEqual(navigation.markdownDocuments, ["Documentation"]);
  assert.equal(navigation.editors.length, 1);
});

test("graph navigation opens the calling workspace source rather than the publisher", async () => {
  const data = timeline(1);
  data.entries[0].callSite = { ...data.object, sourcePath: "C:\\project\\caller.al" };
  data.entries[0].line = 42;
  const navigation = await navigationFixture(data);
  for (const index of [-1, 1, 0.5, "0", null, Number.NaN]) {
    await navigation.receive({ type: "openTimelineCallSite", index });
  }
  assert.equal(navigation.opened.length, 0);
  await navigation.receive({ type: "openTimelineCallSite", index: 0, path: "C:\\untrusted.al", line: 5 });
  assert.deepEqual(navigation.opened, [{ scheme: "file", path: "C:\\project\\caller.al" }]);
  assert.equal(navigation.editors.at(-1)!.selection!.start.line, 41);
  assert.equal(navigation.editors.at(-1)!.revealed!.start.line, 41);
});

test("graph navigation opens captured dependency source at its object-relative calling line", async () => {
  const data = timeline(1);
  data.entries[0].callSite = {
    ...data.object, sourceType: "package", sourcePath: "C:\\project\\.alpackages\\test.app!/src/Caller.dal",
    line: 40, sourceText: "codeunit 2 Caller {\nprocedure Start() begin\nOnEvent();\nend;\n}",
  };
  data.entries[0].line = 43;
  const navigation = await navigationFixture(data);
  await navigation.receive({ type: "openTimelineCallSite", index: 0 });
  assert.equal(navigation.opened[0].scheme, "business-central-explorer-source");
  assert.match(navigation.opened[0].path, /Caller\.dal$/);
  assert.equal(navigation.editors.at(-1)!.selection!.start.line, 3);
  assert.deepEqual([...navigation.embeddedSources.values()], [data.entries[0].callSite.sourceText]);
});

test("graph navigation reports source-opening failures and releases embedded source snapshots", async () => {
  const data = timeline(1);
  data.entries[0].callSite = { ...data.object, sourceType: "package", sourcePath: "al-preview:Caller.al" };
  const navigation = await navigationFixture(data, true);
  await navigation.receive({ type: "openTimelineCallSite", index: 0 });
  assert.match(navigation.errors[0], /Could not open the event calling point: Source could not be read/);
  assert.equal(navigation.embeddedSources.size, 0);
});

test("graph keeps coverage limitations collapsed by default", () => {
  const data = timeline(1);
  data.warnings.push("<untrusted warning>");
  const html = createEventTimelineHtml(data);
  const coverage = /<details\b([^>]*)>\s*<summary>Coverage and ordering limitations<\/summary>([\s\S]*?)<\/details>/.exec(html);
  assert.ok(coverage);
  assert.doesNotMatch(coverage[1], /\bopen(?:\s|=|$)/i);
  assert.match(coverage[2], /Subscriber order is unknown\./);
  assert.match(coverage[2], /&lt;untrusted warning&gt;/);
});

test("graph escapes untrusted labels, omits source text and supports empty timelines", () => {
  const data = timeline(1);
  data.object.name = "</script><img src=x onerror=alert(1)>";
  data.entries[0].name = data.object.name;
  const html = createEventTimelineHtml(data);
  assert.doesNotMatch(html, /PRIVATE SOURCE MUST NOT APPEAR/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /default-src 'none'/);
  assert.equal((html.match(/<\/script>/g) ?? []).length, 1);
  assert.match(html, /\\u003c\/script>/);
  assert.match(html, /display order only/);
  assert.match(createEventTimelineHtml(timeline(0)), /const entries = \[\];/);
});
