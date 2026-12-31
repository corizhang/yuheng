import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type * as FastifyModule from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../server/src/app.js';
import {
  openDatabase,
  runInTransaction,
  type SqliteDatabase,
} from '../server/src/db.js';
import type * as DbModule from '../server/src/db.js';

// F02 专项测试辅助：仅捕获真实实例/连接并在指定初始化阶段注入故障，不替换真实 SQLite 与 Fastify 行为。
const injection = vi.hoisted(() => ({
  createdAppCount: 0,
  openedDatabases: [] as Array<{ open: boolean }>,
  appCloseCalls: 0,
  syncRegistrationError: null as Error | null,
  readyError: null as Error | null,
  closeError: null as Error | null,
}));

vi.mock('fastify', async (importOriginal) => {
  const actual = await importOriginal<typeof FastifyModule>();
  const realFastify = actual.default as unknown as (
    options?: unknown,
  ) => FastifyModule.FastifyInstance;
  const wrappedFastify = (options?: unknown) => {
    const instance = realFastify(options);
    injection.createdAppCount += 1;

    const originalGet = instance.get.bind(instance) as (...callArgs: unknown[]) => unknown;
    instance.get = ((...callArgs: unknown[]) => {
      if (injection.syncRegistrationError !== null) {
        throw injection.syncRegistrationError;
      }
      return originalGet(...callArgs);
    }) as unknown as typeof instance.get;

    const originalReady = instance.ready.bind(instance) as (...callArgs: unknown[]) => unknown;
    instance.ready = ((...callArgs: unknown[]) => {
      if (injection.readyError !== null) {
        const callback = callArgs[0];
        if (typeof callback === 'function') {
          (callback as (error: Error | null) => void)(injection.readyError);
          return undefined;
        }
        return Promise.reject(injection.readyError);
      }
      return originalReady(...callArgs);
    }) as unknown as typeof instance.ready;

    const originalClose = instance.close.bind(instance) as (...callArgs: unknown[]) => unknown;
    instance.close = ((...callArgs: unknown[]) => {
      injection.appCloseCalls += 1;
      if (injection.closeError !== null) {
        return Promise.reject(injection.closeError);
      }
      return originalClose(...callArgs);
    }) as unknown as typeof instance.close;

    return instance;
  };
  return {
    ...actual,
    default: wrappedFastify as unknown as typeof actual.default,
  };
});

vi.mock('../server/src/db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    openDatabase: (options: Parameters<typeof actual.openDatabase>[0]) => {
      const opened = actual.openDatabase(options);
      injection.openedDatabases.push(opened.db);
      return opened;
    },
  };
});

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'yuheng-w0b-'));
  temporaryDirectories.push(directory);
  return directory;
}

function makeMigrationsDir(): string {
  const directory = join(makeTemporaryDirectory(), 'migrations');
  mkdirSync(directory);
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

function readMigrationRows(db: SqliteDatabase): Array<{
  version: number;
  name: string;
  checksum: string;
}> {
  return db
    .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; name: string; checksum: string }>;
}

beforeEach(() => {
  injection.createdAppCount = 0;
  injection.openedDatabases.length = 0;
  injection.appCloseCalls = 0;
  injection.syncRegistrationError = null;
  injection.readyError = null;
  injection.closeError = null;
});

