import { buildApp, type AppHandle } from './app.js';

const LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') {
    return DEFAULT_PORT;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('YUHENG_PORT 必须是 1-65535 的整数');
  }
  return port;
}

async function main(): Promise<void> {
  const port = parsePort(process.env.YUHENG_PORT);
  let handle: AppHandle | undefined;
  try {
    handle = await buildApp({
      dbPath: process.env.YUHENG_DB_PATH ?? './data/yuheng.db',
    });
    const address = await handle.app.listen({ host: LOOPBACK_HOST, port });
    console.log(`余衡工程骨架服务已启动：${address}`);

    let closing = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (closing) {
        return;
      }
      closing = true;
      console.log(`收到 ${signal}，正在关闭服务`);
      try {
        await handle?.app.close();
      } catch {
        process.exitCode = 1;
      }
    };
    process.once('SIGINT', () => {
      void shutdown('SIGINT');
    });
    process.once('SIGTERM', () => {
      void shutdown('SIGTERM');
    });
  } catch (error: unknown) {
    if (handle !== undefined) {
      await handle.app.close().catch(() => undefined);
    }
    console.error('启动失败：', error instanceof Error ? error.message : '未知错误');
    process.exitCode = 1;
  }
}

void main();
