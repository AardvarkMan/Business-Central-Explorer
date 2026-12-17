import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { AnalysisIndex } from "../analysisIndex";
import { analyzeFiles } from "../analyzer";
import { GlobalPackageCache } from "../packageCache";
import { SharedAnalysisIndex } from "../sharedIndex";
import { PackageMetadata, SourceInput } from "../model";

test("shares parsed packages and package references while keeping project references isolated", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bc-shared-"));
  const globalDir = path.join(directory, "global");
  await fs.mkdir(globalDir);
  const packageDir1 = path.join(directory, "project1");
  const packageDir2 = path.join(directory, "project2");
  await fs.mkdir(packageDir1);
  await fs.mkdir(packageDir2);
  const package1 = path.join(packageDir1, "dependency.app");
  const package2 = path.join(packageDir2, "dependency.app");
  const zip = new JSZip();
  zip.file("NavxManifest.xml", "<Package><Name>Dependency</Name><Id>dependency</Id></Package>");
  zip.file("source.al", [
    'table 42 "External Table" { fields { field(1; Name; Text[20]) { } } }',
    'codeunit 43 PackageCaller { var External: Record "External Table"; Project: Record ProjectSpecific; }',
  ].join("\n"));
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  await fs.writeFile(package1, bytes);
  await fs.writeFile(package2, bytes);
  const cache = await GlobalPackageCache.open(path.join(globalDir, "packages.sqlite"));
  const sharedDir = path.join(globalDir, "indexes");
  const indexes: AnalysisIndex[] = [];
  const sharedIndexes: SharedAnalysisIndex[] = [];
  try {
    let firstSourcePath = "";
    for (const [ordinal, packagePath] of [package1, package2].entries()) {
      const metadata: PackageMetadata = { name: `Project ${ordinal}`, id: `project${ordinal}`, path: `project${ordinal}.json` };
      const input: SourceInput = {
        path: `project${ordinal}.al`, sourceType: "workspace", packageName: metadata.name,
        content: [
          `codeunit ${100 + ordinal} ProjectCaller${ordinal} { var External: Record "External Table"; }`,
          ...(ordinal === 1 ? ["table 200 ProjectSpecific { }"] : []),
        ].join("\n"),
      };
      const expected = await analyzeFiles([input], [packagePath], [metadata]);
      const index = await AnalysisIndex.open(path.join(directory, `workspace${ordinal}.sqlite`));
      indexes.push(index);
      const shared = new SharedAnalysisIndex(index, sharedDir);
      sharedIndexes.push(shared);
      await shared.begin();
      const actual = await analyzeFiles([input], [packagePath], [metadata], undefined, shared, cache);
      await shared.commit();
      const canonical = (items: unknown[]) => items.map((item) => JSON.stringify(item)).sort();
      assert.deepEqual(canonical(await shared.relationships("all")), canonical(expected.relationships));
      assert.deepEqual(canonical(await shared.usages()), canonical(expected.usages));
      const packageScope = { name: "Dependency", sourceType: "package" };
      const packageKeys = new Set(expected.objects.filter((object) => object.sourceType === "package").map((object) => object.key));
      assert.deepEqual(canonical(await shared.usages({ scope: packageScope })), canonical(expected.usages.filter((usage) =>
        packageKeys.has(usage.symbolKey) && packageKeys.has(usage.objectKey))));
      assert.equal((await shared.usages({ limit: 1 })).length, 1);
      const projectRefs = await index.usages();
      const packageObject = actual.objects.find((object) => object.name === "PackageCaller")!;
      const packageToProject = projectRefs.filter((usage) => usage.objectKey === packageObject.key);
      assert.equal(packageToProject.length > 0, ordinal === 1);
      assert.ok((await shared.usages()).some((usage) => usage.objectKey === packageObject.key));
      const sourcePath = packageObject.sourcePath;
      assert.ok(sourcePath.startsWith(packagePath));
      if (ordinal === 0) firstSourcePath = sourcePath;
      else assert.notEqual(sourcePath, firstSourcePath);
      assert.equal((await fs.readdir(sharedDir)).filter((name) => name.endsWith(".sqlite")).length, 1);
    }
    let parsed = false;
    await cache.read(package2, async () => { parsed = true; throw new Error("unexpected parse"); });
    assert.equal(parsed, false);
    await fs.writeFile(package2, Buffer.from("changed"));
    await assert.rejects(cache.read(package2, async () => { throw new Error("changed package parsed"); }), /changed package parsed/);
    zip.file("source.al", 'table 50 Replacement { } codeunit 51 NewCaller { var R: Record Replacement; }');
    await fs.writeFile(package2, await zip.generateAsync({ type: "nodebuffer" }));
    const metadata: PackageMetadata = { name: "Changed", id: "changed", path: "changed.json" };
    const input: SourceInput = {
      path: "changed.al", sourceType: "workspace", packageName: metadata.name,
      content: "codeunit 100 User { var R: Record Replacement; }",
    };
    const expected = await analyzeFiles([input], [package2], [metadata]);
    const updatedIndex = await AnalysisIndex.open(path.join(directory, "workspace-changed.sqlite"));
    indexes.push(updatedIndex);
    const updated = new SharedAnalysisIndex(updatedIndex, sharedDir);
    sharedIndexes.push(updated);
    await updated.begin();
    await analyzeFiles([input], [package2], [metadata], undefined, updated, cache);
    await updated.commit();
    const canonical = (items: unknown[]) => items.map((item) => JSON.stringify(item)).sort();
    assert.deepEqual(canonical(await updated.usages()), canonical(expected.usages));
    assert.equal((await fs.readdir(sharedDir)).filter((name) => name.endsWith(".sqlite")).length, 2);
    assert.ok((await sharedIndexes[0].usages()).some((usage) => usage.excerpt.includes("External Table")));
  } finally {
    for (const shared of sharedIndexes) await shared.close();
    for (const index of indexes) await index.close();
    await cache.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("concurrent package snapshot writers wait for the committed shared index", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bc-shared-lock-"));
  const filename = path.join(directory, "shared.sqlite");
  const first = await AnalysisIndex.open(filename);
  const second = await AnalysisIndex.open(filename);
  try {
    assert.equal(await first.beginSnapshot(), true);
    const waiting = second.beginSnapshot();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    await first.commitSnapshot();
    assert.equal(await waiting, false);
  } finally {
    await first.close();
    await second.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("package references account for workspace pages used by package page extensions", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bc-shared-pages-"));
  const archive = path.join(directory, "dependency.app");
  const zip = new JSZip();
  zip.file("NavxManifest.xml", "<Package><Name>Dependency</Name><Id>dependency</Id></Package>");
  zip.file("source.al", [
    "table 42 External { fields { field(1; Name; Text[20]) { } } }",
    'pageextension 43 Extension extends "Shared Card" {',
    "  layout { area(content) { field(Value; Rec.Name) { } } }",
    "}",
  ].join("\n"));
  await fs.writeFile(archive, await zip.generateAsync({ type: "nodebuffer" }));
  const cache = await GlobalPackageCache.open(path.join(directory, "packages.sqlite"));
  try {
    for (const [ordinal, sourceTable] of ["External", "Other"].entries()) {
      const metadata: PackageMetadata = { name: "Project", id: "project", path: "app.json" };
      const input: SourceInput = {
        path: "page.al", packageName: "Project", sourceType: "workspace",
        content: `page 1 "Shared Card" { SourceTable = ${sourceTable}; }`,
      };
      const expected = await analyzeFiles([input], [archive], [metadata]);
      const target = expected.objects.find((object) => object.name === "External")!;
      const extension = expected.objects.find((object) => object.name === "Extension")!;
      assert.equal(expected.usages.some((usage) =>
        usage.symbolKey === target.key && usage.objectKey === extension.key && usage.member === "Name",
      ), ordinal === 0);
      const local = await AnalysisIndex.open(path.join(directory, `workspace${ordinal}.sqlite`));
      const shared = new SharedAnalysisIndex(local, path.join(directory, "indexes"));
      try {
        await shared.begin();
        await analyzeFiles([input], [archive], [metadata], undefined, shared, cache);
        await shared.commit();
        const canonical = (items: unknown[]) => items.map((item) => JSON.stringify(item)).sort();
        assert.deepEqual(canonical(await shared.usages()), canonical(expected.usages));
      } finally {
        await shared.close();
        await local.close();
      }
    }
    assert.equal((await fs.readdir(path.join(directory, "indexes"))).filter((name) => name.endsWith(".sqlite")).length, 2);
  } finally {
    await cache.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