afterEach(() => {
  vi.restoreAllMocks();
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

describe('F01 迁移顺序与历史完整性（T01–T03）', () => {
  it('T01 已有 0001/0003 合法历史后新增 0002 与 0004，拒绝启动且两个待应用迁移均未执行', () => {
    const migrationsDir = makeMigrationsDir();
    const dbPath = join(makeTemporaryDirectory(), 't01-history.db');

    writeFileSync(
      join(migrationsDir, '0001_init.sql'),
      'CREATE TABLE ledger_probe (id INTEGER PRIMARY KEY, note TEXT NOT NULL);\n' +
        "INSERT INTO ledger_probe (id, note) VALUES (1, 'original-0001');\n",
      'utf8',
    );
    writeFileSync(
      join(migrationsDir, '0003_third.sql'),
      'CREATE TABLE marker_0003 (id INTEGER PRIMARY KEY);\n' +
        "INSERT INTO ledger_probe (id, note) VALUES (3, 'original-0003');\n",
      'utf8',
    );

    const first = openDatabase({ dbPath, migrationsDir });
    let originalRows: Array<{ version: number; name: string; checksum: string }> = [];
    try {
      expect(first.migration).toEqual({ applied: [1, 3], currentVersion: 3 });
      originalRows = readMigrationRows(first.db);
      expect(originalRows.map((row) => [row.version, row.name])).toEqual([
        [1, 'init'],
        [3, 'third'],
      ]);
    } finally {
      first.db.close();
    }

    // 后来新增插队的较低版本 0002 与更高版本 0004，二者 SQL 都会写入可观察的表与数据。
    writeFileSync(
      join(migrationsDir, '0002_retroactive.sql'),
      'CREATE TABLE inserted_0002 (id INTEGER PRIMARY KEY);\n' +
        "INSERT INTO ledger_probe (id, note) VALUES (2, 'retroactive-0002');\n",
      'utf8',
    );
    writeFileSync(
      join(migrationsDir, '0004_fourth.sql'),
      'CREATE TABLE inserted_0004 (id INTEGER PRIMARY KEY);\n' +
        "INSERT INTO ledger_probe (id, note) VALUES (4, 'pending-0004');\n",
      'utf8',
    );

    expect(() => openDatabase({ dbPath, migrationsDir })).toThrow(/完整前缀/);

    const raw = new Database(dbPath);
    try {
      expect(readMigrationRows(raw)).toEqual(originalRows);
      expect(listUserTables(raw)).toEqual(['ledger_probe', 'marker_0003', 'schema_migrations']);
      expect(
        raw.prepare('SELECT id, note FROM ledger_probe ORDER BY id').all(),
      ).toEqual([
        { id: 1, note: 'original-0001' },
        { id: 3, note: 'original-0003' },
      ]);
    } finally {
      raw.close();
    }
  });

  it('T02a 已应用记录缺少排序列表中更早文件时拒绝，且不执行该待应用迁移', () => {
    const migrationsDir = makeMigrationsDir();
    const dbPath = join(makeTemporaryDirectory(), 't02a-earlier.db');

    writeFileSync(
      join(migrationsDir, '0003_third.sql'),
      'CREATE TABLE marker_0003 (id INTEGER PRIMARY KEY);\nINSERT INTO marker_0003 (id) VALUES (3);\n',
      'utf8',
    );
    const first = openDatabase({ dbPath, migrationsDir });
    try {
      expect(first.migration).toEqual({ applied: [3], currentVersion: 3 });
    } finally {
      first.db.close();
    }

    writeFileSync(
      join(migrationsDir, '0001_earlier.sql'),
      'CREATE TABLE marker_0001 (id INTEGER PRIMARY KEY);\nINSERT INTO marker_0001 (id) VALUES (1);\n',
      'utf8',
    );
    expect(() => openDatabase({ dbPath, migrationsDir })).toThrow(/完整前缀/);

    const raw = new Database(dbPath);
    try {
      expect(readMigrationRows(raw).map((row) => row.version)).toEqual([3]);
      expect(listUserTables(raw)).toEqual(['marker_0003', 'schema_migrations']);
      expect(raw.prepare('SELECT COUNT(*) AS count FROM marker_0003').get()).toEqual({ count: 1 });
    } finally {
      raw.close();
    }
  });

  it('T02b 已应用序列出现中间缺口时拒绝，且不执行缺口处待应用迁移', () => {
    const migrationsDir = makeMigrationsDir();
    const dbPath = join(makeTemporaryDirectory(), 't02b-gap.db');

    writeFileSync(
      join(migrationsDir, '0001_init.sql'),
      'CREATE TABLE marker_0001 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    writeFileSync(
      join(migrationsDir, '0003_third.sql'),
      'CREATE TABLE marker_0003 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    const first = openDatabase({ dbPath, migrationsDir });
    try {
      expect(first.migration).toEqual({ applied: [1, 3], currentVersion: 3 });
    } finally {
      first.db.close();
    }

    writeFileSync(
      join(migrationsDir, '0002_gap.sql'),
      'CREATE TABLE marker_0002 (id INTEGER PRIMARY KEY);\nINSERT INTO marker_0002 (id) VALUES (2);\n',
      'utf8',
    );
    expect(() => openDatabase({ dbPath, migrationsDir })).toThrow(/完整前缀/);

    const raw = new Database(dbPath);
    try {
      expect(readMigrationRows(raw).map((row) => row.version)).toEqual([1, 3]);
      expect(listUserTables(raw)).toEqual(['marker_0001', 'marker_0003', 'schema_migrations']);
    } finally {
      raw.close();
    }
  });

  it('T02c 缺失已应用文件、名称漂移与校验和漂移均拒绝，且不执行后续待应用迁移', () => {
    // 缺失已应用文件
    const missingDir = makeMigrationsDir();
    const missingDbPath = join(makeTemporaryDirectory(), 't02c-missing.db');
    writeFileSync(
      join(missingDir, '0001_init.sql'),
      'CREATE TABLE marker_0001 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    writeFileSync(
      join(missingDir, '0002_second.sql'),
      'CREATE TABLE marker_0002 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    const missingFirst = openDatabase({ dbPath: missingDbPath, migrationsDir: missingDir });
    try {
      expect(missingFirst.migration).toEqual({ applied: [1, 2], currentVersion: 2 });
    } finally {
      missingFirst.db.close();
    }
    unlinkSync(join(missingDir, '0002_second.sql'));
    writeFileSync(
      join(missingDir, '0003_pending.sql'),
      'CREATE TABLE marker_0003 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    expect(() => openDatabase({ dbPath: missingDbPath, migrationsDir: missingDir })).toThrow(
      /缺少对应文件/,
    );
    const missingRaw = new Database(missingDbPath);
    try {
      expect(readMigrationRows(missingRaw).map((row) => row.version)).toEqual([1, 2]);
      expect(listUserTables(missingRaw)).toEqual(['marker_0001', 'marker_0002', 'schema_migrations']);
    } finally {
      missingRaw.close();
    }

    // 名称漂移（版本号存在但文件名不同）
    const nameDir = makeMigrationsDir();
    const nameDbPath = join(makeTemporaryDirectory(), 't02c-name.db');
    writeFileSync(
      join(nameDir, '0001_init.sql'),
      'CREATE TABLE marker_0001 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    const nameFirst = openDatabase({ dbPath: nameDbPath, migrationsDir: nameDir });
    try {
      expect(nameFirst.migration).toEqual({ applied: [1], currentVersion: 1 });
    } finally {
      nameFirst.db.close();
    }
    renameSync(join(nameDir, '0001_init.sql'), join(nameDir, '0001_renamed.sql'));
    writeFileSync(
      join(nameDir, '0002_pending.sql'),
      'CREATE TABLE marker_0002 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    expect(() => openDatabase({ dbPath: nameDbPath, migrationsDir: nameDir })).toThrow(
      /缺少对应文件/,
    );
    const nameRaw = new Database(nameDbPath);
    try {
      expect(readMigrationRows(nameRaw).map((row) => row.version)).toEqual([1]);
      expect(listUserTables(nameRaw)).toEqual(['marker_0001', 'schema_migrations']);
    } finally {
      nameRaw.close();
    }

    // 校验和漂移
    const checksumDir = makeMigrationsDir();
    const checksumDbPath = join(makeTemporaryDirectory(), 't02c-checksum.db');
    const checksumFile = join(checksumDir, '0001_init.sql');
    writeFileSync(checksumFile, 'CREATE TABLE marker_0001 (id INTEGER PRIMARY KEY);\n', 'utf8');
    const checksumFirst = openDatabase({ dbPath: checksumDbPath, migrationsDir: checksumDir });
    try {
      expect(checksumFirst.migration).toEqual({ applied: [1], currentVersion: 1 });
    } finally {
      checksumFirst.db.close();
    }
    writeFileSync(checksumFile, 'CREATE TABLE marker_0001 (id INTEGER PRIMARY KEY UNIQUE);\n', 'utf8');
    writeFileSync(
      join(checksumDir, '0002_pending.sql'),
      'CREATE TABLE marker_0002 (id INTEGER PRIMARY KEY);\n',
      'utf8',
    );
    expect(() => openDatabase({ dbPath: checksumDbPath, migrationsDir: checksumDir })).toThrow(
      /校验和不一致/,
    );
    const checksumRaw = new Database(checksumDbPath);
    try {
      expect(readMigrationRows(checksumRaw).map((row) => row.version)).toEqual([1]);
      expect(listUserTables(checksumRaw)).toEqual(['marker_0001', 'schema_migrations']);
    } finally {
      checksumRaw.close();
    }
  });

  it('T03 合法跳号与后续更高版本正常执行，重复启动幂等且不重复执行 SQL', () => {
    const migrationsDir = makeMigrationsDir();
    const dbPath = join(makeTemporaryDirectory(), 't03-legal.db');

    writeFileSync(
      join(migrationsDir, '0001_base.sql'),
      'CREATE TABLE base_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);\n' +
        "INSERT INTO base_items (id, label) VALUES (1, 'base');\n",
      'utf8',
    );
    writeFileSync(
      join(migrationsDir, '0003_skip.sql'),
      'CREATE TABLE marker_0003 (id INTEGER PRIMARY KEY);\n' +
        "INSERT INTO base_items (id, label) VALUES (3, 'third');\n",
      'utf8',
    );

    // 新空库：合法跳号 0001 -> 0003
    const first = openDatabase({ dbPath, migrationsDir });
    try {
      expect(first.migration).toEqual({ applied: [1, 3], currentVersion: 3 });
      expect(
        first.db.prepare('SELECT id FROM base_items ORDER BY id').all(),
      ).toEqual([{ id: 1 }, { id: 3 }]);
    } finally {
      first.db.close();
    }

    // 重复启动：不重复执行
    const second = openDatabase({ dbPath, migrationsDir });
    try {
      expect(second.migration).toEqual({ applied: [], currentVersion: 3 });
      expect(
        second.db.prepare('SELECT COUNT(*) AS count FROM base_items').get(),
      ).toEqual({ count: 2 });
    } finally {
      second.db.close();
    }

    // 已存在库新增更高版本 0004：仅执行新增项
    writeFileSync(
      join(migrationsDir, '0004_fourth.sql'),
      'CREATE TABLE marker_0004 (id INTEGER PRIMARY KEY);\n' +
        "INSERT INTO base_items (id, label) VALUES (4, 'fourth');\n",
      'utf8',
    );
    const third = openDatabase({ dbPath, migrationsDir });
    try {
      expect(third.migration).toEqual({ applied: [4], currentVersion: 4 });
      expect(listUserTables(third.db)).toEqual([
        'base_items',
        'marker_0003',
        'marker_0004',
        'schema_migrations',
      ]);
    } finally {
      third.db.close();
    }

    // 再次新增跳号更高版本 0006（合法跳过 0005）
    writeFileSync(
      join(migrationsDir, '0006_later.sql'),
      'CREATE TABLE marker_0006 (id INTEGER PRIMARY KEY);\n' +
        "INSERT INTO base_items (id, label) VALUES (6, 'sixth');\n",
      'utf8',
    );
    const fourth = openDatabase({ dbPath, migrationsDir });
    try {
      expect(fourth.migration).toEqual({ applied: [6], currentVersion: 6 });
      expect(
        fourth.db.prepare('SELECT id FROM base_items ORDER BY id').all(),
      ).toEqual([{ id: 1 }, { id: 3 }, { id: 4 }, { id: 6 }]);
    } finally {
      fourth.db.close();
    }

    const fifth = openDatabase({ dbPath, migrationsDir });
    try {
      expect(fifth.migration).toEqual({ applied: [], currentVersion: 6 });
      expect(
        fifth.db.prepare('SELECT COUNT(*) AS count FROM base_items').get(),
      ).toEqual({ count: 4 });
    } finally {
      fifth.db.close();
    }
  });
});

describe('F02 应用初始化失败资源清理（T04–T06）', () => {
  it('T04 同步注册阶段失败时关闭真实 SQLite 连接并保留原始错误', async () => {
    const dbPath = join(makeTemporaryDirectory(), 't04-sync-failure.db');
    const failure = new Error('synthetic sync registration failure');
    injection.syncRegistrationError = failure;

    let caught: unknown;
    try {
      await buildApp({ dbPath });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(injection.createdAppCount).toBe(1);
    expect(injection.appCloseCalls).toBe(1);
    expect(injection.openedDatabases).toHaveLength(1);
    expect(injection.openedDatabases[0]?.open).toBe(false);

    // 失败前的迁移已完成且数据库文件仍可正常打开，未被破坏。
    const raw = new Database(dbPath);
    try {
      expect(readMigrationRows(raw).map((row) => row.version)).toEqual([1]);
    } finally {
      raw.close();
    }
  });

  it('T05a 异步 ready 失败时走实例关闭流程、关闭真实 DB 并保留原始错误', async () => {
    const dbPath = join(makeTemporaryDirectory(), 't05a-ready-failure.db');
    const failure = new Error('synthetic async ready failure');
    injection.readyError = failure;

    let caught: unknown;
    try {
      await buildApp({ dbPath });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(injection.createdAppCount).toBe(1);
    expect(injection.appCloseCalls).toBe(1);
    expect(injection.openedDatabases).toHaveLength(1);
    expect(injection.openedDatabases[0]?.open).toBe(false);
  });

  it('T05b app.close 自身失败时兜底关闭 DB、不掩盖原始错误并输出脱敏诊断', async () => {
    const workDir = makeTemporaryDirectory();
    const dbPath = join(workDir, 't05b-close-failure.db');
    const readyFailure = new Error('synthetic async ready failure');
    const closeFailure = new Error('synthetic close failure sensitive-message');
    injection.readyError = readyFailure;
    injection.closeError = closeFailure;

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let caught: unknown;
      try {
        await buildApp({ dbPath });
      } catch (error: unknown) {
        caught = error;
      }

      expect(caught).toBe(readyFailure);
      expect(caught).not.toBe(closeFailure);
      expect(injection.createdAppCount).toBe(1);
      expect(injection.appCloseCalls).toBe(1);
      expect(injection.openedDatabases).toHaveLength(1);
      expect(injection.openedDatabases[0]?.open).toBe(false);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(logged).toContain('资源清理未完成');
      expect(logged).toContain('Fastify 实例关闭失败');
      expect(logged).toContain('原始初始化失败类型：Error');
      // 脱敏：不输出路径、用户目录或错误消息内容
      expect(logged).not.toContain(workDir);
      expect(logged).not.toContain(dbPath);
      expect(logged).not.toContain('synthetic close failure');
      expect(logged).not.toContain('synthetic async ready failure');
    } finally {
      errorSpy.mockRestore();
    }

    // 兜底关闭后合成数据库文件仍可独立打开，证明连接已真正关闭且文件完整。
    const raw = new Database(dbPath);
    try {
      expect(readMigrationRows(raw).map((row) => row.version)).toEqual([1]);
    } finally {
      raw.close();
    }
  });

  it('T06 正常 buildApp、健康请求 200/未知路由 404 与 close 关闭真实 DB 不回归', async () => {
    const dbPath = join(makeTemporaryDirectory(), 't06-normal.db');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handle = await buildApp({ dbPath });
      expect(injection.createdAppCount).toBe(1);
      expect(injection.openedDatabases).toHaveLength(1);
      expect(injection.openedDatabases[0]?.open).toBe(true);

      const response = await handle.app.inject({ method: 'GET', url: '/api/v1/health' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        status: 'ok',
        service: 'yuheng-server',
        apiVersion: 'v1',
        schemaVersion: 1,
      });

      const missing = await handle.app.inject({ method: 'GET', url: '/api/v1/not-found' });
      expect(missing.statusCode).toBe(404);

      await handle.app.close();
      expect(handle.db.open).toBe(false);
      expect(injection.openedDatabases[0]?.open).toBe(false);
      expect(injection.appCloseCalls).toBe(1);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('F03 环境变量配置说明一致性（T07）', () => {
  it('T07 README、.env.example、启动脚本与代码实际读取方式一致且不含敏感示例', () => {
    const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
    const envExample = readFileSync(
      fileURLToPath(new URL('../.env.example', import.meta.url)),
      'utf8',
    );
    const indexSource = readFileSync(
      fileURLToPath(new URL('../server/src/index.ts', import.meta.url)),
      'utf8',
    );
    const serverPackage = JSON.parse(
      readFileSync(fileURLToPath(new URL('../server/package.json', import.meta.url)), 'utf8'),
    ) as { scripts?: Record<string, string> };

    // 实际启动逻辑：仅读取进程环境变量，不加载 .env 文件
    expect(serverPackage.scripts?.start).toBe('node dist/server/src/index.js');
    expect(indexSource).toContain('process.env.YUHENG_PORT');
    expect(indexSource).toContain('process.env.YUHENG_DB_PATH');
    expect(indexSource).not.toMatch(/dotenv|loadEnvFile/);
    expect(indexSource).not.toMatch(/['"]\.env['"]/);

    // README 不再声称复制 .env 即可生效，并给出真实可执行的 shell 传入方式
    expect(readme).not.toContain('cp .env.example .env');
    expect(readme).toContain('.env.example');
    expect(readme).toContain('不会自动加载 `.env` 文件');
    expect(readme).toContain('127.0.0.1');
    expect(readme).toContain('8787');
    expect(readme).toContain('./data/yuheng.db');
    expect(readme).toContain('Git Bash');
    expect(readme).toContain('PowerShell');
    expect(readme).toContain('YUHENG_DB_PATH="${TMPDIR:-/tmp}/yuheng-skeleton-demo/yuheng.db"');
    expect(readme).toContain(
      "$env:YUHENG_DB_PATH = Join-Path $env:TEMP 'yuheng-skeleton-demo\\yuheng.db'",
    );
    expect(readme).toContain('不会自动跟随 `YUHENG_PORT` 变化');
    expect(readme).not.toMatch(/[A-Za-z]:\\Users|\/Users\/|\/home\//);

    // .env.example 与 README 一致：仅参考、不自动加载、保留默认值、无敏感占位
    expect(envExample).toContain('不会自动加载');
    expect(envExample).toContain('YUHENG_PORT=8787');
    expect(envExample).toContain('YUHENG_DB_PATH=./data/yuheng.db');
    expect(envExample).not.toMatch(/api[_-]?key\s*[:=]\s*\S+|password\s*[:=]|secret\s*[:=]/i);
  });
});
