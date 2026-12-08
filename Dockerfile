FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx vite build
ENV NODE_ENV=production
EXPOSE 4317
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts"]
