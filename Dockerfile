# ghost.writer on c0mpute Apps: Node 24 + Postgres 18 + pgvector in one image.
# State (PGDATA + the secrets key) is /data, snapshotted by c0mpute to the
# standby holders and restored on failover. No HEALTHCHECK: the c0mpute worker
# probes /health itself, and a Docker HEALTHCHECK fights the snapshot pause.
FROM node:24-alpine
RUN apk add --no-cache postgresql18 postgresql18-client postgresql18-contrib postgresql-pgvector
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node cli ./cli
COPY --chown=node:node start.sh ./start.sh
RUN chmod -R a+rX /app && chmod +x /app/start.sh && install -d -o node -g node -m 700 /data
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 NODE_NO_WARNINGS=1 DATABASE_URL=postgres://ghost@127.0.0.1:5432/ghost DATA_DIR=/data
USER node
EXPOSE 8080
CMD ["/app/start.sh"]
