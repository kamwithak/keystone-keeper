FROM node:22-slim
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY idl ./idl

# State that must survive a restart lives on the mounted volume.
ENV NODE_ENV=production \
    KEEPER_STATE_FILE=/data/keeper-state.json \
    KEEPER_AUDIT_FILE=/data/keeper-audit.jsonl \
    KEEPER_EVENT_FILE=/data/keeper-events.jsonl \
    KEEPER_KILL_FILE=/data/.keeper-kill

# Node directly, not `npm start`: npm does not reliably pass SIGTERM on, and the
# keeper uses it to finish its tick and save transactions still in flight.
CMD ["node", "--import", "tsx", "src/index.ts"]
