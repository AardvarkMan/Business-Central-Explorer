import type sqlite3 from "sqlite3";
import type { AnalysisIndexWriter } from "./analyzer";
import { ObjectInfo, RelationshipInfo, UsageInfo } from "./model";

type Value = string | number | null;
type Pending = { sql: string; values: Value[] };

export class AnalysisIndex implements AnalysisIndexWriter {
  private readonly pending: Pending[] = [];

  private constructor(private readonly db: sqlite3.Database) {}

  static async open(filePath: string): Promise<AnalysisIndex> {
    const sqlite = await import("sqlite3");
    const db = await new Promise<sqlite3.Database>((resolve, reject) => {
      const connection = new sqlite.Database(filePath, (error) => error ? reject(error) : resolve(connection));
    });
    db.configure("busyTimeout", 30000);
    db.serialize();
    const index = new AnalysisIndex(db);
    try {
      const version = await index.all<{ user_version: number }>("PRAGMA user_version");
      if (version[0].user_version !== 3) {
        await index.exec("DROP TABLE IF EXISTS snapshot_state; DROP TABLE IF EXISTS usages; DROP TABLE IF EXISTS relationships; DROP TABLE IF EXISTS objects;");
      }
      await index.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS objects (
          key TEXT PRIMARY KEY, name TEXT NOT NULL, id TEXT NOT NULL,
          package_name TEXT NOT NULL, source_type TEXT NOT NULL, search_name TEXT NOT NULL, search_package TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS relationships (
          source_key TEXT NOT NULL, target_key TEXT NOT NULL, type TEXT NOT NULL,
          conditional INTEGER NOT NULL, source_line INTEGER,
          PRIMARY KEY (source_key, target_key, type)
        );
        CREATE TABLE IF NOT EXISTS usages (
          symbol_key TEXT NOT NULL, object_key TEXT NOT NULL, member TEXT NOT NULL,
          line INTEGER NOT NULL, excerpt TEXT NOT NULL, member_normalized TEXT NOT NULL, member_search TEXT NOT NULL, excerpt_normalized TEXT NOT NULL,
          PRIMARY KEY (symbol_key, object_key, member, line)
        );
        CREATE INDEX IF NOT EXISTS usages_object ON usages(object_key);
        CREATE INDEX IF NOT EXISTS relationships_target ON relationships(target_key);
        CREATE TABLE IF NOT EXISTS snapshot_state (id INTEGER PRIMARY KEY CHECK(id = 1), complete INTEGER NOT NULL);
        PRAGMA user_version = 3;
      `);
      return index;
    } catch (error) {
      await index.close();
      throw error;
    }
  }

  async begin(): Promise<void> {
    await this.exec("BEGIN IMMEDIATE; DELETE FROM usages; DELETE FROM relationships; DELETE FROM objects;");
  }

  async beginSnapshot(): Promise<boolean> {
    await this.exec("BEGIN IMMEDIATE");
    try {
      const state = await this.all<{ complete: number }>("SELECT complete FROM snapshot_state WHERE id = 1");
      if (state[0]?.complete === 1) {
        await this.exec("COMMIT");
        return false;
      }
      await this.exec("DELETE FROM usages; DELETE FROM relationships; DELETE FROM objects; DELETE FROM snapshot_state;");
      return true;
    } catch (error) {
      await this.exec("ROLLBACK");
      throw error;
    }
  }

  async commitSnapshot(): Promise<void> {
    await this.flush();
    await this.exec("INSERT INTO snapshot_state VALUES (1, 1); COMMIT");
  }

  async setObjects(objects: ObjectInfo[]): Promise<void> {
    for (const object of objects) {
      this.pending.push({
        sql: "INSERT INTO objects VALUES (?, ?, ?, ?, ?, ?, ?)",
        values: [object.key, object.name, object.id, object.packageName, object.sourceType,
          `${object.name} ${object.id}`.toLowerCase(), object.packageName.toLowerCase()],
      });
      if (this.pending.length >= 500) await this.flush();
    }
    await this.flush();
  }

  addRelationship(item: RelationshipInfo): void {
    this.pending.push({
      sql: `INSERT INTO relationships VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source_key, target_key, type) DO UPDATE SET
        conditional = MAX(conditional, excluded.conditional),
        source_line = COALESCE(excluded.source_line, source_line)`,
      values: [item.sourceKey, item.targetKey, item.type, item.conditional ? 1 : 0, item.sourceLine ?? null],
    });
  }

  addUsage(item: UsageInfo): void {
    this.pending.push({
      sql: `INSERT INTO usages VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(symbol_key, object_key, member, line) DO UPDATE SET
        excerpt = excluded.excerpt, excerpt_normalized = excluded.excerpt_normalized`,
      values: [item.symbolKey, item.objectKey, item.member ?? "", item.line, item.excerpt,
        (item.member ?? "").trim().toLowerCase(), (item.member ?? "").toLowerCase(), item.excerpt.toLowerCase()],
    });
  }

  async flush(): Promise<void> {
    while (this.pending.length) {
      const batch = this.pending.splice(0, 500);
      const results = await Promise.allSettled(batch.map(({ sql, values }) => this.run(sql, values)));
      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure) throw failure.reason;
    }
  }

  async commit(): Promise<void> {
    await this.flush();
    await this.exec("COMMIT");
  }

  async rollback(): Promise<void> {
    this.pending.length = 0;
    await this.exec("ROLLBACK");
  }

  async counts(): Promise<{ relationships: number; usages: number }> {
    const rows = await this.all<{ relationships: number; usages: number }>(
      "SELECT (SELECT COUNT(*) FROM relationships) AS relationships, (SELECT COUNT(*) FROM usages) AS usages",
    );
    return rows[0];
  }

  async relationships(mode: "all" | "table" | "extends" | "associated", scope?: { name: string; sourceType: string }): Promise<RelationshipInfo[]> {
    const conditions: string[] = [];
    const values: Value[] = [];
    if (mode === "table") conditions.push("r.type LIKE 'TableRelation · %'");
    if (mode === "extends") conditions.push("r.type = 'extends'");
    if (mode === "associated") conditions.push("r.type NOT LIKE 'TableRelation · %'");
    if (scope) {
      conditions.push("s.package_name = ? AND s.source_type = ? AND t.package_name = ? AND t.source_type = ?");
      values.push(scope.name, scope.sourceType, scope.name, scope.sourceType);
    }
    const rows = await this.all<{ sourceKey: string; targetKey: string; type: string; conditional: number; sourceLine: number | null }>(
      `SELECT r.source_key AS sourceKey, r.target_key AS targetKey, r.type, r.conditional, r.source_line AS sourceLine
       FROM relationships r JOIN objects s ON s.key = r.source_key JOIN objects t ON t.key = r.target_key
       ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}`, values,
    );
    return rows.map((row) => ({ ...row, conditional: !!row.conditional, sourceLine: row.sourceLine ?? undefined }));
  }

  async usages(options: { symbolKey?: string; member?: string; query?: string; limit?: number; scope?: { name: string; sourceType: string } } = {}): Promise<UsageInfo[]> {
    const conditions: string[] = [];
    const values: Value[] = [];
    if (options.symbolKey) { conditions.push("u.symbol_key = ?"); values.push(options.symbolKey); }
    if (options.member) { conditions.push("u.member_normalized = ?"); values.push(options.member.trim().toLowerCase()); }
    if (options.query) {
      conditions.push("instr(s.search_name || ' ' || u.member_search || ' ' || o.search_name || ' ' || o.search_package || ' ' || u.line || ' ' || u.excerpt_normalized, ?) > 0");
      values.push(options.query.toLowerCase());
    }
    if (options.scope) {
      conditions.push("s.package_name = ? AND s.source_type = ? AND o.package_name = ? AND o.source_type = ?");
      values.push(options.scope.name, options.scope.sourceType, options.scope.name, options.scope.sourceType);
    }
    const limit = options.limit === undefined ? "" : " LIMIT ?";
    if (options.limit !== undefined) values.push(options.limit);
    const rows = await this.all<{ symbolKey: string; objectKey: string; member: string; line: number; excerpt: string }>(
      `SELECT u.symbol_key AS symbolKey, u.object_key AS objectKey, u.member, u.line, u.excerpt
       FROM usages u JOIN objects s ON s.key = u.symbol_key JOIN objects o ON o.key = u.object_key
       ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY u.rowid${limit}`, values,
    );
    return rows.map((row) => ({ ...row, member: row.member || undefined }));
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.db.close((error) => error ? reject(error) : resolve()));
  }

  private exec(sql: string): Promise<void> {
    return new Promise((resolve, reject) => this.db.exec(sql, (error) => error ? reject(error) : resolve()));
  }

  private run(sql: string, values: Value[]): Promise<void> {
    return new Promise((resolve, reject) => this.db.run(sql, values, (error) => error ? reject(error) : resolve()));
  }

  private all<T>(sql: string, values: Value[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => this.db.all(sql, values, (error, rows: T[]) => error ? reject(error) : resolve(rows)));
  }
}
