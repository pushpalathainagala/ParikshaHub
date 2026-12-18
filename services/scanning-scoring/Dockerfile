FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/
COPY services/scanning-scoring/package.json services/scanning-scoring/tsconfig.json services/scanning-scoring/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/scanning-scoring --include-workspace-root=false
COPY packages/shared/src packages/shared/src
COPY services/scanning-scoring/prisma services/scanning-scoring/prisma
COPY services/scanning-scoring/src services/scanning-scoring/src
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/scanning-scoring
WORKDIR /app/services/scanning-scoring
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
