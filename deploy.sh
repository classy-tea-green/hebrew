#!/bin/zsh
# Выложить изменения на сайт: обновляет версию файлов (чтобы браузер не брал старые из кэша), коммитит и пушит.
# Использование: ./deploy.sh "что изменилось"
set -e
cd "$(dirname "$0")"
v=$(date +%Y%m%d%H%M%S)
sed -i '' -E "s#\?v=[0-9]+#?v=$v#g" index.html
git add -A
git commit -q -m "${1:-Обновление}

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
git push -q
echo "Выложено, версия $v"
