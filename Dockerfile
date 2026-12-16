# build environment
FROM node:22-alpine as build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
# Apply the model-only diff to the build copy. Fail on mismatched context.
RUN apk add --no-cache patch \
    && patch --batch --forward --fuzz=0 -p1 < typed-input.patch \
    && npm run lint \
    && npm run build

# production environment
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/server.ts ./server.ts
COPY --from=build /app/chessComparison.ts ./chessComparison.ts
COPY --from=build /app/chess-benchmark ./chess-benchmark
COPY --from=build /app/serverSecurity.ts ./serverSecurity.ts
COPY --from=build /app/chiikawa.ts ./chiikawa.ts
COPY --from=build /app/voiceComparison.ts ./voiceComparison.ts
COPY --from=build /app/realtimeComparison.ts ./realtimeComparison.ts
COPY --from=build /app/geminiLiveComparison.ts ./geminiLiveComparison.ts
COPY --from=build /app/geminiVoice.ts ./geminiVoice.ts
COPY --from=build /app/voiceEngine.ts ./voiceEngine.ts
COPY --from=build /app/voiceAuth.ts ./voiceAuth.ts

ENV NODE_ENV=production
EXPOSE 8080
ENV PORT=8080

CMD ["npm", "start"]
