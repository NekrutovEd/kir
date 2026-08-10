#!/bin/bash
# Деплой KIR на сервер: упаковать код, залить по SSH, пересобрать контейнеры.
# Данные, workspace и env-файлы на сервере сохраняются.
#
# Настройка (переменные окружения):
#   KIR_SERVER      user@your-server.example   — обязательно
#   KIR_SSH_KEY     путь к приватному ключу    — по умолчанию ~/.ssh/id_ed25519
#   KIR_REMOTE_DIR  каталог на сервере         — по умолчанию ~/kir
#   KIR_PROFILES    профили compose            — например "aurora lyra mcp"
#
# Пример:
#   KIR_SERVER=deploy@example.com KIR_PROFILES="aurora mcp" ./deploy.sh
set -e

SERVER="${KIR_SERVER:?укажи KIR_SERVER, например user@your-server.example}"
SSH_KEY="${KIR_SSH_KEY:-$HOME/.ssh/id_ed25519}"
REMOTE_DIR="${KIR_REMOTE_DIR:-~/kir}"
PROFILES="${KIR_PROFILES:-}"

SSH="ssh -i $SSH_KEY $SERVER"
SCP="scp -i $SSH_KEY"

# "aurora lyra" → "--profile aurora --profile lyra"
PROFILE_ARGS=""
for p in $PROFILES; do PROFILE_ARGS="$PROFILE_ARGS --profile $p"; done

echo "=== Деплой KIR на $SERVER ==="
[ -n "$PROFILE_ARGS" ] && echo "Профили:$PROFILE_ARGS"

# ── 1. Упаковка (без данных и секретов) ────────────────────────────────────
echo "Пакую..."
tar --exclude='node_modules' --exclude='dist' --exclude='.git' \
    --exclude='data' --exclude='./workspace' --exclude='instances' \
    --exclude='.env' --exclude='.env.*' --exclude='CREDENTIALS.md' \
    --exclude='.antel' --exclude='.playwright-mcp' \
    --exclude='docker-compose.override.yml' \
    -czf /tmp/kir-deploy.tar.gz .

# ── 2. Заливка ─────────────────────────────────────────────────────────────
echo "Заливаю..."
$SCP /tmp/kir-deploy.tar.gz "$SERVER:/tmp/kir-deploy.tar.gz"

# ── 3. Развёртывание на сервере ────────────────────────────────────────────
echo "Разворачиваю..."
# Кавычки обязательны: ssh склеивает аргументы в одну строку и отдаёт удалённому
# шеллу. Без них PROFILE_ARGS="--profile anya --profile mars" распадается на
# слова, и сервер пытается выполнить команду «--profile».
$SSH "REMOTE_DIR='$REMOTE_DIR' PROFILE_ARGS='$PROFILE_ARGS' bash -s" << 'EOF'
set -e
cd "${REMOTE_DIR/#\~/$HOME}"

# Сохраняем env-файлы: их нет в архиве, и потерять их нельзя.
mkdir -p /tmp/kir-env-backup && rm -f /tmp/kir-env-backup/*
cp .env* /tmp/kir-env-backup/ 2>/dev/null || true

# Сносим только код. data/, workspace/, instances/ и env остаются на месте.
# docker-compose.override.yml — локальная настройка развёртывания (свои имена
# сервисов, доп. тома). В репозитории её нет, и деплой не должен её сносить.
find . -maxdepth 1 ! -name . ! -name data ! -name workspace ! -name instances \
    ! -name '.env*' ! -name 'docker-compose.override.yml' -exec rm -rf {} +

tar -xzf /tmp/kir-deploy.tar.gz
cp /tmp/kir-env-backup/.env* . 2>/dev/null || true
mkdir -p workspace

# Заготовки личности и навыки для дополнительных экземпляров.
# templates/<имя>-workspace/ → instances/<имя>/workspace/
for tpl in templates/*-workspace; do
    [ -d "$tpl" ] || continue
    name=$(basename "$tpl" -workspace)
    # default-workspace — заготовки для основного экземпляра (./workspace),
    # их раскладывает сам процесс при старте. Отдельный instances/default/
    # создавать не нужно.
    [ "$name" = "default" ] && continue
    mkdir -p "instances/$name/data" "instances/$name/workspace"
    # Личность копируем только если её ещё нет: агент правит SOUL.md сам,
    # и деплой не должен затирать его эволюцию.
    cp -n "$tpl"/*.md "instances/$name/workspace/" 2>/dev/null || true
    # Навыки — код, а не личность: обновляем всегда.
    if [ -d "$tpl/skills" ]; then
        mkdir -p "instances/$name/workspace/skills"
        cp -r "$tpl/skills/." "instances/$name/workspace/skills/" 2>/dev/null || true
    fi
done

# ── Диск: чистим заранее, а не когда сборка упадёт ─────────────────────────
# Каждая пересборка добавляет 1–2 ГБ кэша слоёв.
USED=$(df --output=pcent / | tail -1 | tr -dc '0-9')
AVAIL=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
echo "Диск перед сборкой: занято ${USED}%, свободно ${AVAIL} ГБ"
if [ "$USED" -ge 70 ] || [ "$AVAIL" -le 6 ]; then
    echo "=== Профилактическая чистка ==="
    # Только кэш сборок и висячие образы. Полный `system prune -a` может задеть
    # чужие проекты на том же сервере — здесь его быть не должно.
    docker builder prune -f | tail -1
    docker image prune -f | tail -1
    sudo -n journalctl --vacuum-size=200M 2>/dev/null | tail -1 || true
fi

docker compose $PROFILE_ARGS down
docker compose build
docker compose $PROFILE_ARGS up -d

echo "=== Проверка ==="
sleep 12
for env_file in .env .env.*; do
    case "$env_file" in *.example|'.env.*') continue;; esac
    [ -f "$env_file" ] || continue
    port=$(grep -E '^SERVER_PORT=' "$env_file" | cut -d= -f2 | tr -d '[:space:]')
    [ -n "$port" ] || continue
    if curl -sf -o /dev/null "http://localhost:$port/health"; then
        echo "  OK      $env_file (порт $port)"
    else
        echo "  ПАДЕНИЕ $env_file (порт $port)"
    fi
done

docker compose $PROFILE_ARGS logs --tail 20

# Пересозданные контейнеры отпустили слои старого образа — забираем место сразу.
docker image prune -f > /dev/null 2>&1 || true
echo "=== Диск после деплоя ==="
df -h / | tail -1
USED_AFTER=$(df --output=pcent / | tail -1 | tr -dc '0-9')
if [ "$USED_AFTER" -ge 80 ]; then
    echo "Диск занят на ${USED_AFTER}% даже после чистки — разберись сейчас:"
    echo "  docker system df; docker buildx du"
fi
EOF

echo "=== Готово ==="
