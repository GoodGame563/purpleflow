# Установщик Harness

Персональный установщик скачивает приложение только из [GoodGame563/purpleflow](https://github.com/GoodGame563/purpleflow/releases/latest). Аккаунт установщика не нужен.

Выберите Harness и нужные CLI: Claude Code, Codex, OpenCode, Pi, Qwen Code, Crush, OpenSpec. Node.js и Git проверяются и устанавливаются как обязательное окружение. Уже установленные инструменты сохраняются. Вход через собственную подписку или ключ выполняется в самом CLI; установщик не меняет настройки моделей, переменные ключей и конфигурации редакторов.

Приложение и его sha512 берутся из latest*.yml персонального выпуска. На macOS Harness распаковывается в /Applications (если нет прав — в ~/Applications), на Windows ставится для текущего пользователя, на Linux AppImage сохраняется в ~/Applications с ярлыком. Найденный Harness остаётся на месте и обновляется своим механизмом обновления.

Git: на macOS открывается системный установщик инструментов Xcode, на Windows используется winget, на Linux показывается команда для пакетного менеджера. CLI ставятся через общую реализацию npm-установки ядра; конфигурации агентов и редакторов не записываются.

## Разработка и проверки

Из корня репозитория:

```bash
npm run dev:installer
npm run typecheck -w @purpleflow/installer
npm test -w @purpleflow/installer
npm run build -w @purpleflow/installer
```

В разработке HARNESS_INSTALLER_APPS_DIR задаёт каталог приложений для проверки на macOS/Linux, HARNESS_INSTALLER_USER_DATA — отдельный профиль, HARNESS_INSTALLER_PRETEND_VERSION — версию для проверки предложения обновления. В упакованном приложении эти параметры не действуют.

## Выпуск

appId установщика: dev.goodgame563.harness.installer. appId приложения: dev.goodgame563.harness; производный Windows GUID проверяется тестом по алгоритму electron-builder.

Windows и Linux собирает CI по тегу. Для macOS выполните npm run release:mac -w @purpleflow/installer после создания черновика релиза; параметр -- --no-upload оставляет сборку локально. Скрипт проверяет подпись и нотаризацию.

Файлы выпуска:

- [macOS](https://github.com/GoodGame563/purpleflow/releases/latest/download/Harness-Installer.dmg)
- [Windows x64](https://github.com/GoodGame563/purpleflow/releases/latest/download/Harness-Installer-x64.exe), [Windows arm64](https://github.com/GoodGame563/purpleflow/releases/latest/download/Harness-Installer-arm64.exe)
- [Debian/Ubuntu](https://github.com/GoodGame563/purpleflow/releases/latest/download/Harness-Installer-amd64.deb), [RPM](https://github.com/GoodGame563/purpleflow/releases/latest/download/Harness-Installer-x86_64.rpm), [AppImage](https://github.com/GoodGame563/purpleflow/releases/latest/download/Harness-Installer-x86_64.AppImage)

Установщик отдельно предлагает обновить себя из этого же репозитория, проверяя sha256 из GitHub API. Он не публикует latest*.yml и не заменяет файлы обновления приложения.
