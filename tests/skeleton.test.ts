import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../server/src/app.js';
import {
  openDatabase,
  runInTransaction,
  type SqliteDatabase,
} from '../server/src/db.js';

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'yuheng-w0b-'));
  temporaryDirectories.push(directory);
  return directory;
}

function listUserTables(db: SqliteDatabase): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe('契约与健康接口', () => {
  it('OpenAPI 3.1 仅声明唯一的版本化健康 GET 路由与精确响应结构', () => {
    const contract = JSON.parse(
      readFileSync(fileURLToPath(new URL('../contracts/openapi.json', import.meta.url)), 'utf8'),
    ) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
      components: {
        schemas: {
          HealthResponse: {
            additionalProperties: boolean;
            required: string[];
            properties: Record<string, { type?: string; const?: string }>;
          };
        };
      };
    };

    expect(contract.openapi).toBe('3.1.0');
    expect(Object.keys(contract.paths)).toEqual(['/api/v1/health']);
    expect(Object.keys(contract.paths['/api/v1/health'] ?? {})).toEqual(['get']);

    const schema = contract.components.schemas.HealthResponse;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['status', 'service', 'apiVersion', 'schemaVersion']);
    expect(schema.properties.status).toEqual({ type: 'string', const: 'ok' });
    expect(schema.properties.service).toEqual({ type: 'string', const: 'yuheng-server' });
    expect(schema.properties.apiVersion).toEqual({ type: 'string', const: 'v1' });

    const generatedTypes = readFileSync(
      fileURLToPath(new URL('../contracts/generated.ts', import.meta.url)),
      'utf8',
    );
    expect(generatedTypes).toContain('"/api/v1/health"');
    expect(generatedTypes).toContain('HealthResponse');
  });

  it('Fastify 注入返回契约规定的精确健康结构，未知路由为 404', async () => {
    const handle = await buildApp({ dbPath: ':memory:' });
    try {
      const response = await handle.app.inject({
        method: 'GET',
        url: '/api/v1/health',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/^application\/json/);
      const payload = response.json<Record<string, unknown>>();
      expect(payload).toEqual({
        status: 'ok',
        service: 'yuheng-server',
        apiVersion: 'v1',
        schemaVersion: 1,
      });
      expect(Object.keys(payload)).toHaveLength(4);
      expect(response.body).not.toMatch(/[A-Za-z]:\\\\|\/Users\/|\/home\/|\/workspace\//);

      const missing = await handle.app.inject({
        method: 'GET',
        url: '/api/v1/not-found',
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.body).not.toContain('yuheng-w0b-');

      const wrongMethod = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/health',
        payload: {},
      });
      expect(wrongMethod.statusCode).toBe(404);
    } finally {
      await handle.app.close();
    }
  });
});

