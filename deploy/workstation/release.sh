#!/usr/bin/env bash
# Выкатка релиза Arx на сервер (systemd --user, 127.0.0.1:4160; см. deploy/workstation/README.md).
# Выполняется НА СЕРВЕРЕ версией скрипта из того самого коммита, который выкатывается, — изменения процедуры
# едут вместе с кодом:
#
#   ssh <сервер> 'git --git-dir ~/git/arx.git show <commit>:deploy/workstation/release.sh | bash -s -- <commit>'
#
# Шаги: код коммита из bare-репозитория → новый каталог релиза → Bun версии из packageManager (скачивается
# один раз, SHA-256 сверяется) → bun install → typecheck и тесты → сборка веб-хранилища → переключение
# симлинка current → юнит (если изменился) → рестарт → проверка /api/health, /api/info и главной страницы.
# Провал проверки — автоматический откат.
#
# Данные (~/.local/share/arx/data) и настройки (~/.config/arx/environment) лежат вне релизов и скриптом
# не трогаются. Туннель (cloudflared) скрипт не трогает.
set -euo pipefail
umask 077

commit=${1:?использование: release.sh <commit>}
repo=$HOME/git/arx.git
app=$HOME/.local/share/arx
env_file=$HOME/.config/arx/environment
unit=arx.service
unit_dir=$HOME/.config/systemd/user
keep=5

fail() { echo "release.sh: $*" >&2; exit 1; }

[ -f "$env_file" ] || fail "нет $env_file — сначала первичная настройка (deploy/workstation/README.md)"
port=$(sed -n 's/^ARX_PORT=//p' "$env_file" | tail -n 1)
# Без ARX_PORT приложение слушало бы 4090 (apps/server/src/config.ts), а проверка стучалась бы не туда.
[ -n "$port" ] || fail "в $env_file не задан ARX_PORT (production: 4160)"
# Без ARX_DATA_DIR база легла бы внутрь каталога релиза и пропала бы при чистке старых релизов.
grep -qE '^ARX_DATA_DIR=.+' "$env_file" || fail "в $env_file не задан ARX_DATA_DIR"
signup=$(sed -n 's/^ARX_SIGNUP=//p' "$env_file" | tail -n 1)

mkdir -p "$app/releases" "$app/bun"
# Две выкатки одновременно перепутали бы симлинк и откат.
exec 9>"$app/.release.lock"
flock -n 9 || fail "уже идёт другая выкатка"

full=$(git --git-dir "$repo" rev-parse --verify --quiet "$commit^{commit}") \
  || fail "коммит $commit не найден в $repo — сначала git push на этот сервер"
rel=$app/releases/$(date -u +%Y%m%dT%H%M%SZ)-${full:0:7}

# Недособранный релиз (упал install, typecheck, тесты или сборка) не должен оставаться на диске.
switched=0
cleanup() { if [ "$switched" = 0 ]; then rm -rf -- "$rel"; fi; }
trap cleanup EXIT

mkdir -p "$rel"
git --git-dir "$repo" archive "$full" | tar -x -C "$rel"

# Bun — ровно той версии, что в packageManager релиза. Свой каталог на версию: общий ~/.bun не обновляется,
# а откат релиза откатывает и рантайм (симлинк .runtime/bun внутри релиза).
bun_version=$(sed -n 's/.*"packageManager": *"bun@\([0-9][0-9.]*\)".*/\1/p' "$rel/package.json")
[ -n "$bun_version" ] || fail "в package.json нет packageManager \"bun@<версия>\""
bun=$app/bun/$bun_version/bun
# Сборка Bun под процессор сервера: x86_64 или arm64 (aarch64).
case "$(uname -m)" in
  x86_64) bun_pkg=bun-linux-x64 ;;
  aarch64 | arm64) bun_pkg=bun-linux-aarch64 ;;
  *) fail "нет сборки Bun для процессора $(uname -m)" ;;
esac
if [ ! -x "$bun" ]; then
  echo "ставлю Bun $bun_version ($bun_pkg)"
  base=https://github.com/oven-sh/bun/releases/download/bun-v$bun_version
  tmp=$(mktemp -d "$app/bun/.tmp.XXXXXX")
  curl -fsSL --retry 3 -o "$tmp/$bun_pkg.zip" "$base/$bun_pkg.zip"
  curl -fsSL --retry 3 -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$tmp" && grep " $bun_pkg.zip\$" SHASUMS256.txt | sha256sum -c --quiet -) \
    || { rm -rf -- "$tmp"; fail "SHA-256 $bun_pkg.zip не совпал"; }
  unzip -q "$tmp/$bun_pkg.zip" -d "$tmp"
  chmod 0755 "$tmp/$bun_pkg/bun"
  mv -T "$tmp/$bun_pkg" "$app/bun/$bun_version"
  rm -rf -- "$tmp"
