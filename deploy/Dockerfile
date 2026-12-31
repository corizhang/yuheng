# 余衡（YUHENG）W0-B 单容器构建候选草案
# 状态：未验证（DEFERRED）。本阶段未拉取基础镜像、未执行 docker build/run。
# 基础镜像标签、网络可达性、镜像许可、运行用户、静态资源托管与非 root 权限均待后续独立验证。
# 默认不暴露公网；Compose 草案仅将端口绑定到 127.0.0.1。

FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --ignore-scripts

COPY contracts contracts
COPY server server
COPY web web
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/migrations ./server/migrations
COPY --from=build /app/contracts ./contracts
COPY --from=build /app/web/dist ./web/dist

# 仅作为 API 入口草案；静态前端由本草案暂未配置的同源网关/静态服务承载，后续另行验证。
ENV YUHENG_PORT=8787
ENV YUHENG_DB_PATH=/app/data/yuheng.db
EXPOSE 8787
CMD ["node", "server/dist/server/src/index.js"]
