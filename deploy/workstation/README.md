# Выкатка Arx на сервер: релизы, откат, Cloudflare Tunnel

Пример боевой установки на Linux-сервер без root. Сервис `arx.service` работает в **systemd --user**
(нужен `loginctl enable-linger`). Приложение слушает только `127.0.0.1:4160`; наружу его выставляет
**Cloudflare Tunnel** на ваш домен (ниже — `vault.example.com`). Регистрация закрыта (`ARX_SIGNUP=closed`).

## Вход снаружи

```
браузер, расширение → https://vault.example.com → Cloudflare (TLS) → туннель
                    → http://127.0.0.1:4160 (arx: API и веб-хранилище)
```

Для remotely-managed туннеля маршрут задаётся в дашборде Cloudflare:
**Networking → Tunnels → <туннель> → Routes → Add route → Published application**, Service URL
`http://127.0.0.1:4160` (именно 127.0.0.1: сервис слушает только IPv4-loopback). DNS-запись Cloudflare создаёт
сам; cloudflared подхватывает маршрут без рестарта.

Если «Always Use HTTPS» на зоне выключен, `http://` доходит до приложения, и оно само отвечает 308 на https-адрес
(по `X-Forwarded-Proto`, который ставит Cloudflare). Туннель `release.sh` не трогает.

За туннелем Bun видит `http://127.0.0.1`, поэтому:

- `ARX_PUBLIC_URL=https://vault.example.com` — включает HSTS и редирект http → https;
- `ARX_TRUST_PROXY=1` — IP клиента (лимиты входа и регистрации, журнал безопасности) из `CF-Connecting-IP`.

## Раскладка

| Что                            | Где                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------ |
| bare-репозиторий (сюда пушат)  | `~/git/arx.git`                                                                      |
| код релизов                    | `~/.local/share/arx/releases/<время>-<коммит>/` (последние 5)                        |
| активный релиз                 | симлинк `~/.local/share/arx/current`                                                 |
| Bun                            | `~/.local/share/arx/bun/<версия>/bun` — из `packageManager`; в релизе `.runtime/bun` |
| данные: `arx.db`, `server.key` | `~/.local/share/arx/data/` (`ARX_DATA_DIR`, 0700)                                    |
| настройки                      | `~/.config/arx/environment` (0600)                                                   |
| юнит                           | `~/.config/systemd/user/arx.service` — копия из `deploy/workstation/`                |

Данные и настройки лежат вне релизов: выкатка и откат их не трогают. Общий `~/.bun` Arx не использует:
смена версии Bun — это правка `packageManager` в коммите, `release.sh` скачает её сам (с проверкой
SHA-256, сборка под x86_64 или arm64 по процессору сервера), а откат релиза вернёт и прежний Bun.

## Выкатка

Каждое обновление идёт с новой версией: перед коммитом поднимите `version` в корневом `package.json`
(новая возможность — средняя цифра, исправление — последняя). Это единственный источник версии: из него её
берут `/api/info` и манифест расширения, поэтому по номеру видно, какая сборка установлена.

```sh
git push <ремоут> main
ssh <сервер> 'git --git-dir ~/git/arx.git show main:deploy/workstation/release.sh | bash -s -- main'
```

`release.sh` берётся из выкатываемого коммита: собирает релиз, при необходимости ставит Bun нужной версии,
прогоняет `typecheck` и `bun run test`, собирает веб-хранилище с архивом расширения, переключает `current`, обновляет юнит
(если изменился), перезапускает `arx.service` и проверяет `/api/health`, `/api/info` и главную страницу.
Провал проверки — автоматический откат на предыдущий релиз. Миграции базы применяются при старте.

## Первичная настройка (один раз)

1. `git init --bare ~/git/arx.git`; каталоги `~/.local/share/arx/{releases,data}`, `~/.config/arx` — 0700;
   `loginctl enable-linger`.
2. `~/.config/arx/environment` (0600):

   ```
   NODE_ENV=production
   ARX_HOST=127.0.0.1
   ARX_PORT=4160
   ARX_DATA_DIR=<домашний каталог>/.local/share/arx/data
   ARX_SIGNUP=closed
   ARX_PUBLIC_URL=https://vault.example.com
   ARX_TRUST_PROXY=1
   ```
3. Локально: `git remote add <ремоут> <сервер>:git/arx.git`, затем «Выкатка».
4. Маршрут `vault.example.com → http://127.0.0.1:4160` в туннеле (см. «Вход снаружи»).
5. Первый аккаунт. Пока на сервере нет ни одного аккаунта, `closed` работает как `invite`: регистрация
   только по одноразовому коду из CLI. Код:

   ```sh
   cd ~/.local/share/arx/current && set -a && . ~/.config/arx/environment && set +a \
     && .runtime/bun run --no-env-file apps/server/src/cli.ts invite --days 1 --note owner
   ```

   На `https://vault.example.com` → «Регистрация»: e-mail, мастер-пароль и код. После этого регистрация
   закрыта полностью, коды больше не действуют.

## Вторая нода (кластер)

Кластер равных нод описан в `docs/DEPLOY.md`, «Кластер». Раскладка и `release.sh` на второй ноде те же: скрипт
не привязан к хосту.

1. На первой ноде: секрет `.runtime/bun run --no-env-file apps/server/src/cli.ts cluster-secret`, в
   `~/.config/arx/environment` добавить `ARX_CLUSTER_SECRET=<секрет>`, затем `systemctl --user restart arx.service`.
2. На второй ноде — «Первичная настройка», шаги 1–4, со своим `ARX_PUBLIC_URL` (например,
   `https://vault-2.example.com`) и двумя строками:

   ```
   ARX_CLUSTER_SECRET=<тот же секрет>
   ARX_CLUSTER_PEERS=https://vault.example.com
   ```

   Каталог данных новой ноды пустой: она сама заберёт всё с соседей. Базу другой ноды не копируйте — в ней её
   идентификатор.
3. Проверка: `curl -s https://vault-2.example.com/api/info` показывает оба адреса и `"synced":true`; на любой
   ноде CLI-команда `cluster` показывает время последнего обмена.

Переезд ноды на другой сервер или адрес: `cluster-remove <старый адрес>` на оставшейся ноде, затем новая нода
с пустым каталогом данных. Обновляйте все ноды одной версией. Перезапуск одной ноды клиентам незаметен: они
уйдут на другую и вернутся.

Версия, меняющая схему базы, не даёт откатиться на прежнюю без восстановления копии: перед такой выкаткой
снимите копию базы.

## Команды на сервере

```sh
systemctl --user status arx.service
journalctl --user -u arx.service -n 50 --no-pager
curl -fsS http://127.0.0.1:4160/api/info        # {"name","version","signup"}
```

CLI администратора (`users`, `logout <email>`, `reset-2fa <email>`, `delete-user <email> --yes`, `cluster`,
`cluster-remove <адрес>`) — так же, как код приглашения выше, с другой командой вместо `invite …`.

Ручной откат на предыдущий релиз (если схема БД между релизами не менялась):

```sh
cd ~/.local/share/arx && ls -1t releases/
ln -sfn "$PWD/releases/<релиз>" current.tmp && mv -Tf current.tmp current
systemctl --user restart arx.service
```

Резервная копия — каталог `~/.local/share/arx/data/` (`arx.db` и `server.key`), на ходу:
`sqlite3 arx.db ".backup '/путь/arx-$(date +%F).db'"` (WAL) плюс копия `server.key`. В базе только
шифротекст: без мастер-паролей она бесполезна.
