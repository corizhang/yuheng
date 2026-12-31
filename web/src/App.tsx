import { useEffect, useState } from 'react';
import type { components } from '../../contracts/generated';

type HealthResponse = components['schemas']['HealthResponse'];

type LoadState =
  | { phase: 'loading' }
  | { phase: 'ok'; health: HealthResponse }
  | { phase: 'error'; message: string };

function isHealthResponse(value: unknown): value is HealthResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.status === 'ok' &&
    record.service === 'yuheng-server' &&
    record.apiVersion === 'v1' &&
    typeof record.schemaVersion === 'number' &&
    Number.isInteger(record.schemaVersion) &&
    record.schemaVersion >= 1
  );
}

export function App() {
  const [state, setState] = useState<LoadState>({ phase: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    let active = true;

    async function checkHealth(): Promise<void> {
      try {
        const response = await fetch('/api/v1/health', {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const body: unknown = await response.json();
        if (!isHealthResponse(body)) {
          throw new Error('响应结构不符合契约');
        }
        if (active) {
          setState({ phase: 'ok', health: body });
        }
      } catch (error: unknown) {
        if (!active) {
          return;
        }
        let message = '未知错误';
        if (error instanceof DOMException && error.name === 'AbortError') {
          message = '请求超时（5 秒）';
        } else if (error instanceof Error) {
          message = error.message;
        }
        setState({ phase: 'error', message });
      } finally {
        window.clearTimeout(timeout);
      }
    }

    void checkHealth();
    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  return (
    <div className="page">
      <header className="masthead">
        <div>
          <p className="eyebrow">YUHENG · W0-B</p>
          <h1>余衡</h1>
        </div>
        <span className="stage-tag">工程骨架</span>
      </header>

      <main className="card" aria-live="polite">
        <div className="card-heading">
          <h2>本地服务健康状态</h2>
          <span
            className={
              state.phase === 'ok'
                ? 'status status-ok'
                : state.phase === 'error'
                  ? 'status status-error'
                  : 'status status-loading'
            }
          >
            {state.phase === 'ok'
              ? '正常'
              : state.phase === 'error'
                ? '失败'
                : '检查中'}
          </span>
        </div>

        {state.phase === 'loading' && (
          <p className="message">正在请求 /api/v1/health…</p>
        )}

        {state.phase === 'ok' && (
          <dl className="facts">
            <div>
              <dt>服务</dt>
              <dd>{state.health.service}</dd>
            </div>
            <div>
              <dt>API 版本</dt>
              <dd>{state.health.apiVersion}</dd>
            </div>
            <div>
              <dt>数据库迁移版本</dt>
              <dd>{state.health.schemaVersion}</dd>
            </div>
          </dl>
        )}

        {state.phase === 'error' && (
          <div className="message message-error">
            <p>无法连接本地服务端健康检查：{state.message}</p>
            <p className="hint">
              请确认服务端仅监听本机回环地址 127.0.0.1:8787，并通过本地开发或预览代理访问。
            </p>
          </div>
        )}

        <p className="disclaimer">
          当前页面仅用于验证 W0-B 工程骨架与真实健康检查。尚未实现账户、交易、预算、导入、同步或 AI
          功能，不展示任何财务数据或真实用户信息。
        </p>
      </main>

      <footer className="footer">MIT License · 仅本地回环开发用途</footer>
    </div>
  );
}
