import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

/** W0-B 仅使用 better-sqlite3 单一 SQLite 驱动；业务账本与备份恢复属后续阶段。 */
export type SqliteDatabase = Database.Database;

export interface MigrationResult {
  applied: number[];
  currentVersion: number;
}

export interface OpenedDatabase {
  db: SqliteDatabase;
  migration: MigrationResult;
}

export interface OpenDatabaseOptions {
  dbPath: string;
  migrationsDir?: string;
}

interface MigrationFile {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

const MIGRATION_FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function defaultMigrationsDir(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = resolve(current, 'migrations');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error('未找到 SQLite 迁移目录');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function listMigrations(migrationsDir: string): MigrationFile[] {
  const entries = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && MIGRATION_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  const migrations: MigrationFile[] = [];
  const seenVersions = new Set<number>();

  for (const fileName of entries) {
    const match = MIGRATION_FILE_PATTERN.exec(fileName);
    if (!match) {
      continue;
    }
    const version = Number.parseInt(match[1] ?? '', 10);
    const name = match[2] ?? '';
    if (!Number.isSafeInteger(version) || version <= 0 || seenVersions.has(version)) {
      throw new Error(`无效或重复的迁移版本：${fileName}`);
    }
    seenVersions.add(version);
    const sql = readFileSync(resolve(migrationsDir, fileName), 'utf8');
    migrations.push({ version, name, sql, checksum: sha256Hex(sql) });
  }

  return migrations.sort((left, right) => left.version - right.version);
}

export function runMigrations(
  db: SqliteDatabase,
  migrationsDir: string = defaultMigrationsDir(),
): MigrationResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY CHECK (typeof(version) = 'integer' AND version > 0),
      name TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL CHECK (length(checksum) = 64),
      applied_at TEXT NOT NULL
    ) STRICT;
  `);

  const migrations = listMigrations(migrationsDir);
  const byVersion = new Map(migrations.map((migration) => [migration.version, migration]));
  const appliedRows = db
    .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; name: string; checksum: string }>;

  for (const row of appliedRows) {
    const migration = byVersion.get(row.version);
    if (!migration || migration.name !== row.name) {
      throw new Error(`已应用迁移缺少对应文件：${row.version}_${row.name}.sql`);
    }
    if (migration.checksum !== row.checksum) {
      throw new Error(`已应用迁移校验和不一致：${row.version}_${row.name}.sql`);
    }
  }

  // F01：在执行任何待应用迁移 SQL 之前，已应用记录必须严格对应当前排序迁移文件列表的完整前缀。
  // 允许未来版本编号合法跳号（如 0001、0003），但拒绝向已应用历史中插入更低版本、漏记中间版本或倒序补执行。
  if (appliedRows.length > migrations.length) {
    throw new Error(
      `迁移历史不一致：已应用记录数（${appliedRows.length}）超过当前迁移文件数（${migrations.length}）`,
    );
  }
  for (let index = 0; index < appliedRows.length; index += 1) {
    const appliedRow = appliedRows[index];
    const expectedFile = migrations[index];
    if (
      appliedRow === undefined ||
      expectedFile === undefined ||
      appliedRow.version !== expectedFile.version
    ) {
      const appliedLabel =
        appliedRow === undefined ? '无' : `${appliedRow.version}_${appliedRow.name}.sql`;
      const expectedLabel =
        expectedFile === undefined ? '无' : `${expectedFile.version}_${expectedFile.name}.sql`;
      throw new Error(
        `迁移顺序不一致：已应用记录必须构成当前排序迁移文件的完整前缀（第 ${index + 1} 项应为 ${expectedLabel}，实际为 ${appliedLabel}）；拒绝在已应用历史中插入历史版本或倒序补执行`,
      );
    }
  }

  const appliedVersions = new Set(appliedRows.map((row) => row.version));
  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
  );
  const applied: number[] = [];

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }
    const applyOne = db.transaction(() => {
      db.exec(migration.sql);
      insertMigration.run(
        migration.version,
        migration.name,
        migration.checksum,
        new Date().toISOString(),
      );
    });
    applyOne();
    applied.push(migration.version);
  }

  const current = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number };

  return { applied, currentVersion: current.version };
}

export function openDatabase(options: OpenDatabaseOptions): OpenedDatabase {
  if (options.dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(options.dbPath)), { recursive: true });
  }
  const db = new Database(options.dbPath);
  try {
    db.pragma('foreign_keys = ON');
    const foreignKeys = db.pragma('foreign_keys', { simple: true });
    if (foreignKeys !== 1) {
      throw new Error('SQLite foreign_keys 未能启用');
    }
    const migration = runMigrations(db, options.migrationsDir ?? defaultMigrationsDir());
    return { db, migration };
  } catch (error) {
    if (db.open) {
      db.close();
    }
    throw error;
  }
}

export function runInTransaction<T>(db: SqliteDatabase, work: () => T): T {
  return db.transaction(work)();
}
