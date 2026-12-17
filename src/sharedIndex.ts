import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AnalysisIndex } from "./analysisIndex";
import { normalizeName } from "./analyzer";
import type { AnalysisIndexWriter } from "./analyzer";
import { ObjectInfo, RelationshipInfo, UsageInfo } from "./model";

type Scope = { name: string; sourceType: string };
type UsageOptions = { symbolKey?: string; member?: string; query?: string; limit?: number; scope?: Scope };
type RelationshipMode = "all" | "table" | "extends" | "associated";

export class SharedAnalysisIndex implements AnalysisIndexWriter {
  private global?: AnalysisIndex;
  private globalWriting = false;
  private readonly packageKeys = new Set<string>();
  private readonly objectOrder = new Map<string, number>();

  constructor(
    private readonly workspace: AnalysisIndex,
    private readonly globalDirectory: string,
    private readonly version = "development",
  ) {}

  get skipPackagePairs(): boolean {
    return !!this.global && !this.globalWriting;
  }

  async begin(): Promise<void> {
    await this.workspace.begin();
  }

  async setObjects(objects: ObjectInfo[]): Promise<void> {
    const hash = createHash("sha256").update(JSON.stringify(["package-snapshot-v3", this.version]));
    const extendedPages = new Set(objects
      .filter((object) => object.sourceType === "package" && object.kind === "pageextension" && object.properties.Extends)
      .map((object) => normalizeName(object.properties.Extends)));
    for (const [ordinal, object] of objects.entries()) {
      this.objectOrder.set(object.key, ordinal);
      if (object.sourceType === "package") this.packageKeys.add(object.key);
      if (object.sourceType !== "package") continue;
      const { sourcePath, sourceText, ...symbols } = object;
      hash.update(JSON.stringify([symbols, sourceText]));
      hash.update("\n");
    }
    // Page extensions resolve Rec against all matching base pages, including workspace pages.
    const pageTables = objects
      .filter((object) => object.sourceType === "workspace" && object.kind === "page" &&
        object.properties.SourceTable && extendedPages.has(normalizeName(object.name)))
      .map((object) => [normalizeName(object.name), normalizeName(object.properties.SourceTable)])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    hash.update(JSON.stringify(pageTables));
    await fs.mkdir(this.globalDirectory, { recursive: true });
    this.global = await AnalysisIndex.open(path.join(this.globalDirectory, `${hash.digest("hex")}.sqlite`));
    this.globalWriting = await this.global.beginSnapshot();
    await this.workspace.setObjects(objects);
    if (this.globalWriting) {
      await this.global.setObjects(objects.filter((object) => object.sourceType === "package"));
    }
  }

  addRelationship(item: RelationshipInfo): void {
    if (this.packageKeys.has(item.sourceKey) && this.packageKeys.has(item.targetKey)) {
      if (this.globalWriting) this.global!.addRelationship(item);
    } else {
      this.workspace.addRelationship(item);
    }
  }

  addUsage(item: UsageInfo): void {
    if (this.packageKeys.has(item.symbolKey) && this.packageKeys.has(item.objectKey)) {
      if (this.globalWriting) this.global!.addUsage(item);
    } else {
      this.workspace.addUsage(item);
    }
  }

  async flush(): Promise<void> {
    await this.workspace.flush();
    if (this.globalWriting) await this.global!.flush();
  }

  async commit(): Promise<void> {
    if (this.globalWriting) {
      await this.global!.commitSnapshot();
      this.globalWriting = false;
    }
    await this.workspace.commit();
  }

  async rollback(): Promise<void> {
    try {
      if (this.globalWriting) {
        await this.global!.rollback();
        this.globalWriting = false;
      }
    } finally {
      await this.workspace.rollback();
    }
  }

  async counts(): Promise<{ relationships: number; usages: number }> {
    const [local, shared] = await Promise.all([this.workspace.counts(), this.requireGlobal().counts()]);
    return { relationships: local.relationships + shared.relationships, usages: local.usages + shared.usages };
  }

  async relationships(mode: RelationshipMode, scope?: Scope): Promise<RelationshipInfo[]> {
    const [local, shared] = await Promise.all([
      this.workspace.relationships(mode, scope), this.requireGlobal().relationships(mode, scope),
    ]);
    return [...local, ...shared];
  }

  async usages(options: UsageOptions = {}): Promise<UsageInfo[]> {
    const [local, shared] = await Promise.all([
      this.workspace.usages(options), this.requireGlobal().usages(options),
    ]);
    const result = [...local, ...shared];
    result.sort((a, b) =>
      (this.objectOrder.get(a.objectKey) ?? 0) - (this.objectOrder.get(b.objectKey) ?? 0) ||
      a.line - b.line,
    );
    return options.limit === undefined ? result : result.slice(0, options.limit);
  }

  async close(): Promise<void> {
    await this.global?.close();
  }

  private requireGlobal(): AnalysisIndex {
    if (!this.global) throw new Error("The shared package index is not available.");
    return this.global;
  }
}
