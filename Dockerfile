FROM node:22-slim

RUN apt-get update && apt-get install -y curl git python3 python3-venv make g++ && rm -rf /var/lib/apt/lists/*

# Jira MCP (mcp-atlassian) — Python-пакет, поэтому живёт в собственном venv,
# чтобы не смешиваться с системным python. Запускается по stdio из cli.ts
# (путь переопределяется через JIRA_MCP_COMMAND). Поднимается только у
# инстансов с JIRA_* в env — как и Mattermost MCP.
RUN python3 -m venv /opt/mcp-atlassian \
    && /opt/mcp-atlassian/bin/pip install --no-cache-dir mcp-atlassian==0.23.0

WORKDIR /app

# Зависимости строго по package-lock.json: npm ci ставит ровно записанные
# версии и падает, если файл блокировки расходится с package.json. Обновить
# зависимости — осознанно: npm install/update в проекте, проверить, выложить
# вместе с новым package-lock.json.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/

RUN npx tsc

RUN mkdir -p /app/data /app/workspace/memory /app/workspace/skills

# Заготовки личности: сам workspace/ не в репозитории (агент пишет туда
# личные данные), при старте он разворачивается из этих шаблонов.
COPY templates/ ./templates/
COPY config/ ./config/

# Claude Code CLI (Agent SDK) stores its session state here. Kept under /app/data
# so it lives on the mounted volume and survives restarts (enables session resume).
ENV CLAUDE_CONFIG_DIR=/app/data/claude

# Работаем не от root: любое RCE в зависимостях иначе даёт uid 0 внутри
# контейнера, а при network_mode: host — ещё и в сетевом пространстве машины.
# ВНИМАНИЕ при обновлении работающей установки: смонтированные data/ и
# workspace/ должны принадлежать этому пользователю, иначе контейнер не
# запишет ни базу, ни файлы личности. См. .infra/deploy.md.
RUN chown -R node:node /app
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --retries=3 \
    CMD curl -f http://localhost:3000/health || exit 1

CMD ["node", "dist/index.js"]