fi
[ "$("$bun" --version)" = "$bun_version" ] || fail "$bun --version ≠ $bun_version"
mkdir -p "$rel/.runtime"
ln -sfn "$bun" "$rel/.runtime/bun"

cd "$rel"
"$bun" install --frozen-lockfile
# Проверки и сборка — в чистом окружении: переменные из environment (NODE_ENV, ARX_*), случайно
# экспортированные в оболочку, иначе меняют поведение тестов. Свой bun — первым в PATH.
# E2E (настоящий Chromium) здесь не гоняются — только юнит- и серверные тесты.
clean_env=(env -i HOME="$HOME" PATH="$rel/.runtime:$PATH" LANG=C.UTF-8)
"${clean_env[@]}" "$bun" run typecheck
"${clean_env[@]}" "$bun" run test
"${clean_env[@]}" "$bun" run build:web
[ -f "$rel/apps/web/dist/index.html" ] || fail "сборка веб-хранилища не дала apps/web/dist/index.html"
[ -f "$rel/apps/web/dist/downloads/arx-extension.zip" ] || fail "сборка не дала архив расширения"

prev=$(readlink "$app/current" 2>/dev/null || true)
point() { ln -sfn "$1" "$app/current.tmp" && mv -Tf "$app/current.tmp" "$app/current"; }
point "$rel"
switched=1

mkdir -p "$unit_dir"
if ! cmp -s "$rel/deploy/workstation/$unit" "$unit_dir/$unit"; then
  install -m 0644 "$rel/deploy/workstation/$unit" "$unit_dir/$unit"
  systemctl --user daemon-reload
  systemctl --user enable "$unit" >/dev/null 2>&1
  echo "юнит $unit обновлён"
fi

started=$(date +%s)
systemctl --user restart "$unit"

info_body=
healthy() {
  curl -fsS --retry 10 --retry-delay 2 --retry-all-errors "http://127.0.0.1:$port/api/health" | grep -q '"ok":true' || return 1
  info_body=$(curl -fsS "http://127.0.0.1:$port/api/info") || return 1
  echo "$info_body" | grep -q '"name":"arx"' || return 1
  # Веб-хранилище раздаётся тем же процессом: главная страница — это index.html сборки.
  curl -fsS -o /dev/null "http://127.0.0.1:$port/" || return 1
  systemctl --user is-active --quiet "$unit" || return 1
}

if healthy; then
  echo "OK: $unit работает на релизе $(basename "$rel") (коммит ${full:0:7}, Bun $bun_version), порт $port"
  echo "info: $info_body"
  if [ "$signup" = closed ] && echo "$info_body" | grep -q '"signup":"invite"'; then
    # Закрытый сервер без аккаунтов пускает только первую регистрацию по коду из CLI.
    echo "аккаунтов ещё нет: код для первой регистрации —"
    echo "  cd ~/.local/share/arx/current && set -a && . ~/.config/arx/environment && set +a && .runtime/bun run --no-env-file apps/server/src/cli.ts invite --days 1 --note owner"
  fi
else
  echo "ПРОВАЛ проверки после рестарта. Журнал с момента рестарта:" >&2
  journalctl --user -u "$unit" --since "@$started" --no-pager | tail -n 40 >&2 || true
  if [ -n "$prev" ] && [ -d "$prev" ]; then
    echo "откат на $(basename "$prev")" >&2
    point "$prev"
    systemctl --user restart "$unit"
    if healthy; then echo "откат выполнен, сервис жив" >&2; else echo "ОТКАТ ТОЖЕ НЕ ПОДНЯЛСЯ — нужен разбор" >&2; fi
  fi
  exit 1
fi

# Держим $keep последних релизов для отката; активный не удаляется никогда.
cur=$(readlink "$app/current")
ls -1dt "$app"/releases/*/ 2>/dev/null | sed 's:/$::' | tail -n +$((keep + 1)) | while read -r old; do
  [ "$old" = "$cur" ] || rm -rf -- "$old"
done
