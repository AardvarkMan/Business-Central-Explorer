import assert from "node:assert/strict";
import test from "node:test";
import { parseAlFile } from "../alParser";
import { bindTimelineSource, createEventTimeline, createEventTimelineMarkdown, isTimelineSource } from "../eventTimeline";

function fixture(source: string) {
  return parseAlFile({ path: "test.al", content: source, sourceType: "workspace", packageName: "Test" },
    { name: "Test", id: "test", path: "app.json" });
}

test("traces remaining source through local and typed codeunit calls and documents both event kinds", () => {
  const source = [
    "codeunit 1 Caller {",
    "var Publisher: Codeunit Publisher;",
    "procedure Start()",
    "begin",
    "  OnBefore();",
    "  Helper();",
    "  Publisher.Publish();",
    "  OnAfter();",
    "end;",
    "local procedure Helper()",
    "begin OnInside(); end;",
    "[IntegrationEvent(false, false)]",
    "local procedure OnBefore() begin end;",
    "/// Inner event documentation.",
    "[IntegrationEvent(false, false)]",
    "local procedure OnInside() begin end;",
    "[IntegrationEvent(false, false)]",
    "local procedure OnAfter() begin end;",
    "}",
    "codeunit 2 Publisher {",
    "procedure Publish() begin OnExternal('id'); end;",
    "[ExternalBusinessEvent('posted', 'Posted', 'Posting complete', EventCategory::Sales, '1.0')]",
    "local procedure OnExternal(Id: Text) begin end;",
    "}",
  ].join("\n");
  const timeline = createEventTimeline(fixture(source), "test.al", 6, 2);
  assert.deepEqual(timeline.entries.map((entry) => entry.name), ["OnInside", "OnExternal", "OnAfter"]);
  assert.equal(timeline.entries[1].kind, "External Business Event");
  const markdown = createEventTimelineMarkdown(timeline);
  assert.match(markdown, /Inner event documentation/);
  assert.match(markdown, /Posting complete/);
  assert.match(markdown, /Id: Text/);
});

test("highlights integration, business and external extension points without stock-call noise", () => {
  const source = [
    "codeunit 1 Caller {",
    "var Customer: Record Customer;",
    "procedure Start() begin",
    "  Customer.SetFilter(Name, 'x');",
    "  Customer.Validate(Name, 'x');",
    "  OnValidate();",
    "  Customer.Modify(true);",
    "  OnIntegration();",
    "  SetFilter();",
    "  UnknownCustomCall();",
    "end;",
    "local procedure SetFilter() begin OnBusiness(); OnExternal(); end;",
    "[IntegrationEvent(false, false)] procedure OnIntegration() begin end;",
    "/// A stable business extension point.",
    "[BusinessEvent(false)] procedure OnBusiness() begin end;",
    "[ExternalBusinessEvent('changed', 'Changed', 'Customer changed', EventCategory::Sales)]",
    "procedure OnExternal() begin end;",
    "}",
    "table 2 Customer { fields { field(1; Name; Text[20]) { } } }",
  ].join("\n");
  const timeline = createEventTimeline(fixture(source), "test.al", 3);
  assert.deepEqual(timeline.entries.map((entry) => entry.kind),
    ["Integration Event", "Business Event", "External Business Event"]);
  assert.deepEqual(timeline.entries.map((entry) => entry.name), ["OnIntegration", "OnBusiness", "OnExternal"]);
  assert.ok(timeline.warnings.some((warning) => warning.includes("UnknownCustomCall")));
  assert.ok(!timeline.warnings.some((warning) => /SetFilter:|Validate:|OnValidate:|Modify:/.test(warning)));
  assert.match(createEventTimelineMarkdown(timeline), /A stable business extension point/);
});

test("follows business event subscribers to their integration extension points", () => {
  const source = [
    "codeunit 1 Publisher {",
    "procedure Start() begin OnBusiness(); end;",
    "[BusinessEvent(false)] procedure OnBusiness() begin end;",
    "}",
    "codeunit 2 Subscriber {",
    "[EventSubscriber(ObjectType::Codeunit, Codeunit::Publisher, 'OnBusiness', '', false, false)]",
    "local procedure Handle() begin OnSubscriber(); end;",
    "[IntegrationEvent(false, false)] procedure OnSubscriber() begin end;",
    "}",
  ].join("\n");
  assert.deepEqual(createEventTimeline(fixture(source), "test.al", 2).entries.map((entry) => entry.name),
    ["OnBusiness", "OnSubscriber"]);
});