describe('SQLite 基础设施', () => {
  it('建库启用 foreign_keys，记录迁移版本与校验和，重复启动不重复执行', () => {
    const workDir = makeTemporaryDirectory();
    const dbPath = join(workDir, 'synthetic.db');

    const first = openDatabase({ dbPath });
    try {
      expect(first.migration).toEqual({ applied: [1], currentVersion: 1 });
      expect(first.db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(listUserTables(first.db)).toEqual(['app_metadata', 'schema_migrations']);

      const record = first.db
        .prepare('SELECT version, name, checksum FROM schema_migrations')
        .get() as { version: number; name: string; checksum: string };
      expect(record.version).toBe(1);
      expect(record.name).toBe('init');
      expect(record.checksum).toMatch(/^[0-9a-f]{64}$/);

      const metadata = first.db
        .prepare("SELECT value FROM app_metadata WHERE key = 'skeleton_stage'")
        .get() as { value: string };
      expect(metadata.value).toBe('w0-b');

      first.db.exec(`
        CREATE TEMP TABLE fk_parent (id INTEGER PRIMARY KEY);
        CREATE TEMP TABLE fk_child (
          id INTEGER PRIMARY KEY,
          parent_id INTEGER NOT NULL REFERENCES fk_parent(id)
        );
      `);
      expect(() =>
        first.db.prepare('INSERT INTO fk_child (id, parent_id) VALUES (?, ?)').run(1, 999),
      ).toThrow(/FOREIGN KEY constraint failed/);
    } finally {
      first.db.close();
    }

    const second = openDatabase({ dbPath });
    try {
      expect(second.migration).toEqual({ applied: [], currentVersion: 1 });
      expect(
        second.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get(),
      ).toEqual({ count: 1 });
    } finally {
      second.db.close();
    }
  });

  it('事务失败完整回滚', () => {
    const { db } = openDatabase({ dbPath: ':memory:' });
    try {
      expect(() =>
        runInTransaction(db, () => {
          db.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?)').run(
            'rollback_probe',
            'must_not_persist',
          );
          throw new Error('synthetic transaction failure');
        }),
      ).toThrow('synthetic transaction failure');

      const probe = db
        .prepare("SELECT value FROM app_metadata WHERE key = 'rollback_probe'")
        .get();
      expect(probe).toBeUndefined();

      const baseline = db
        .prepare("SELECT value FROM app_metadata WHERE key = 'skeleton_stage'")
        .get() as { value: string };
      expect(baseline.value).toBe('w0-b');
    } finally {
      db.close();
    }
  });

  it('失败迁移不推进版本，已应用迁移校验和不一致时拒绝启动', () => {
    const workDir = makeTemporaryDirectory();
    const migrationsDir = join(workDir, 'migrations');
    mkdirSync(migrationsDir);

    const firstMigration = join(migrationsDir, '0001_ok.sql');
    writeFileSync(
      firstMigration,
      'CREATE TABLE demo_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n',
      'utf8',
    );
    writeFileSync(
      join(migrationsDir, '0002_bad.sql'),
      'CREATE TABLE should_rollback (id INTEGER PRIMARY KEY);\nTHIS IS NOT VALID SQL;\n',
      'utf8',
    );

    const dbPath = join(workDir, 'failed-migration.db');
    expect(() => openDatabase({ dbPath, migrationsDir })).toThrow();

    const raw = new Database(dbPath);
    try {
      const applied = raw
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all() as Array<{ version: number }>;
      expect(applied).toEqual([{ version: 1 }]);

      const tables = raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      expect(tables.map((row) => row.name)).toEqual(['demo_meta', 'schema_migrations']);
    } finally {
      raw.close();
    }

    writeFileSync(
      firstMigration,
      'CREATE TABLE demo_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, extra TEXT);\n',
      'utf8',
    );
    expect(() => openDatabase({ dbPath, migrationsDir })).toThrow(/校验和不一致/);
  });

  it('整数精确读写，非整数与超出 64 位有符号范围的输入被拒绝', () => {
    const { db } = openDatabase({ dbPath: ':memory:' });
    try {
      db.exec(
        "CREATE TEMP TABLE integer_probe (value INTEGER NOT NULL CHECK (typeof(value) = 'integer'))",
      );
      const insert = db.prepare('INSERT INTO integer_probe (value) VALUES (?)');

      insert.run(9_007_199_254_740_991n);
      insert.run(9_007_199_254_740_992n);
      insert.run(9_223_372_036_854_775_807n);
      insert.run(-9_223_372_036_854_775_808n);

      expect(() => insert.run(9_223_372_036_854_775_808n)).toThrow(/too big/);
      expect(() => insert.run(9_223_372_036_854_775_809n)).toThrow(/too big/);
      expect(() => insert.run(1.5)).toThrow(/CHECK constraint failed/);

      const rows = db
        .prepare('SELECT value FROM integer_probe ORDER BY rowid')
        .safeIntegers(true)
        .all() as Array<{ value: bigint }>;
      expect(rows.map((row) => row.value)).toEqual([
        9_007_199_254_740_991n,
        9_007_199_254_740_992n,
        9_223_372_036_854_775_807n,
        -9_223_372_036_854_775_808n,
      ]);
    } finally {
      db.close();
    }
  });
});
