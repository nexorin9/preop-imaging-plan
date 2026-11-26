# 术前影像测量方案系统 · 容器镜像
#
# 运行时版本说明（**不是** Node 18）：
# 本产品用 Node 内置的 node:sqlite 存库（不引入外部原生依赖，便于院内离线部署），
# 该模块自 Node 22.5 起提供，Node 18 根本没有这个模块，容器一起来就会在打开库时直接报错。
# 因此基线是 Node 22（当前 LTS），与 package.json 的 engines（node >=22.6）一致。
#
# 镜像里不放任何凭据：DICOMWEB_TOKEN / OR_SCHEDULING_TOKEN 等一律由
# 运行环境注入（docker compose 的 env_file，或 systemd 的 EnvironmentFile）。

FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8787 \
    # 容器内必须绑 0.0.0.0，docker-proxy 才连得上；
    # 宿主机侧仍用 127.0.0.1:端口 的发布方式挡住外网（见 docker-compose.yml）。
    PREOP_HOST=0.0.0.0 \
    PREOP_DB_PATH=/data/preop-imaging-plan.db \
    DICOMWEB_TIMEOUT_MS=8000 \
    OR_SCHEDULING_TIMEOUT_MS=8000

WORKDIR /app

# 本产品无第三方运行时依赖（只用 Node 内置模块），
# 因此不需要在镜像里装 node_modules；package.json 仍要带过去（npm scripts 用得上）。
COPY package.json ./
COPY server ./server
COPY web ./web
COPY scripts ./scripts
COPY tests ./tests

# 非 root 运行：固定 uid/gid，库目录与产物目录归它。
# 容器被入侵时拿到的也是这个低权限账号，不是 root。
RUN addgroup -g 10001 -S preop \
 && adduser -u 10001 -S preop -G preop \
 && mkdir -p /data /app/out /app/reports \
 && chown -R preop:preop /data /app/out /app/reports \
 && chmod -R a-w /app/server /app/web

USER preop

EXPOSE 8787

# 健康检查端点恒回 200（进程活着就是活着），这里判的是「进程还在不在」。
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/src/cli.ts", "serve"]
