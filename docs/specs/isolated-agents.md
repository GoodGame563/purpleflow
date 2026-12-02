# P4. Изоляция агента и программ его этапа

Пакет подготовки от 02.12.2026 для `96bdd24`. Выполнены локальные пробы. Production и живой модельный прогон ещё не приняты. Основания — [PROJ-02/03, FLOW-02–04, MEM, ACCEPT-03/04/07](harness-v1.md), [D-01/D-11](decisions.md), [первая поставка](first-release.md). Пользователь разрешил WSL2. Bubblewrap и отдельный вход в Codex — техническое предложение этой части.

## Два независимых ограничения

1. На Windows доверенный Desktop Codex app-server общается с провайдером. Он не получает папку проекта, пути памяти или родительский чат. У модели нет встроенных инструментов. Ей доступны только динамические функции Harness. Приём запроса на функцию не даёт права её выполнить.
2. Core проверяет каждый вызов и запускает разрешённую программу в WSL2 в отдельном пространстве файлов, PID и сети. Ей доступны копия разрешённых файлов одного этапа и явно перечисленные файлы runtime. Внутри нет CLI, авторизации, Git-метаданных, IPC Harness, папок Windows или служб соседнего агента. Разрешение выполнить программу не разрешает сетевые операции, Git push, публикацию, вход на сайт или доступ к другим чатам.

Доверенная база включает ядра ОС, Ubuntu/WSL, CLI указанной сборки, Core, Git и проверенные системные библиотеки. Граница рассчитана на недоверенные ответы модели, код проекта и содержимое навыка. Она не защищает от администратора, вредоносного ПО того же пользователя или подмены доверенного CLI. У app-server есть доступ к авторизации и сети. Изоляция файлов программ не распространяется на процесс провайдера.

## Проба Codex

