FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json ./
COPY src/ src/
COPY pilot/ pilot/
COPY server/ server/
RUN npm run build && npm run build:pilot && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules/ node_modules/
COPY --from=build /app/dist/ dist/
COPY --from=build /app/artifacts/pilot/ artifacts/pilot/
COPY --from=build /app/src/domain.ts /app/src/import.ts /app/src/investigation.ts src/
COPY --from=build /app/src/evidence/ src/evidence/
COPY --from=build /app/server/ server/
USER node
EXPOSE 8080
CMD ["node","--experimental-strip-types","server/pilot.ts","--hosted"]
