FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/
COPY services/allocation-admit/package.json services/allocation-admit/tsconfig.json services/allocation-admit/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/allocation-admit --include-workspace-root=false
COPY packages/shared/src packages/shared/src
COPY services/allocation-admit/prisma services/allocation-admit/prisma
COPY services/allocation-admit/src services/allocation-admit/src
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/allocation-admit
WORKDIR /app/services/allocation-admit
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
