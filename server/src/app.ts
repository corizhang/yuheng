import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifySchema } from 'fastify';
import type { components } from '../../contracts/generated.js';
import {
  openDatabase,
  type MigrationResult,
  type SqliteDatabase,
} from './db.js';

type HealthResponse = components['schemas']['HealthResponse'];

export interface AppOptions {
  dbPath?: string;
  migrationsDir?: string;
  logger?: boolean;
}

export interface AppHandle {
  app: FastifyInstance;
  db: SqliteDatabase;
  migration: MigrationResult;
}

export const HEALTH_ROUTE = '/api/v1/health';

interface ContractDocument {
  paths?: Record<string, Record<string, unknown> | undefined>;
  components?: {
    schemas?: Record<string, unknown> | undefined;
  };
}

function findContractPath(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = resolve(current, 'contracts', 'openapi.json');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error('未找到静态契约文件 contracts/openapi.json');
}

function loadHealthResponseSchema(): FastifySchema {
  const contract = JSON.parse(readFileSync(findContractPath(), 'utf8')) as ContractDocument;
  const schema = contract.components?.schemas?.HealthResponse;
  const healthGet = contract.paths?.[HEALTH_ROUTE]?.get;
  if (typeof schema !== 'object' || schema === null) {
    throw new Error('静态契约缺少可信的健康检查定义');
  }
  const schemaRecord = schema as Record<string, unknown>;
  if (
    schemaRecord.additionalProperties !== false ||
    typeof healthGet !== 'object' ||
    healthGet === null
  ) {
    throw new Error('静态契约缺少可信的健康检查定义');
  }
  return schemaRecord as FastifySchema;
}

export async function buildApp(options: AppOptions = {}): Promise<AppHandle> {
  const dbPath = options.dbPath ?? process.env.YUHENG_DB_PATH ?? './data/yuheng.db';
  const opened = openDatabase(
    options.migrationsDir === undefined
      ? { dbPath }
      : { dbPath, migrationsDir: options.migrationsDir },
  );
  const { db, migration } = opened;
  const app = Fastify({ logger: options.logger ?? false });

  app.addHook('onClose', async () => {
    if (db.open) {
      db.close();
    }
  });

  const healthResponseSchema = loadHealthResponseSchema();

  app.get(
    HEALTH_ROUTE,
    {
      schema: {
        response: {
          200: healthResponseSchema,
        },
      },
    },
    async (): Promise<HealthResponse> => {
      const row = db
        .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
        .get() as { version: number };
      return {
        status: 'ok',
        service: 'yuheng-server',
        apiVersion: 'v1',
        schemaVersion: row.version,
      };
    },
  );

  await app.ready();
  return { app, db, migration };
}
