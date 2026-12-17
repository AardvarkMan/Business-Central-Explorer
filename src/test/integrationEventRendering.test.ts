import assert from "node:assert/strict";
import { Script, createContext } from "node:vm";
import test from "node:test";
import { Analysis, ObjectInfo } from "../model";
import { createExplorerHtml } from "../webview";
import { Element } from "./helpers/dom";

test("large event catalogs render one page, scan relationships once, and load references only on expansion", async () => {
  const objects: ObjectInfo[] = Array.from({ length: 200 }, (_, index) => ({
    key: `package:codeunit:${index}`, id: String(index), name: `Publisher ${index}`,
    kind: "codeunit", packageName: "Package", sourcePath: "source.al", sourceType: "package", line: 1,
    fields: [], controls: [], dataItems: [], procedures: [], integrationEventLines: {},
    integrationEvents: Array.from({ length: 10 }, (_, event) => `OnEvent${event}`),
    properties: {}, sourceText: "",
  }));
  const snapshot: Analysis = {
    objects, relationships: [], usages: [], packages: [], packageDependencies: [], diagnostics: [], analyzedAt: "",
  };
  let relationshipScans = 0;
  const relationships = Array.from({ length: 2000 }, (_, index) => ({
    sourceKey: `package:codeunit:${index % 200}`, targetKey: "missing", type: "uses",
  }));
  snapshot.relationships = new Proxy(relationships, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) relationshipScans++;
      return Reflect.get(target, property, receiver);
    },
  });
  const html = createExplorerHtml("resource", "logo", snapshot, "integrationEvents");
  const source = html.slice(html.indexOf("function associatedTableObjects"), html.indexOf("function render()"));
  const main = new Element("main");
  const requests: Array<{ kind: string; symbolKey: string; member: string; limit: number }> = [];
  const context = createContext({
    analysis: snapshot, objectsByKey: new Map(objects.map((object) => [object.key, object])),
    main, activeView: "integrationEvents", renderRevision: 1, typeLabels: { codeunit: "Code Unit" },
    setTimeout, clearTimeout,
    node: (tag: string, className?: string, text?: string) => new Element(tag, className, text),
    renderHeading: () => {}, titleFor: (value: string) => value,
    makeButton: (text: string, className: string, action: () => void) => {
      const button = new Element("button", className, text); button.addEventListener("click", action); return button;
    },
    createSourceButton: (text: string) => new Element("button", "", text),
    appendEmpty: (host: Element, text: string) => host.append(new Element("p", "", text)),
    openObjectDetails: () => {},
    queryIndex: async (request: typeof requests[number]) => { requests.push(request); return []; },
  });
  await new Script(source + "\nrenderIntegrationEvents();").runInContext(context, { timeout: 2000 });
  const cards = () => main.all().filter((element) => element.dataset.eventKey);
  assert.equal(cards().length, 25);
  assert.equal(relationshipScans, 1);
  assert.equal(requests.length, 0);
  const firstKeys = cards().map((card) => card.dataset.eventKey);
  main.all().find((element) => element.text === "Next events")!.dispatch("click");
  assert.equal(cards().length, 25);
  assert.notDeepEqual(cards().map((card) => card.dataset.eventKey), firstKeys);
  assert.equal(requests.length, 0);
  const details = cards()[0].all().find((element) => element.tag === "details")!;
  details.open = true;
  details.dispatch("toggle");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].limit, 500);
  details.dispatch("toggle");
  assert.equal(requests.length, 1);
  const search = main.all().find((element) => element.type === "search")!;
  search.value = "OnEvent9";
  search.dispatch("input");
  await new Promise<void>((resolve) => setTimeout(resolve, 180));
  assert.equal(cards().length, 25);
  assert.ok(cards().every((card) => card.dataset.eventKey.endsWith("::OnEvent9")));
  main.replaceChildren();
  const rendering = new Script("renderIntegrationEvents();").runInContext(context);
  context.activeView = "overview";
  context.renderRevision = 2;
  await rendering;
  assert.equal(cards().length, 0);
  assert.equal(requests.length, 1);
});
