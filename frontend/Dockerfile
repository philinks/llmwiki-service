# 前端：多阶段构建 —— Node 构建静态资源，Nginx 托管。
# /api 由 Ingress 直连后端 Service（见 deploy/k8s/50-ingress.yaml），Nginx 只做静态托管 + SPA fallback。
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json tsconfig.node.json vite.config.ts index.html ./
COPY src ./src
RUN npm run build

FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]