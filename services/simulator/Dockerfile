FROM node:22-alpine
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/
COPY services/simulator/package.json services/simulator/tsconfig.json services/simulator/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/simulator --include-workspace-root=false
COPY packages/shared/src packages/shared/src
COPY services/simulator/src services/simulator/src
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/simulator
WORKDIR /app/services/simulator
CMD ["node", "dist/index.js"]
