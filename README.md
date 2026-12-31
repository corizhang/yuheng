# 余衡（YUHENG）

余衡是面向个人使用的记账与资金预算工具。**当前仓库仅包含 W0-B 有限工程骨架**：可构建、可测试的 Web + 服务端 + 共享契约 + SQLite 基础设施 + 最小 CI。

> 当前骨架**尚未实现任何正式财务功能**：没有账户、交易、预算、导入、对账、同步、备份恢复、通知或 AI 功能，也不包含任何真实数据。健康检查页面不是产品 UI，骨架验收不代表 MVP 业务验收。

## 当前范围

- `contracts/`：唯一人工维护的 OpenAPI 3.1 JSON 契约（仅 `GET /api/v1/health`）及由其生成的 TypeScript 类型。
- `server/`：Fastify 应用工厂、仅回环监听入口、单一 SQLite 驱动（`better-sqlite3`）隔离、基础迁移框架与版本校验。迁移仅包含版本元数据表，不含业务表。
- `web/`：React + TypeScript + Vite 工程状态页，通过本地同源代理请求真实健康接口并显示成功/失败。
- `tests/`：合成契约、API 注入、SQLite 迁移/回滚/整数边界测试。
- `deploy/`：单容器 Dockerfile 与 Compose **候选草案**，本阶段未构建、未运行、未验证。
- Android 原生工程、Kotlin 契约生成与真实设备能力本阶段均未创建，属后续独立阶段。

## 环境要求

- Node.js `>=22.12.0 <23`（本骨架以 Node `22.23.4` 验证）
- npm `10.9.9`
- 无需全局安装任何包；无需 Docker 即可完成本地构建与测试

## 安装、检查与构建

依赖使用单一根锁文件 `package-lock.json`，生命周期脚本默认禁用：

```bash
npm ci --ignore-scripts
npm run contracts:generate   # 由 contracts/openapi.json 重新生成 contracts/generated.ts
npm run contracts:check      # 检查生成类型与契约零漂移
npm run lint
npm run typecheck
npm run test
npm run build
```

> `contracts/generated.ts` 为生成文件，不应手改；修改契约后请重新运行 `npm run contracts:generate`。

## 本地运行（仅回环）

```bash
cp .env.example .env   # 示例配置仅含回环默认值，不含任何密钥
npm start              # 服务端默认监听 http://127.0.0.1:8787
npm run dev:web        # 另一个终端启动 Vite，监听 http://127.0.0.1:5173，/api 代理到 8787
```

健康检查：

```bash
curl http://127.0.0.1:8787/api/v1/health
```

预期返回：

```json
{"status":"ok","service":"yuheng-server","apiVersion":"v1","schemaVersion":1}
```

说明：

- 服务端固定绑定 `127.0.0.1`，不提供公网监听；`YUHENG_PORT` 与 `YUHENG_DB_PATH` 可覆盖端口与 SQLite 路径（默认 `./data/yuheng.db`）。
- `web` 的构建产物由 `vite preview`（默认 `127.0.0.1:4173`）预览时同样通过本地代理访问 `/api`；生产静态托管与反向代理尚未验证。
- 本阶段没有任何认证、用户或写入接口；请勿将本地开发服务暴露到不受信网络。

## 契约与数据约定

- API 唯一人工契约源为 `contracts/openapi.json`（OpenAPI 3.1）；服务端健康路由的响应 schema 直接从该静态契约读取，不接受用户输入构造 schema。
- 金额与账务语义（人民币整数分、有界精确序列化、时区、幂等与事务）由既有产品/财务设计约束，将在 W1 实现；当前骨架仅验证 SQLite 整数边界与事务回滚，不含任何业务表或金额逻辑。
- SQLite 仅使用 `better-sqlite3` 单一驱动（包内自带预编译二进制）；`node:sqlite` 未作为运行时驱动。WAL、在线一致性备份/恢复、迁移恢复演练等将在后续阶段验证，当前不作已通过声明。

## 已知限制与未验证项

- 未实现任何 W1–W4 财务、Web 业务、Android 或自动化能力。
- Android 工具链、Kotlin 契约生成、真机与通知采集未开始。
- `deploy/Dockerfile` 与 `deploy/compose.yaml` 仅为未验证草案；本阶段未拉取基础镜像、未构建、未启动容器，镜像标签与网络可达性未确认。
- 浏览器端到端自动化、真实账号、真实账单/通知、DeepSeek 或任何 AI/API 调用均未包含。
- CI 仅在仓库工作流运行后按其实际结果观察，不在本地声明通过。

## 许可证与第三方依赖

本项目采用 [MIT License](./LICENSE)。第三方直接依赖保留各自许可证（主要为 MIT 与 Apache-2.0，例如 Fastify、React、Vite、TypeScript、ESLint、Vitest、better-sqlite3 等）；完整依赖树与许可证以 `package-lock.json` 及各包内 `LICENSE` 文件为准，发布前应完成依赖许可证与安全审查。本项目不包含任何第三方源代码副本。
