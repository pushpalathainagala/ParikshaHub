FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/
COPY services/notification/package.json services/notification/tsconfig.json services/notification/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/notification --include-workspace-root=false
COPY packages/shared/src packages/shared/src
COPY services/notification/prisma services/notification/prisma
COPY services/notification/src services/notification/src
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/notification
WORKDIR /app/services/notification
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
