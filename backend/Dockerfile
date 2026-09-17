# API 与 Worker 共用同一镜像，仅入口命令不同（见 deploy/k8s/20-api.yaml 与 30-worker.yaml）。
# 基础镜像可用 --build-arg 覆盖（例如国内构建走集群同款镜像源）：
#   docker buildx build --platform linux/amd64 \
#     --build-arg NODE_IMAGE=m.daocloud.io/docker.io/library/node:22-alpine ...
ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "dist/api/index.js"]