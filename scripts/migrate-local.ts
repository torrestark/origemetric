import { migrateSqlite } from "../src/db/migrate.ts";
// Aplica migrations/0001_init.sql no SQLite local (SQLITE_PATH ou tracker.db).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createNodeSqliteExecutor } from "../src/db/node-sqlite.ts";

const path = process.env.SQLITE_PATH ?? "tracker.db";
const executor = createNodeSqliteExecutor(path);
await migrateSqlite(executor);
console.log(`migração aplicada em ${path}`);
executor.close();
