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

配置通过**进程环境变量**传入。`.env.example` 仅作为环境变量名称与默认值的参考示例：当前服务端启动脚本直接运行 `node dist/server/src/index.js`，只读取 `process.env`，**不会自动加载 `.env` 文件**（也未引入 dotenv 等加载器），因此复制 `.env.example` 为 `.env` 不会生效，请勿依赖该方式。

默认配置（不设置任何环境变量时）：

- 监听地址固定为 `127.0.0.1`，不提供公网监听
- 端口 `8787`
- SQLite 路径 `./data/yuheng.db`（相对启动目录）

在 Windows Git Bash 中启动（在命令前内联传入环境变量，仅使用合成临时路径，不接触真实账本）：

```bash
YUHENG_PORT=8787 YUHENG_DB_PATH="${TMPDIR:-/tmp}/yuheng-skeleton-demo/yuheng.db" npm start
```

在 Windows PowerShell 中启动（先设置当前会话环境变量再启动）：

```powershell
$env:YUHENG_PORT = '8787'
$env:YUHENG_DB_PATH = Join-Path $env:TEMP 'yuheng-skeleton-demo\yuheng.db'
npm start
```

另开终端启动 Web 开发服务器（`npm run dev:web`，监听 `127.0.0.1:5173`，`/api` 代理到 `127.0.0.1:8787`）：

```bash
npm run dev:web
```

健康检查（服务端默认监听 `127.0.0.1:8787`）：

```bash
curl http://127.0.0.1:8787/api/v1/health
```

预期返回：

```json
{"status":"ok","service":"yuheng-server","apiVersion":"v1","schemaVersion":1}
```

说明：

- 服务端固定绑定 `127.0.0.1`；`YUHENG_PORT` 与 `YUHENG_DB_PATH` 只在启动时通过上述 shell 环境变量覆盖端口与 SQLite 路径（默认端口 `8787`、默认路径 `./data/yuheng.db`）。上面的示例仅指定私有临时目录下的合成数据库路径，不代表需要创建或使用真实账本。
- `web` 的构建产物由 `vite preview`（默认 `127.0.0.1:4173`）预览时同样通过本地代理访问 `/api`；生产静态托管与反向代理尚未验证。
- Vite 的 `/api` 代理固定指向 `http://127.0.0.1:8787`，**不会自动跟随 `YUHENG_PORT` 变化**；如改用其他端口，请同步修改 `web/vite.config.ts` 的代理配置或自行确认前端访问地址。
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
