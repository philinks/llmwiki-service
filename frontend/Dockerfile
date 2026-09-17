# 前端：多阶段构建 —— Node 构建静态资源，Nginx 托管。
# 入口是 frontend-svc 的 LoadBalancer（集群无 IngressClass），/api 由本容器的 Nginx 反代到 api-svc
# （见 nginx.conf），前端保持相对路径请求。
# 基础镜像可用 --build-arg 覆盖（例如国内构建走集群同款镜像源）：
#   docker buildx build --platform linux/amd64 \
#     --build-arg NODE_IMAGE=m.daocloud.io/docker.io/library/node:22-alpine \
#     --build-arg NGINX_IMAGE=m.daocloud.io/docker.io/library/nginx:1.27-alpine ...
ARG NODE_IMAGE=node:22-alpine
ARG NGINX_IMAGE=nginx:1.27-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json tsconfig.node.json vite.config.ts index.html ./
COPY src ./src
RUN npm run build

FROM ${NGINX_IMAGE}
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]