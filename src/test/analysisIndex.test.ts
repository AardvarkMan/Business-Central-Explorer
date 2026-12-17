import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { AnalysisIndex } from "../analysisIndex";
import { analyzeFiles } from "../analyzer";
import { PackageMetadata, SourceInput } from "../model";

test("disk index preserves analysis results and replaces them when extensions change", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bc-index-"));
  const file = path.join(directory, "analysis.sqlite");
  const base: PackageMetadata = { name: "Base", id: "base", path: "base.json" };
  const extra: PackageMetadata = { name: "Extra", id: "extra", path: "extra.json" };
  const inputs: SourceInput[] = [{
    path: "base.al", sourceType: "workspace", packageName: "Base",
    content: [
      'table 1 "Café Customer" { fields { field(1; Name; Text[100]) { } } }',
      'page 2 "Customer Card" { SourceTable = "Café Customer"; }',
      'codeunit 3 Caller { var Customer: Record "Café Customer"; }',
    ].join("\n"),
  }, {
    path: "extra.al", sourceType: "workspace", packageName: "Extra",
    content: 'tableextension 4 CustomerExt extends "Café Customer" { fields { field(2; Code; Code[20]) { } } }',
  }];
  const index = await AnalysisIndex.open(file);
  const canonical = (items: unknown[]) => items.map((item) => JSON.stringify(item)).sort();
  let finalCounts = { relationships: 0, usages: 0 };
  try {
    for (const count of [1, 2, 1]) {
      const currentInputs = inputs.slice(0, count);
      const packages = [base, extra].slice(0, count);
      const expected = await analyzeFiles(currentInputs, [], packages);
      await index.begin();
      const actual = await analyzeFiles(currentInputs, [], packages, undefined, index);
      await index.commit();
      assert.deepEqual(actual.relationships, []);
      assert.deepEqual(actual.usages, []);
      assert.deepEqual(canonical(await index.relationships("all")), canonical(expected.relationships));
      assert.deepEqual(canonical(await index.usages()), canonical(expected.usages));
      assert.deepEqual(await index.counts(), {
        relationships: expected.relationships.length,
        usages: expected.usages.length,
      });

      assert.deepEqual(canonical(await index.usages({ query: "CAFÉ CUSTOMER" })),
        canonical(expected.usages.filter((usage) => {
          const symbol = expected.objects.find((object) => object.key === usage.symbolKey)!;
          const object = expected.objects.find((item) => item.key === usage.objectKey)!;
          return [symbol.name, symbol.id, usage.member, object.name, object.id, object.packageName, usage.line, usage.excerpt]
            .join(" ").toLowerCase().includes("café customer");
        })));
    }
    const before = await index.counts();
    await index.begin();
    await index.setObjects([]);
    await index.rollback();
    assert.deepEqual(await index.counts(), before);
    finalCounts = before;
  } finally {
    await index.close();
  }
  const reopened = await AnalysisIndex.open(file);
  try {
    assert.deepEqual(await reopened.counts(), finalCounts);
  } finally {
    await reopened.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("rebuild resolves existing source against added and removed app packages", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bc-index-app-"));
  const packagePath = path.join(directory, "dependency.app");
  const zip = new JSZip();
  zip.file("SymbolReference.json", JSON.stringify({
    AppId: "dependency", Name: "Dependency", Publisher: "Publisher", Version: "1.0.0.0",
    Tables: [{ Id: 42, Name: "External Table", Fields: [] }],
  }));
  await fs.writeFile(packagePath, await zip.generateAsync({ type: "nodebuffer" }));
  const manifest: PackageMetadata = { name: "Project", id: "project", path: "app.json" };
  const input: SourceInput = {
    path: "source.al", packageName: "Project", sourceType: "workspace",
    content: 'codeunit 10 Caller { var External: Record "External Table"; }',
  };
  const index = await AnalysisIndex.open(path.join(directory, "analysis.sqlite"));
  try {
    for (const paths of [[], [packagePath], []]) {
      await index.begin();
      const analysis = await analyzeFiles([input], paths, [manifest], undefined, index);
      await index.commit();
      const references = await index.usages({ query: "external table" });
      assert.equal(references.length > 0, paths.length > 0);
      assert.equal(analysis.objects.some((object) => object.name === "External Table"), paths.length > 0);
    }
  } finally {
    await index.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
