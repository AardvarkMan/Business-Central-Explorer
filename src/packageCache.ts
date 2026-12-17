import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type sqlite3 from "sqlite3";
import { PackageCacheError } from "./analyzer";
import type { PackageCache, ParsedPackage } from "./analyzer";

const cacheVersion = 3;

export class GlobalPackageCache implements PackageCache {
  private constructor(private readonly db: sqlite3.Database, private readonly version: string) {}

  static async open(filePath: string, version = "development"): Promise<GlobalPackageCache> {
    const sqlite = await import("sqlite3");
    const db = await new Promise<sqlite3.Database>((resolve, reject) => {
      const connection = new sqlite.Database(filePath, (error) => error ? reject(error) : resolve(connection));
    });
    db.configure("busyTimeout", 30000);
    const cache = new GlobalPackageCache(db, version);
    try {
      await cache.run("CREATE TABLE IF NOT EXISTS packages (cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL)", []);
      return cache;
    } catch (error) {
      await cache.close();
      throw error;
    }
  }

  async read(packagePath: string, parse: (bytes: Buffer) => Promise<ParsedPackage>): Promise<ParsedPackage> {
    const bytes = await fs.readFile(packagePath);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const key = JSON.stringify([cacheVersion, this.version, path.basename(packagePath), hash]);
    let row: { payload: string } | undefined;
    try {
      row = await this.get(key);
    } catch (error) {
      throw new PackageCacheError(`Could not read the global package cache: ${String(error)}`);
    }
    if (row) {
      let stored: ParsedPackage;
      try {
        stored = JSON.parse(row.payload) as ParsedPackage;
      } catch (error) {
        throw new PackageCacheError(`Invalid global package cache entry: ${String(error)}`);
      }
      return {
        metadata: { ...stored.metadata, path: packagePath },
        objects: stored.objects.map((object) => ({
          ...object,
          sourcePath: `${packagePath}${object.sourcePath}`,
        })),
      };
    }
    const parsed = await parse(bytes);
    const stored: ParsedPackage = {
      metadata: { ...parsed.metadata, path: "" },
      objects: parsed.objects.map((object) => ({
        ...object,
        sourcePath: object.sourcePath.slice(packagePath.length),
      })),
    };
    try {
      await this.run("INSERT OR IGNORE INTO packages (cache_key, payload) VALUES (?, ?)", [key, JSON.stringify(stored)]);
    } catch (error) {
      throw new PackageCacheError(`Could not write the global package cache: ${String(error)}`);
    }
    return parsed;
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.db.close((error) => error ? reject(error) : resolve()));
  }

  private get(key: string): Promise<{ payload: string } | undefined> {
    return new Promise((resolve, reject) => this.db.get(
      "SELECT payload FROM packages WHERE cache_key = ?", [key],
      (error, row: { payload: string } | undefined) => error ? reject(error) : resolve(row),
    ));
  }

  private run(sql: string, values: string[]): Promise<void> {
    return new Promise((resolve, reject) => this.db.run(sql, values, (error) => error ? reject(error) : resolve()));
  }
}
