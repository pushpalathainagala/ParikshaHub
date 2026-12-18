FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/
COPY services/readmodel/package.json services/readmodel/tsconfig.json services/readmodel/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/readmodel --include-workspace-root=false
COPY packages/shared/src packages/shared/src
COPY services/readmodel/prisma services/readmodel/prisma
COPY services/readmodel/src services/readmodel/src
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/readmodel
WORKDIR /app/services/readmodel
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