Windows x64, Node 22.23.5, `codex-cli 0.171.0-alpha.13.2`, SHA-256 exe `2a1ec3f1dd463fd30224be4c0c67d3fe83d3d863a3d7539ccad366952436d2aa`. Проверены help, `features list`, `debug models --bundled` и `app-server generate-ts --experimental --out <temp>` в отдельном тестовом доме. У `sandbox` есть `-P/--permission-profile`. Именованные [политики файлов](https://developers.openai.com/codex/permissions) поддерживают read/write/deny, runtime `:minimal`, ограничения сети. Windows зависит от backend. Для части deny-glob правил набор файлов фиксируется при старте процесса. Нативный Windows sandbox с настройкой учётных записей и firewall не испытывался. Профиль файлов сам по себе не выключает MCP, навыки и плагины.

`exec --ignore-user-config` исключает домашний config.toml, `--ignore-rules` относится к execpolicy, `--ephemeral` не очищает входной контекст. В PurpleFlow `codexArgs` для workspace-write включает сеть, умеет resume и разрешения MCP. `listSkills` из mentions собирает кандидатов. Ни каталог, ни перечисление разрешений не подтверждают ограничения. В [конфигурации](https://developers.openai.com/codex/config-reference) и [схеме OpenAI](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json) `enabled_tools` относится к одному MCP-серверу. Единого подтверждённого allowlist всех встроенных CLI-инструментов в проверенной версии не найдено.

### Измерения

Настоящий Windows CLI, пустая авторизация, временные HOME/USERPROFILE/CODEX_HOME и локальный Responses SSE на случайном порту 127.0.0.1. Модельные ответы генерировала фикстура. Приватные файлы авторизации не открывались. Смотрели имена функций в `input`, включая namespace `functions`. Проверка только верхнего `tools` дала бы ложный результат.

| Условие                                                                           | Наблюдение                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environments: []`, отключён shell, code_mode флаги false, штатный каталог GPT-6  | Остались exec/wait с apply_patch, request_user_input и async                                                                                                                                                         |
| `skip_host_skill_discovery=true`                                                  | Описание fake из тестового CODEX_HOME попало во вход модели                                                                                                                                                          |
| `skills.include_instructions=false`                                               | Список исчез. Явный `$fake` всё ещё подставил содержимое                                                                                                                                                             |
| `skills.config=[{name="fake",enabled=false}]` либо отдельный дом без fake         | Маркер навыка отсутствовал даже с `$fake`                                                                                                                                                                            |
| Полная конфигурация ниже, один dynamic tool                                       | Только harness_check. CLI прислал `item/tool/call`, вернул SAFE в следующий запрос, завершил turn                                                                                                                    |
| Та же конфигурация и пустой список                                                | Нет функций, harness_check получил unsupported call                                                                                                                                                                  |
| Принудительные посторонние ответы SSE                                             | unsupported call для shell, shell_command, exec_command, write_stdin, view_image, spawn_agent, web_search, apply_patch, mcp__test__read. unsupported custom tool call для exec и apply_patch. Файл патча не появился |
| Родительский CODEX_HOME с фиктивным MCP и навыком, подмена env дочернего процесса | Нет маркера навыка, файла запуска MCP или MCP-инструментов                                                                                                                                                           |
| gpt-6-luna, gpt-6.1-sol, gpt-6.1-terra, gpt-6.2-astra                             | В исходящем запросе каждого точный slug, medium, только harness_check. Повтор с high прошёл для всех четырёх, включая ответы thread/start                                                                            |

Использован `app-server --strict-config`. В фикстуре добавлен только локальный провайдер `wire_api="responses"`, `supports_websockets=false`. Для рабочего профиля провайдер только штатный OpenAI. Никогда не направлять запросы с настоящей авторизацией на тестовый сервер.

```toml
# model_catalog_json устанавливается абсолютным путём отдельно на процесс.
tools.experimental_request_user_input.enabled=false
tools.update_plan.enabled=false
skills.include_instructions=false
skills.bundled.enabled=false
agents.enabled=false
web_search="disabled"
project_doc_max_bytes=0
[features]
skip_host_skill_discovery=true
code_mode=false
code_mode_only=false
incremental_tools=false
incremental_tools_legacy=false
incremental_tools_legacy_gcp=false
apps=false
api_key_model_discovery=false
browser_use=false
code_mode_host=false
computer_use=false
goals=false
hooks=false
image_generation=false
multi_agent=false
multi_agent_v2=false
plugins=false
remote_plugin=false
shell_snapshot=false
shell_tool=false
skill_mcp_dependency_install=false
skill_search=false
sleep_tool=false
tool_suggest=false
unified_exec=false
view_image=false
workspace_dependencies=false
memories=false
enable_request_compression=false
```

Взять одну точную запись из bundled catalog, проверить slug и supported_reasoning_levels, сохранить в отдельный файл `{models:[model]}`. Изменить только следующие поля. Исходный и итоговый digest сохраняются. Изменённый каталог **не подтверждает доступ аккаунта к модели**.

```js
Object.assign(model, {
  shell_type: 'disabled',
  apply_patch_tool_type: null,
  tool_mode: null,
  experimental_supported_tools: [],
  multi_agent_version: null,
  node_repl_disabled: true,
});
```

`initialize` с `capabilities.experimentalApi=true`, `initialized`, `thread/start` с `approvalPolicy:"never"`, `sandbox:"read-only"`, `ephemeral:true`, `allowProviderModelFallback:false`, `environments:[]`, `selectedCapabilityRoots:[]`, `dynamicTools` и точным `model`. `turn/start` также с `environments:[]`, `effort`, только text input. В проверенной сборке функция в namespace `functions` на проводе пришла клиенту с `namespace:null`. `multi_agent` помечен deprecated, одного этого флага недостаточно. Протокол [app-server](https://developers.openai.com/codex/app-server) экспериментален. Схема установленного exe и локальный тест важнее ветки main.

## Проба WSL2

Ubuntu noble x86_64, обычный UID 1000. `unshare -Urnmipf --mount-proc id` прошёл. Linux Node и системный bwrap отсутствуют, Windows shim Codex в WSL не нужен. Для воспроизведения выполнить Bash от обычного пользователя. Это извлечение подписанного пакета во временный каталог, без установки и sudo. При отсутствии указанной ревизии повторить аудит новой сборки.

```bash
set -eu
umask 077
cd "$(mktemp -d)"
mkdir -p lists/partial cache
echo "deb https://security.ubuntu.com/ubuntu noble-security main" > sources.list
opts=(-o Dir::State::lists=$PWD/lists -o Dir::Etc::sourcelist=$PWD/sources.list -o Dir::Etc::sourceparts=- -o Dir::Cache=$PWD/cache -o Acquire::Languages=none)
apt-get "${opts[@]}" update
apt-get "${opts[@]}" download bubblewrap=0.9.0-1ubuntu0.3
dpkg-deb -x *.deb stage
echo 'e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71  stage/usr/bin/bwrap' | sha256sum -c -
python3 - <<'PY'
import ctypes as c
l=c.CDLL('libseccomp.so.2')
l.seccomp_init.restype=c.c_void_p
f=c.c_void_p(l.seccomp_init(0x50001))
for s in 'wait4 waitid read write exit exit_group brk openat access close fstat newfstatat dup dup2 dup3 fcntl mmap mprotect munmap arch_prctl set_tid_address set_robust_list rseq rt_sigaction rt_sigprocmask rt_sigreturn getpid getppid getuid geteuid getgid getegid getcwd pread64 readlink getrandom prlimit64 execve lseek'.split():
    nr=l.seccomp_syscall_resolve_name(s.encode())
    assert nr>=0 and l.seccomp_rule_add(f,0x7fff0000,nr,0)==0,s
with open('p4.bpf','wb') as b: assert l.seccomp_export_bpf(f,b.fileno())==0
PY
mkdir -p project
echo YES > project/inside
echo OUTSIDE > outside
ln -s "$PWD/outside" project/link
for mode in ro-bind bind; do
stage/usr/bin/bwrap --seccomp 3 3<p4.bpf --unshare-all --unshare-user --disable-userns --cap-drop ALL --new-session --die-with-parent --clearenv --ro-bind /lib64/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2 --ro-bind /lib/x86_64-linux-gnu/libc.so.6 /lib/x86_64-linux-gnu/libc.so.6 --ro-bind /bin/dash /bin/dash --$mode "$PWD/project" /work --chdir /work --tmpfs /tmp --remount-ro / -- /bin/dash -c '
set -eu
read v <inside; [ "$v" = YES ]; [ ! -e /mnt/c ]; [ ! -e /proc ]; [ -z "${WSL_INTEROP-}" ];
for path in "$1" ../outside link;do if read v < "$path" || echo NO > "$path"; then exit 2; fi; done
if echo WRITE > test;then echo rw; else echo ro; fi' dash "$PWD/outside"
done
cat outside project/test
```

После ожидаемых ошибок чтения и записи проба вывела `ro`, `rw`, `OUTSIDE`, `WRITE`. Смонтированы три точных файла. Политика seccomp по умолчанию возвращает EPERM. В списке нет сокетов, io_uring и создания новых процессов. Без wait4/waitid не работал init Bubblewrap. Это проверка файлов и минимального процесса dash. Работа Node/npm, сетевые отрицательные тесты, лимиты, завершение дерева и перенос результатов проверяются отдельно.

## Владение профилем до первого побочного действия

02.12.2026 при диагностике PowerShell не принял присваивание `$home`. Это имя совпадает с автоматической переменной `$HOME` без учёта регистра. Цепочка продолжилась, записала тестовую конфигурацию в `%USERPROFILE%\config.toml` и удалила этот файл. По отчёту об инциденте основной `.codex\config.toml` сохранился. Был ли прежде файл в корне домашнего каталога, на момент подготовки неизвестно. Эта часть не восстанавливает и не изменяет пользовательские файлы.

Следующие требования обязательны для диагностики, входа, чтения каталога моделей и каждого запуска. Они дополняют ограничения инструментов и WSL2.

1. Все операции подготовки и запуска выполняет типизированный `ProfileWriter` через Node fs и spawn с `shell:false`. Диагносту и renderer недоступны произвольные параметры пути профиля. Запрещены PowerShell-запись конфигурации, подмена глобальных переменных и удаление по пути в конце цепочки. Ошибка любого шага немедленно останавливает дальнейшие операции.
2. До mkdir, записи, удаления и запуска CLI проверить разрешённую базу по доверенным путям ОС и Core. Один `TEMP` из окружения не подтверждает доверие. Разрешены отдельно зарегистрированные подкаталоги dataDir для входа и временного хранилища для пробы. Отклонять домашний каталог пользователя, основной CODEX_HOME и его поддерево, корень тома, предков защищённых путей, проект и любой посторонний каталог. Зарегистрированная база AppData внутри домашней папки допустима. Нельзя назначить сам HOME базой или целью. Учитывать основной `.codex` и явный CODEX_HOME даже при замене env дочернего процесса.
3. Сравнить канонические пути по компонентам с учётом регистра платформы, проверить realpath и отсутствие ссылок/junction во всей цепочке. Создать эксклюзивный уникальный дочерний каталог в защищённой от посторонней записи базе. Маркер владения создать через `wx`, связать случайный ID, назначение, путь и идентичность каталога с отдельной записью Core. Существующий каталог без доказательства владения не принимать и не помечать задним числом. Одного имени или скопированного маркера недостаточно.
4. Перед каждой операцией заново проверить границы, идентичность и маркер. Запись только новых файлов из фиксированного списка через `wx`. Дочерний env собрать по разрешённому списку отдельным объектом. Повторное открытие постоянного профиля допускается только по сохранённой регистрации входа. Тестовый провайдер туда не записывается.
5. После завершения процессов очищать только подтверждённый временный каталог по выданному объекту владения. Ссылки, смена идентичности, отсутствие маркера или неизвестные файлы останавливают очистку до удаления. При частичной подготовке без подтверждения владения оставить остаток с диагностикой. Автоматическая очистка постоянного профиля входа запрещена. Эти проверки предполагают защищённую базу и не дают гарантии против конкурентной подмены администратором или другим процессом того же пользователя.

## Условия запуска

- Отдельный защищённый профиль Codex Harness за пределами проекта. Официальный [вход Codex](https://developers.openai.com/codex/auth) через этот профиль. Harness никогда не открывает, не копирует и не проксирует токены. Проверять только факт входа. Без входа доступны локальная диагностика и программы.
- В профиле CLI допускаются только штатное хранилище входа и необходимые служебные данные. Никаких инструкций, навыков, правил, hooks, plugins, конфигурации проекта или расширений. Проверка до запуска без чтения auth, затем startup requirements, эффективной конфигурации, полного skills/list и mcpServerStatus/list. Не запускать сторонний MCP даже при диагностике. Неизвестное управляемое требование блокирует запуск. Организационные политики не обходить.
- Новые процесс, нейтральный cwd, окружение, каталог модели и thread на каждый этап. Общий дом для входа не переписывается стадиями. Никакого resume/fork. stdin/stdout app-server только между CLI и Core. Отдельная проба без входа с тем же бинарником, моделью, настройками и инструментами. Кэш по полному digest. Для новой сборки нужна квалификация. После входа проверить влияние account policy и переключения модели. Если меняется набор или нельзя установить эквивалентность, запуск запрещён.
- Навыки импортируются как проверенный текст по ID, версии и хешу. Команды навыков получают самостоятельные разрешения. Исключить каталоги автоматического подключения и скрытые настройки из копии. Инструмент MCP требует отдельного проверенного адаптера с ограниченной операцией. Нельзя включить произвольный домашний MCP по имени.
- Программы разрешаются по версии и хешу манифеста с фиксированными argv и проверенными параметрами. Исполнение кода, включая тесты проекта, требует явного полномочия на код внутри sandbox. Нельзя обещать различение внутренних операций интерпретатора. Режим чтения монтирует источник read-only. Выход проверок — отдельный ограниченный scratch.
- Дочерний этап получает поручение, явно выбранные источники и снимок настроек. Разрешения памяти проверяются перед отправкой, перед каждым вызовом и перед сохранением результата. Отзыв прерывает сессию, блокирует дальнейшую выдачу производных. Уже отправленный провайдеру текст отозвать нельзя.
- ACCEPT-03 требует двух различных этапов и предотвращённого действия. Для ACCEPT-04 эта часть даёт снимок, порядок инструкций и остановку конфликтного действия. Графы и вся политика памяти принимаются отдельно. ACCEPT-07 требует отчётов точной ревизии и независимых сессий. Обязательны отдельные прогоны GUI, авторизованной модели и реальных проверок. Ни SSE, ни итоговый текст агента не заменяют этих свидетельств.
