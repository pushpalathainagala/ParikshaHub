FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/
COPY services/identity-payment/package.json services/identity-payment/tsconfig.json services/identity-payment/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/identity-payment --include-workspace-root=false
COPY packages/shared/src packages/shared/src
COPY services/identity-payment/prisma services/identity-payment/prisma
COPY services/identity-payment/src services/identity-payment/src
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/identity-payment
WORKDIR /app/services/identity-payment
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