test("labels alternate branches, case branches, and repeated events without claiming runtime order", () => {
  const source = [
    "codeunit 1 Caller {",
    "procedure Start()",
    "begin",
    "if Flag then OnA() else OnB();",
    "while Flag do begin OnA(); end;",
    "repeat OnB(); until Flag;",
    "case Choice of 1: OnA(); 2: OnB(); else OnA(); end;",
    "OnC();",
    "end;",
    "[IntegrationEvent(false, false)] procedure OnA() begin end;",
    "[IntegrationEvent(false, false)] procedure OnB() begin end;",
    "[IntegrationEvent(false, false)] procedure OnC() begin end;",
    "}",
  ].join("\n");
  const timeline = createEventTimeline(fixture(source), "test.al", 3);
  assert.deepEqual(timeline.entries.map((entry) => entry.name), ["OnA", "OnB", "OnA", "OnB", "OnA", "OnB", "OnA", "OnC"]);
  assert.match(timeline.entries[0].context.join(" "), /Conditional/);
  assert.match(timeline.entries[1].context.join(" "), /Alternative/);
  assert.match(timeline.entries[2].context.join(" "), /Repeated/);
  assert.match(timeline.entries[4].context.join(" "), /case 1/);
});

test("follows subscriber event paths with unknown subscriber order and prevents recursion", () => {
  const source = [
    "codeunit 1 Publisher {",
    "procedure Start() begin OnStart(); end;",
    "[IntegrationEvent(false, false)] procedure OnStart() begin end;",
    "}",
    "codeunit 2 Subscriber {",
    "[EventSubscriber(ObjectType::Codeunit, Codeunit::Publisher, 'OnStart', '', false, false)]",
    "local procedure Handle() begin OnNested(); Recurse(); end;",
    "local procedure Recurse() begin Recurse(); end;",
    "[IntegrationEvent(false, false)] procedure OnNested() begin end;",
    "}",
  ].join("\n");
  const timeline = createEventTimeline(fixture(source), "test.al", 2);
  assert.deepEqual(timeline.entries.map((entry) => entry.name), ["OnStart", "OnNested"]);
  assert.match(timeline.entries[1].context.join(" "), /unknown order/);
  assert.ok(timeline.warnings.some((warning) => /Recursive/.test(warning)));
});

test("ignores fake calls in comments and literals, respects cursor column, and stops after exit", () => {
  const source = [
    "codeunit 1 Caller {",
    "procedure Start()",
    "begin",
    "  OnA(); OnB(); // OnA();",
    "  Message('OnA(); begin end');",
    "  Helper();",
    "end;",
    "local procedure Helper()",
    "begin OnC(); exit; OnA(); end;",
    "[IntegrationEvent(false, false)] procedure OnA() begin end;",
    "[IntegrationEvent(false, false)] procedure OnB() begin end;",
    "[IntegrationEvent(false, false)] procedure OnC() begin end;",
    "}",
  ].join("\n");
  const timeline = createEventTimeline(fixture(source), "test.al", 4, 9);
  assert.deepEqual(timeline.entries.map((entry) => entry.name), ["OnB", "OnC"]);
  assert.ok(!timeline.warnings.some((warning) => warning.includes("Message:")));
});

test("does not guess ambiguous targets or symbol-only procedure bodies", () => {
  const source = [
    "codeunit 1 Caller {",
    "var Other: Codeunit Same;",
    "procedure Start() begin Other.RunWork(); end;",
    "}",
    "codeunit 2 Same { procedure RunWork() begin end; }",
    "codeunit 3 Same { procedure RunWork() begin end; }",
  ].join("\n");
  const objects = fixture(source);
  const timeline = createEventTimeline(objects, "test.al", 3);
  assert.equal(timeline.entries.length, 0);
  assert.ok(timeline.warnings.some((warning) => warning.includes("ambiguous")));
  objects.pop();
  objects[1].sourceText = "";
  const missing = createEventTimeline(objects, "test.al", 3);
  assert.ok(missing.warnings.some((warning) => warning.includes("source body unavailable")));
});

test("rejects a starting line outside a readable procedure or trigger", () => {
  assert.throws(() => createEventTimeline(fixture("table 1 Customer { fields { field(1; Name; Text[20]) { } } }"), "test.al", 1), /inside a procedure or trigger/);
});

