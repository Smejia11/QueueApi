# Build: compile TypeScript with dev dependencies.
FROM node:25-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Production dependencies only.
FROM node:25-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Runtime: compiled code + production node_modules, as the unprivileged "node" user.
FROM node:25-alpine
WORKDIR /app
ENV NODE_ENV=prod
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/DeployPackage ./DeployPackage
COPY package.json ./
USER node
EXPOSE 9091
CMD ["node", "DeployPackage/app.js"]
