# luna-mcp-ext

MCP-сервер для [Luna](https://github.com/nyakokitsu/luna) в виде
изолированного модуля `mcp.wasm`. Один инструмент, только чтение:
`station_status` — модель, архитектура, возможности и время работы Luna.

```text
MCP-клиент ── POST /extensions/mcp ──▶ Rust-хост в Luna ──▶ Wasmi ──▶ mcp.wasm
                                       токен, лимиты, права     device_info
```

Хост — это crate `wasm-host` в рабочей копии Luna, Cargo feature `wasm-plugins`.
Модуль не видит сети, файлов и токенов. Граница описана в
[contract/ABI.md](contract/ABI.md), выбор архитектуры — в
[docs/adr/0001-wasm-host.md](docs/adr/0001-wasm-host.md), результаты приёмки — в
[docs/REPORT.md](docs/REPORT.md).

## Проверка одной командой

Рядом должна лежать рабочая копия Luna с хостом (`../luna` или `LUNA_DIR`).
Нужны rustup и Node.js 20+.

```sh
scripts/check.sh stand
```

Команда собирает модуль и хост, прогоняет их тесты, запускает хост на свободном
loopback-порту с временным токеном, проверяет официальным MCP SDK и всё
останавливает. Вместо
Станции здесь имитация, остальной код тот же, что в Luna.

```sh
scripts/check.sh luna
```

То же с настоящей Luna. На macOS она собирается под Миди
(`aarch64-unknown-linux-musl`) и работает в контейнере без сети; нужны Docker и
`cargo-zigbuild` с `zig`:

```sh
uv venv .zig && VIRTUAL_ENV=.zig uv pip install ziglang cargo-zigbuild
```

```sh
PATH="$PWD/.zig/bin:$PATH" scripts/check.sh luna
```

На Linux Luna запускается прямо на этой машине. Не делайте этого там, где уже
работает другая Luna: новый экземпляр завершит старый.

## Только сборка модуля

```sh
scripts/build-guest.sh
```

Результат — `dist/mcp.wasm` и `dist/SHA256SUMS`. Скрипт проверяет, что модуль
импортирует только `luna_v1.device_info`.

## Установка в тестовый профиль и откат

1. Соберите Luna с `--features wasm-plugins`.
2. Скопируйте `dist/mcp.wasm` в `<data-dir>/extensions/`. Прежний файл сохраните
   под другим именем вместе с его контрольной суммой.
3. Создайте токен и `wasm-extensions.toml`, как описано в
   `docs/WASM_EXTENSIONS.md` рабочей копии Luna. В `sha256` впишите сумму из
   `dist/SHA256SUMS`.
4. Перезапустите Luna. В журнале появится `WASM extension loaded` с версией и
   суммой.

Откат: верните прежний файл и его `sha256`, либо поставьте `enabled = false`, и
перезапустите Luna. Без адреса MCP она работает как раньше.