test("traces virtual dependency AL and .dal editors at their displayed source lines", () => {
  const source = [
    "codeunit 1 Publisher {",
    "procedure Start() begin OnA(); end;",
    "[IntegrationEvent(false, false)] procedure OnA() begin end;",
    "}",
  ].join("\n");
  const objects = fixture(source);
  objects[0].sourceType = "package";
  objects[0].sourcePath = "dependency.app!/Publisher.al";
  objects[0].line = 50;
  const duplicate = { ...objects[0], key: "other:codeunit:1", packageName: "Other" };
  const uri = "business-central-explorer-source:/1/Publisher.dal";
  assert.equal(isTimelineSource("al", uri), true);
  assert.equal(isTimelineSource("plaintext", "/Publisher.dal"), true);
  assert.equal(isTimelineSource("plaintext", "/notes.txt"), false);
  const bound = bindTimelineSource([...objects, duplicate], uri, source, objects[0].key);
  assert.equal(bound.length, 2);
  assert.equal(bound.find((object) => object.key === objects[0].key)!.line, 1);
  const timeline = createEventTimeline(bound, uri, 2);
  assert.equal(timeline.entries[0].name, "OnA");
  assert.equal(timeline.entries[0].object.key, objects[0].key);
  assert.throws(() => bindTimelineSource([...objects, duplicate], uri, source), /multiple analyzed packages/);
  const matched = bindTimelineSource(objects, "al-preview:/Publisher.dal", source);
  assert.equal(createEventTimeline(matched, "al-preview:/Publisher.dal", 2).entries[0].name, "OnA");
});

test("reads quoted external event documentation and no-parentheses publisher calls from triggers", () => {
  const source = [
    "codeunit 1 Caller {",
    "trigger OnRun()",
    "begin",
    '  "On Posted";',
    "end;",
    "/// Posting documentation.",
    "[ExternalBusinessEvent('posted', 'Posted', 'Posting (customer''s order)', EventCategory::Sales, '1.0')]",
    'local procedure "On Posted"() begin end;',
    "}",
  ].join("\n");
  const objects = fixture(source);
  assert.equal(objects[0].externalBusinessEventDetails?.[0].attributeArguments[2], "Posting (customer's order)");
  const timeline = createEventTimeline(objects, "test.al", 3);
  assert.equal(timeline.entries[0].name, "On Posted");
  assert.match(createEventTimelineMarkdown(timeline), /Posting documentation/);
});

test("traces a call when the cursor is inside its arguments and stops at an unconditional exit", () => {
  const source = [
    "codeunit 1 Caller {",
    "procedure Start() begin",
    "  OnA(42);",
    "  exit;",
    "  OnB();",
    "end;",
    "[IntegrationEvent(false, false)] procedure OnA(Value: Integer) begin end;",
    "[IntegrationEvent(false, false)] procedure OnB() begin end;",
    "}",
  ].join("\n");
  const timeline = createEventTimeline(fixture(source), "test.al", 3, 7);
  assert.deepEqual(timeline.entries.map((entry) => entry.name), ["OnA"]);
});

test("keeps same-named subscriber events bound to their owning publisher and bounds output", () => {
  const source = [
    "codeunit 1 Publisher {",
    "procedure Start() begin OnStart(); end;",
    "[IntegrationEvent(false, false)] procedure OnStart() begin end;",
    "}",
    "codeunit 2 OtherPublisher {",
    "[IntegrationEvent(false, false)] procedure OnStart() begin end;",
    "}",
    "codeunit 3 Subscriber {",
    "[EventSubscriber(ObjectType::Codeunit, Codeunit::OtherPublisher, 'OnStart', '', false, false)]",
    "local procedure Handle() begin OnNested(); end;",
    "[IntegrationEvent(false, false)] procedure OnNested() begin end;",
    "}",
  ].join("\n");
  assert.deepEqual(createEventTimeline(fixture(source), "test.al", 2).entries.map((entry) => entry.name), ["OnStart"]);
  const repeated = [
    "codeunit 1 Caller {",
    "procedure Start() begin",
    Array.from({ length: 300 }, (_, index) => `Unknown${index}();`).join(" "),
    "OnStart();".repeat(501),
    "end;",
    "[IntegrationEvent(false, false)] procedure OnStart() begin end;",
    "}",
  ].join("\n");
  const timeline = createEventTimeline(fixture(repeated), "test.al", 2);
  assert.equal(timeline.entries.length, 500);
  assert.ok(timeline.warnings.some((warning) => warning.includes("truncated")));
  assert.ok(timeline.warnings.some((warning) => warning.includes("Additional coverage")));
  assert.ok(timeline.warnings.some((warning) => warning.includes("not an observed runtime trace")));
});
