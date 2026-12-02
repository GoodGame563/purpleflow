# Isolated Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Запустить реальные соседние этапы Codex с различными точными наборами инструментов и навыков, изолированными проверками и отчётами одного кандидата.

**Architecture:** Встроить режим app-server в существующий адаптер Codex. Брокер Core владеет Git и разрешениями. Программы работают в отдельной WSL2-копии разрешённого дерева.

**Tech Stack:** TypeScript, Node 22, Electron, Codex stdio JSON-RPC, Git, Python 3 stdlib, libseccomp, Ubuntu noble x86_64, Bubblewrap.

**Spec:** [P4 и воспроизводимые пробы](../../specs/isolated-agents.md). Для каждого задания приложить эту спецификацию, исходную ревизию и [процесс](../../specs/development-process.md).

## Global Constraints

- База `96bdd24`. Перед стартом сверить новые контракты общего движка, памяти, Git и P3/P5. Не создавать второй движок или реестр разрешений.
- Luna 6 пишет в своей ветке/worktree. Sol 6.1 проверяет точный коммит. Отдельная Astra 6.2 аудирует. Terra 6.1 проверяет UI. Максимум шесть циклов части, включая первый.
- Каждая задача заканчивается отдельным коммитом после ревью diff и проверок. В качестве evidence записывать SHA, команду, результат, недоказанные возможности. Повторить после интеграции.
- При недоступности указанных в шапке навыков исполнять шаги по AGENTS.md с той же независимостью ролей.
- Не менять глобальный NVM. Для Windows proof добавить в PATH только текущего процесса `C:\Users\radio\.codex\tools\node-v22.23.5-win-x64`. Команды тестов ниже из корня после `npm ci`.
- Не включать локальные профили, бинарники, credentials и реальные исходные данные других чатов в Git. Диагностика бесплатная, live отдельно.
- Старые trusted-host и external остаются видимыми режимами. Запрещён автоматический переход на них. Программный маршрут вызывает ноль моделей, включая подготовку и preflight.

## Файлы и стыки

| Узел                                                                                      | Ответственность                                            |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `core/src/model/harness.ts`, `core/src/isolated/policy.ts`                                | Версионированный снимок, привязка к источникам и правам    |
| `core/src/agents/codex.ts`, `core/src/isolated/codex-session.ts`                          | Новый вход, конфигурация, stdio и локальная проба          |
| `core/src/isolated/wsl.ts`, `core/src/isolated/worker.py`                                 | Единственный запуск Linux-программы, контроль результата   |
| `core/src/isolated/workspace.ts`, `broker.ts` в том же каталоге                           | Ревизии, разрешённая проекция, проверка вызова и изменений |
| `core/src/harness.ts`, `core/src/orchestrator.ts`                                         | Подключение к переходам, locks и восстановлению            |
| `app/src/shared/ipc.ts`, `app/src/main/index.ts`, `app/src/renderer/src/screens/harness/` | Существующие IPC и экран, вход и объяснение результата     |

---

## Порядок исправления перед циклом 2/6

Sol вернул REQUEST CHANGES на `8a669b7` в отчёте `6560fc6`. Цикл 1/6 Task 1 и защиты профиля завершился FAIL. Уточнение порядка не обнуляет счётчик. Итоги проверок каждой границы фиксировать раздельно.

1. Сначала защита подготовки из Task 2. Выполнить реальную проверку Windows fs/ACL и дочернего Node без Codex, провайдера и файлов пользователя. Параллельно разрешены локальные исправления Task 1 и WSL-пробы Task 3 в отдельных рабочих копиях.
2. Только после PASS независимых Sol и Astra на точном SHA защиты, с разрешением оркестратора, выполнить offline CLI-пробу на синтетическом профиле. Вход, настоящий проект, чат и живой провайдер на этой проверке запрещены.
3. После принятия P4m и сервиса инструкций подключить их к Core, выполнить отложенные регрессии Task 1. До этого нельзя принимать Task 1 или выпускать агентный этап, даже если локальная CLI-проба работает.

### Task 1. Политика и снимок

**Files** — модель Harness, policy.ts, `core/src/isolated-policy.test.ts`.

**Interfaces** — `freezePolicy(p: Policy, registrations: Registrations): IsolatedPolicy` принимает доверенную регистрацию точных ссылок от Core. `authorize(p: IsolatedPolicy, kind: Kind, id: string, currentEpoch: string): Ref` проверяет только одну категорию. `Kind` — `'tool' | 'skill' | 'instruction' | 'memory'`. Проверка содержимого и действующего разрешения источника обязательна отдельно.

```ts
type Ref = { id: string; digest: string };
type Policy = {
  version: 1;
  executionId: string;
  epoch: string;
  model: string;
  effort: string;
  access: 'read-only' | 'project-only';
  roots: Array<{ repoId: string; sha: string; access: 'read-only' | 'project-only' }>;
  skills: Ref[];
  tools: Ref[];
  memory: Array<Ref & { sourceId: string; grantId: string }>;
  instructions: Array<Ref & { level: 'stage' | 'project' | 'global' }>;
};
```

- [ ] Зафиксировать красный тест пустого списка, отзыва и независимости снимка.

```ts
const ref = { id: 'harness_read', digest: 'a'.repeat(64) };
const p: Policy = {
  version: 1,
  executionId: 'e1',
  epoch: '1',
  model: 'gpt-6-luna',
  effort: 'high',
  access: 'read-only',
  roots: [],
  skills: [],
  tools: [ref],
  memory: [],
  instructions: [],
};
const registrations = {
  models: new Map([['gpt-6-luna', new Set(['high'])]]),
  tools: new Map([[ref.id, ref.digest]]),
  skills: new Map(),
  instructions: new Map(),
  memory: new Map(),
};
const saved = freezePolicy(p, registrations);
p.tools.length = 0;
assert.deepEqual(authorize(saved, 'tool', ref.id, '1'), ref);
assert.throws(() => authorize(saved, 'tool', ref.id, '2'), /revoked/);
assert.throws(() => authorize(freezePolicy(p, registrations), 'tool', ref.id, '1'), /denied/);
```

- [ ] `npx tsx --test core/src/isolated-policy.test.ts` должен упасть без модуля.
- [ ] Разрешать точные зарегистрированные ID. Дубликаты, неизвестные поля, неверный digest, неподдерживаемый effort, несовместимые права и неполный источник дают код ошибки. Пустые массивы очищают наследование. Глубоко копировать и заморозить все вложения.
- [ ] В цикле 2 проверить все пары категорий в обе стороны, включая последний неверный ID после корректного. Запретить одинаковые ID в разных категориях. До разрешения всего выбора не вызывать resolver ни разу. Порядок явного выбора инструкций не влияет на приоритет. Проверить обратный список global/stage и несколько источников одного уровня в исходном порядке policy. Обязательные правила сохраняются при пустом пользовательском выборе.
- [ ] RO policy с любым RW root отклоняется. Проверить допустимые пары RW/RO и RO/RO. Проверить две модели с непересекающимися усилиями. Отсутствие регистрации, чужой effort и иной digest инструмента отклоняются. На этом шаге использовать синтетический каталог, без вызова CLI. В production каталог привязан к квалифицированной версии.
- [ ] После приёмки сервисов проверять разрешения до получения текста. Возвращать текст и digest из одной версии источника. Сохранить порядок этап → проект → общие. Поручение отдельно. Явное противоречие правилам ставит зависимый шаг на ожидание с источником, вопросом и областью ответа. Не обещать алгоритмического распознавания всех смысловых конфликтов.
- [ ] В Core привязать чтение к конкретной сессии P4m. Сервис выдаёт только разрешённый снимок с транзитивным происхождением. Повторно валидировать набор зависимостей в момент передачи и сохранения, включая отзыв между проверкой и выдачей. Если API не обеспечивает эту операцию, вернуть блокировку. Собственный индекс, копия grant-таблицы и callback, возвращающий один текст по совпавшему хешу, недопустимы.
- [ ] Добавить тест выбора A из A/B, отзыва B у производной A и отсутствия маркеров B/родительского чата в сообщении ребёнку. Без сервиса памяти ненулевой выбор блокируется. Сохранять происхождение производных.
- [ ] Для конфликта проверить отсутствие вызовов зависимого инструмента до ответа, сохранность вопроса/источника после рестарта, отклонение устаревшего ответа, применение решения только к указанному действию. Постоянные правила и права не меняются.
- [ ] Повторить тест, `npm run typecheck -w @purpleflow/core`, проверить diff. Коммит `feat: freeze isolated stage permissions and context sources`.

### Task 2. Реальный Desktop CLI с динамическими функциями

#### Обязательная защита подготовки до диагностики CLI

**Files** — `core/src/isolated/profile-writer.ts`, `core/src/isolated-profile-writer.test.ts`, `core/scripts/check-isolated-codex.ts`.

```ts
interface ProfileWriter {
  bundled(): Promise<string>;
  writeNew(name: 'catalog.json' | 'config.toml', text: string): Promise<void>;
  startProbe(effort: string): Promise<import('node:child_process').ChildProcessWithoutNullStreams>;
  dispose(): Promise<void>;
}
```

- [ ] В unit-тесте Core подставить вымышленный Windows layout, fs-адаптер и spy spawn. `openProbe` в тестовом стенде использует тот же валидатор и порядок действий, что реальная фабрика. Ни один тест не открывает пользовательские файлы.

```ts
for (const base of [home, home.toUpperCase(), primaryCodex, customCodex, junction, foreign]) {
  const fixture = fakeProfileFixture({ base, home, primaryCodex, customCodex });
  await assert.rejects(fixture.openProbe(), /PROFILE_PATH_DENIED/);
  assert.deepEqual(fixture.mutations, []);
  assert.equal(fixture.spawnCount, 0);
}
```

- [ ] `npx tsx --test core/src/isolated-profile-writer.test.ts` должен сначала упасть. Реализовать внутренний `createProbeProfile(exe, services)` и внешний `openRegisteredProbe(): Promise<ProfileWriter>` по разделу о владении профилем. exe прошёл проверку digest. База из доверенного сервиса Core, случайный корень через `mkdtemp`. На диске маркер `.harness-profile-owner`, в Core независимая запись nonce, purpose, realpath и file ID. Публичных присваиваемых полей пути нет. Отдельный тип постоянного login-профиля не предоставляет `dispose` или запись пробного config.
- [ ] В `core/src/isolated/profile-authority.ts` добавить единый issuer для Core и check-скрипта. Доверенная инициализация получает Known Folders профиля и LocalAppData от ОС, проверенный dataDir и перечень защищённых проектов от Core. Регистрация хранится в приватном замыкании. Подставленный объект layout/services, путь от renderer, argv либо TMP/TEMP не создают полномочий. Низкоуровневую DI-фабрику не экспортировать через публичный Core API. Фиктивные сервисы подставляет только тестовый composition root. До допуска получать кандидата по установочному расположению и digest без запуска `--version`. Не вызывать проверку runtime, которая сама запускает CLI.
- [ ] Для Windows использовать доверенный OS-helper чтения SID владельца и DACL каталогов. Предпочесть закрытую унаследованную ACL и проверять её до создания дочернего каталога и после него. Исключить запись, удаление потомка и смену прав посторонними через родителя. Проверить также конфиденциальность файлов. Не менять права существующих пользовательских папок. Непроверяемая DACL, чужой владелец, ссылка или изменённый file ID запрещают выдачу. Один chmod(0700) на Windows недостаточен.
- [ ] `bundled` запускает только `debug models --bundled` в новом пустом профиле. `startProbe` требует обоих успешно закрытых файлов, сверяет хеши, ограничивает провайдер локальной фикстурой и формирует argv из спеки. Для всех режимов spawn с явными `cwd`, `env`, `shell:false`. После ошибки подготовки экземпляр запрещает новые записи и запуск. Сервер фикстуры закрыть при любой ошибке.
- [ ] Смоделировать отказ mkdir, создания маркера, записи второго файла и закрытия fd. Проверить отсутствие последующих запусков и удаления чужих файлов. Подмена каталога ссылкой, скопированный маркер, неизвестный файл или исчезнувший маркер вызывают отказ `dispose` до первого удаления. Для успешной пары параллельных проб проверить разные корни, неизменный process.env и сохранность второго корня после очистки первого.
- [ ] CLI-регрессия через отдельный процесс Node в тестовой базе с фиктивными HOME/USERPROFILE/CODEX_HOME и контрольными config.toml в двух чужих папках. Передать запрещённый `--profile-dir`, затем отдельно подменить TMP/TEMP на фиктивный HOME. Ожидать ошибку аргумента или пути, ненулевой exit, ноль запусков CLI и побайтно прежние маркеры. Повторить с отсутствующим config и проверить отсутствие новых файлов. В положительном сценарии разрешённый приватный temp внутри фиктивной AppData работает.
- [ ] Добавить `core/src/isolated-profile-authority.test.ts`. Дочерний Node вызывает ровно тот же обработчик аргументов и issuer, используя синтетическое дерево, реальную fs и Windows-проверку ACL. Тестовый exe — файл-маркер с известным digest. Любой запуск Codex вызывает ошибку spy. Проверить конкретные коды отказа, отсутствие эффектов, а в положительном случае создание, запись и dispose через тот же путь. Постоянный отказ скрипта тест не проходит. Отдельно показать, что нативный инспектор различает закрытую и небезопасную ACL на собственных пустых фикстурах. Без Windows этот критерий остаётся открытым.
- [ ] Повторить unit/CLI-регрессии, typecheck Core и проверить diff. Самостоятельный коммит `fix: require ownership before Codex profile effects`. Предъявить SHA на независимые ревью и аудит. До обоих PASS и разрешения оркестратора запрещены даже bundled и app-server на реальном exe.

#### Windows-проверка для той же защиты профиля

Реализует исполнитель Task 2. Windows ProcessOwner отвечает за время жизни процессов. Не ждать его сборки, не менять его исходники, ресурсные каталоги или скрипт. Для проверки профилей достаточно одного небольшого .NET Framework exe. При подготовке подтверждено наличие системного Framework64 csc. Сам inspector ещё не собран.

| Файл                                                      | Назначение                                                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `core/native/profile-authority/ProfileAuthority.cs`       | Чтение метаданных и отдельная операция создания новой базы                              |
| `core/scripts/build-profile-authority.mjs`                | Отдельная сборка и хеширование                                                          |
| `core/dist/native/profile-authority/ProfileAuthority.exe` | Собственный ресурс без общего имени с ProcessOwner                                      |
| `core/src/isolated/windows-profile-authority.ts`          | Запуск inspector, проверка формата, выдача результата только issuer                     |
| `core/src/isolated-profile-authority.test.ts`             | Дочерний Node, реальные fs и DACL, без Codex                                            |
| `core/native/profile-authority/tests/Fixture.cs`          | Только создание новых синтетических каталогов с заданной DACL для теста. Не упаковывать |

- [ ] Сборка из корня `node core/scripts/build-profile-authority.mjs`. Использовать проверенный системный `Microsoft.NET/Framework64/v4.0.30319/csc.exe` с argv `/nologo /noconfig /target:exe /platform:x64 /optimize+ /out:<absolute-exe> <absolute-source>` и `shell:false`. Достаточно mscorlib и P/Invoke. Сборка записывает версию протокола и SHA-256 exe в доверенный манифест Core внутри пакета приложения. Распаковывать только собственный ресурс в `resources/profile-authority/ProfileAuthority.exe`. Шаг общей упаковки согласовать при интеграции. В runtime без компилятора, поиска по PATH и пользовательского override. Без манифеста или при несовпадении digest до spawn вернуть `PROFILE_INSPECTOR_UNAVAILABLE`.
- [ ] Один запрос через stdin и ответ через stdout. ASCII строки, поля разделены табуляцией, пути — base64 строгого UTF-8. `KNOWN1` возвращает `OK1, sid, profile, localAppData`. `CHECK1, mode, path` возвращает `OK1, sid, canonicalPath, volume, fileId` только при полном успехе. На ошибку фиксированный код и ненулевой exit. Ни SID, ни пути, ни ACL не писать в журналы. Core ограничивает время, размер, число и типы полей, сверяет SID, путь и идентичность с регистрацией. Разрешён только абсолютный локальный путь от issuer. Любой сбой прекращает выдачу профиля.

```ts
type DirectoryMode = 'ancestor' | 'private';
type DirIdentity = { sid: string; canonicalPath: string; volume: string; fileId: string };
interface WindowsProfileInspector {
  known(): Promise<{ sid: string; profile: string; localAppData: string }>;
  check(path: string, mode: DirectoryMode): Promise<DirIdentity>;
}
```

- [ ] `KNOWN1` берёт `WindowsIdentity.GetCurrent().User.Value` и [SHGetKnownFolderPath](https://learn.microsoft.com/en-us/windows/win32/api/shlobj_core/nf-shlobj_core-shgetknownfolderpath) с flags=0, token NULL. [Идентификаторы Microsoft](https://learn.microsoft.com/en-us/windows/win32/shell/knownfolderid) — Profile `5E6C858F-0E22-4760-9AFE-EA3317B67173` и LocalAppData `F1B32785-6FBA-4FCF-9D55-7B8E7F157091`. Освободить результаты через `Marshal.FreeCoTaskMem`. Не задавать флаг создания каталога. SID никогда не принимается от вызывающего. HOME, USERPROFILE и TMP не являются источниками регистрации.
- [ ] `CHECK1` открывает компоненты от корня локального тома через [CreateFileW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew) с `READ_CONTROL | FILE_READ_ATTRIBUTES`, `OPEN_EXISTING`, `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`. Удерживать дескрипторы без share-delete на время проверки цепочки. Проверить тип directory, отсутствие reparse, конечный путь `GetFinalPathNameByHandleW` и идентичность `GetFileInformationByHandle`. По тому же дескриптору получить [GetSecurityInfo](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-getsecurityinfo) с `SE_FILE_OBJECT`, `OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION`. Разобрать через `RawSecurityDescriptor`, освободить исходный descriptor через `LocalFree`. Пустой результат, NULL DACL, неподдерживаемый тип ACE или недоступность проверки дают отказ. Закрывать все handles. Не читать содержимое файлов.
- [ ] Режим `ancestor` исключает возможность постороннего подменить звено цепочки. Владелец доверенный, например текущий SID, SYSTEM, встроенные Administrators, системный TrustedInstaller для предка. Проверять действующие Allow ACE, включая унаследованные. Отклонять посторонние [FILE_DELETE_CHILD](https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants) (`0x40`), DELETE, WRITE_DAC, WRITE_OWNER, возможность менять атрибуты и эквивалентные generic-права. Право чтения предка допустимо. Не пытаться компенсировать опасный Allow произвольным Deny.
- [ ] В режиме `private` проверить также конфиденциальность базы, профиля и наследования новых файлов. Владелец — текущий SID. Ненулевой Allow допустим только ему, SYSTEM `S-1-5-18` и Administrators `S-1-5-32-544`. Отдельно проверить [наследование](https://learn.microsoft.com/en-us/windows/win32/secauthz/ace-inheritance-rules) для файлов и папок, включая InheritOnly и NoPropagate. Недостаток наследуемой защиты — отказ. Перед `mkdtemp` проверить защищённую зарегистрированную базу, затем новый каталог до маркера. Между запросами дескрипторы закрыты. Защита основана на проверенной DACL и повторной проверке идентичности до каждой операции. Запрошенный режим относится к последнему компоненту, предки проверяются как `ancestor`. Issuer отдельно вызывает `private` на базе и на каждом вложенном каталоге до цели.
- [ ] Для положительной фикстуры использовать [CreateDirectoryW с SECURITY_ATTRIBUTES](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createdirectoryw) на ещё не существующем случайном дочернем пути. DACL protected, только текущий SID, SYSTEM и Administrators, наследование OI+CI. Для отрицательной фикстуры создать отдельный пустой родитель с посторонним DeleteChild и закрытым дочерним каталогом. Другой тест даёт постороннее InheritOnly read будущих файлов. В этих фикстурах не помещать данные пользователя. Ошибка already-exists прекращает создание. Не менять существующие ACL, не повышать привилегии. Для зарегистрированной рабочей базы использовать безопасное наследование либо создавать только новую базу с явной DACL тем же системным API, после проверки предка.
- [ ] `npx tsx --test core/src/isolated-profile-authority.test.ts` запускает неизменный inspector. В тестовом составе Core заменить только источник путей на синтетический layout и запретить Codex spawn. Реальные Known Folders проверить только как метаданные, не открывая пользовательские config/auth. Проверить создание/очистку, оба отказа ACL, ошибку digest и конкретные коды отказа пути. Без положительного Windows-сценария допуск к CLI закрыт.

##### Создание базы пробы при открытом для чтения LocalAppData

В цикле 2 исполнитель подтвердил `ancestor` для LocalAppData. Проверка `private` отвергла сторонние SID. Новый тестовый каталог с явно защищённой DACL прошёл `private`. Эти результаты ещё не подтверждают выдачу профиля через Core. У родителя сохраняется исходная DACL.

- [ ] `KNOWN1` и `CHECK1` остаются read-only. Выделить внутренний `CREATEPROBE1, nonce, parentVolume, parentFileId`. Core генерирует `randomBytes(16).toString('hex')`. Единственная цель — прямой потомок системного LocalAppData с именем `PurpleFlow-Probe-<nonce>`. Назначение фиксировано как `offline-codex-check`. До запроса Core проверяет будущую цель на пересечение с защищёнными путями. К операции нет доступа из renderer. Путь, SID и ACL во входе отсутствуют.
- [ ] Native проверяет число полей и ровно 32 строчных hex-символа nonce, заново получает текущий SID и LocalAppData, проверяет всю цепочку в режиме `ancestor` и сравнивает volume/fileId родителя. Держать дескрипторы предков без share-delete до окончания операции. Один вызов `CreateDirectoryW` с `SECURITY_ATTRIBUTES` устанавливает владельца и protected DACL при создании. SDDL `O:<sid>D:P(A;OICI;FA;;;<sid>)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)` формируется только из SID текущего токена. Не выполнять отдельный chmod или SetAcl. Коллизия имени завершает запрос ошибкой, без присвоения владения, перезаписи или удаления.
- [ ] После успешного создания проверить `private`, protected DACL, путь, владельца и идентичность нового каталога. Ответ формата `CHECK1`. Core повторно сверяет ожидаемую цель, SID, идентичность и `private`, создаёт маркер базы через `wx` и регистрирует в приватной памяти nonce, назначение, обе идентичности и путь. Только затем `ProfileWriter` создаёт внутри отдельный `mkdtemp` со своим маркером. При сбое до регистрации не использовать и не очищать неподтверждённый остаток. Последующая очистка пустой базы требует действующей регистрации, проверки маркера и отсутствия других профилей.
- [ ] Тестовая сборка подставляет синтетический LocalAppData только на границе Known Folders. Проверить успешную выдачу в новом child при `ancestor=PASS/private=FAIL` у родителя. Повтор того же nonce, неверная идентичность родителя и некорректное имя отклоняются. Сравнить DACL родителя и содержимое прежнего child до и после отказа. Число запусков Codex равно нулю. В поставляемом helper нет переключателя пути для тестов.

#### Исправление выдачи профиля, цикл 3/6

Ревью Sol на `7dfd082` — FAIL цикла 2/6. Проба Windows issuer прошла, а восстановление утраченного маркера вернуло тому же объекту возможность запуска. Счётчик не обнуляется. Исправить `core/src/isolated/profile-authority.ts`, согласовать внутреннюю проверку в `profile-writer.ts`, добавить регрессии в обе тестовые группы.

- [ ] Все методы `wrapWriter` сериализовать на одной приватной регистрации, включая вызовы через копии методов. Проверять состояние после получения очереди. В общем `try` ожидать и `assertBaseOwned`, и завершения делегированной операции через `await`. В `catch` до освобождения очереди закрепить `failed` и допустимость очистки. Сохранить исходный код первого отказа. Все последующие `writeNew`, `bundled` и `startProbe` возвращают `PROFILE_FAILED` до любых файловых действий и spawn. Внутренний writer не выдавать отдельно.
- [ ] `dispose` не возвращает состояние `ready`. Зарегистрировать точные пути и идентичности базы и дочернего профиля при создании. До первого удаления проверить остановку процессов, обе регистрации, DACL, маркеры, идентичности и весь перечень файлов с ожидаемыми метаданными. Не выбирать каталог для удаления только по шаблону имени. Неизвестный файл на любом уровне означает ноль удалений. Любая ошибка очистки запрещает повтор. Исключить тест, который ожидает разрешения очистки после удаления чужого файла.
- [ ] В тестовом стенде поочерёдно нарушить и восстановить маркер базы, идентичность родителя и базы, результат native ACL, метаданные дочернего профиля и хеш config. Каждый случай проверяет обе границы. До ошибки сохранить копию методов. Пример для синтетического маркера без Codex.

```ts
const alias = { ...writer };
await fixture.removeOwnBaseMarker();
await assert.rejects(writer.bundled(), /PROFILE_MARKER_MISSING/);
await fixture.restoreOwnBaseMarker();
const before = fixture.mutationCount;
await assert.rejects(alias.bundled(), /PROFILE_FAILED/);
await assert.rejects(alias.writeNew('config.toml', ''), /PROFILE_FAILED/);
await assert.rejects(alias.startProbe('high'), /PROFILE_FAILED/);
await assert.rejects(writer.dispose());
assert.equal(fixture.spawnCount, 0);
assert.equal(fixture.mutationCount, before);
```

- [ ] Через барьер задержать первый native check, поставить второй вызов в очередь через alias, затем отклонить первый. Второй не достигает внутреннего writer. Повторить при асинхронном отказе делегированной операции. Проверить отказ очистки после появления постороннего файла, восстановления исходного перечня и частичного удаления. Отдельно проверить разрешённый единственный `dispose` после ошибки валидации входа при доказанном владении. Повтор после успеха не обращается к файловой системе.
- [ ] Повторить `npx tsx --test core/src/isolated-profile-authority.test.ts core/src/isolated-profile-writer.test.ts` и положительную пробу дочернего Node с реальной DACL на свежей фикстуре. Ноль запусков Codex и провайдера. Независимые Sol и Astra проверяют новый SHA до допуска. Приёмка Task 1 и интеграции памяти остаётся отдельной.

#### Исправление передачи процесса и проверки файлов, цикл 4/6

Независимый аудит Astra на `453dacd` — FAIL цикла 3/6. Объём исправления ограничен защитой локальной диагностики. Нельзя запускать Codex, включая `--version`, до независимых PASS нового SHA и разрешения оркестратора.

- [ ] В `profile-authority.ts` выделить передачу процесса из универсального `wrappedOperation`. В `profile-writer.ts` сразу при spawn создать приватную запись ребёнка с отложенным подтверждением `close` и подпиской на ошибки. До завершения повторной проверки владения процесс принадлежит issuer. При её отказе немедленно отозвать права, сохранить первый безопасный код и остановить именно этого ребёнка. Дожидаться подтверждения закрытия до обычного отказа `startProbe` и освобождения очереди. Ранний `close` должен быть замечен. Возвращение `kill()` и событие `exit` сами по себе не подтверждают закрытие каналов.
- [ ] Задать общий конечный срок остановки. Без подтверждения вернуть первый код и отдельный признак `stopUnverified`, сохранить приватную запись процесса до сверки, запретить очистку, повторный запуск и передачу управления. Не терять handle и не выдавать таймаут за успешную остановку. Применить тот же порядок к ошибкам остановки и ожидания во внутреннем writer. Не сигнализировать произвольному PID.
- [ ] В unit-стенде после fake spawn отклонить внешний native check. Сравнить с контрольным успешным вызовом на отдельной регистрации. Пока тест держит барьер `close`, обычное отклонение Promise и операции в очереди не разрешены. Проверить счётчики остановки и закрытия до reject. Пары — успешная передача без остановки, раннее закрытие, отложенный close, отказ kill и отсутствие close до срока. В последнем случае подтвердить `stopUnverified`, сохранённую запись и ноль удалений. Повторить обычный отказ на собственном синтетическом дочернем Node.
- [ ] Объединить проверку обоих маркеров, `config.toml` и `catalog.json`. На эксклюзивном создании зарегистрировать принадлежность, точный путь, volume/file ID, размер и digest. До первого чтения, перед spawn и до удаления проверить полный перечень ожидаемых для текущей фазы файлов и отвергнуть отсутствующие или незарегистрированные элементы. Проверки DACL каталогов недостаточно. `lstat` должен подтвердить обычный файл без ссылки. Для Windows проверять по открытому дескриптору без следования reparse point, сверять конечный путь, тип, идентичность и число ссылок. Отвергать дополнительную жёсткую ссылку. Байтам доверять только после чтения из того же проверенного дескриптора с лимитом. При записи в реестр, сверке или удалении не открывать цель заново через непроверенный путь.
- [ ] При возможности удерживать файл от подмены до окончания операции. Перед удалением ещё раз проверять идентичность. При отсутствии безопасной операции вернуть отказ. Проверить весь список до первого unlink. Неизвестный файл, любая ссылка или смена идентичности запрещают автоматическую очистку навсегда. Не регистрировать содержимое уже существующей папки задним числом.
- [ ] Для каждого из четырёх файлов сравнить успешный обычный файл с идентичными байтами в ссылке и в новом обычном файле с другим ID. Проверить смену между lstat и открытием. Использовать только принадлежащие тесту canary. По spy подтвердить отсутствие чтения цели ссылки, запуска и удаления. Восстановление маркера не оживляет writer. При недоступности native symlink явно отметить пропуск и дополнить реальным hardlink и синтетическим reparse.
- [ ] `fail(owner, cause)` принимает исходную причину. Разрешённые коды `PROFILE_MARKER_MISSING`, `PROFILE_IDENTITY_CHANGED` и другие конкретные коды валидации сохранять через обе границы. Произвольные ошибки преобразовывать по фазе в безопасный код. Путь, текст, содержимое файла и исходный exception не возвращать. `PROFILE_FAILED` относится к повторному использованию. `PROFILE_FAIL_STOP` не должен скрывать известную причину. Право единственной очистки определяется приватной регистрацией и типом первоначального отказа. Проверить точные коды до и после восстановления, включая отказ делегированной операции с секретным тестовым маркером.
- [ ] Повторить обе тестовые группы, реальный синтетический Windows issuer, typecheck и проверку diff. Предъявить один итоговый SHA Sol и отдельной Astra. Проверки сервиса памяти и приёмка всего P4 остаются открытыми.

#### Раннее завершение до передачи, цикл 5/6

Цикл 4/6 завершён FAIL на `fa27caf`. Sol воспроизвёл ошибку на двух независимых стендах без отказа внешней проверки. Счётчик сохраняется. Объём — `profile-writer.ts`, `profile-authority.ts` и их регрессии. Не затрагивать незавершённый код протокола Task 2 и фикстуры аудиторов.

- [ ] Сразу после spawn, до первого await, закрепить приватную запись событий `spawn/error/exit/close`. Ошибку заносить в первый отказ в момент события через фиксированный `PROFILE_SPAWN_FAILED`. Синхронный throw при запуске обрабатывать так же. Не разбирать текст, путь, `error.code` или сообщение ребёнка для формирования ответа. Последующие ошибки не заменяют первый безопасный код.
- [ ] До передачи дождаться подтверждения запуска либо ошибки в пределах срока. После каждого ожидаемого шага внутренней и внешней проверки сверять одну запись процесса. Непосредственно перед передачей без нового await проверить отсутствие ошибки и выхода. Поставить обработчик потребителя до передачи либо сохранить непрерывное наблюдение с выдачей уже записанного исхода. Между разрешением Promise и подключением потребителя нельзя потерять событие.
- [ ] Для `bundled` быстрый `close(0)` без ошибки с полностью принятым допустимым результатом штатен. Для интерактивного `startProbe` выход до передачи без ошибки и с кодом 0 означает `PROFILE_PROBE_ENDED`. Ненулевой ранний выход или сигнал без события error означает `PROFILE_PROBE_FAILED`. Предшествующий error сохраняет `PROFILE_SPAWN_FAILED` даже при `close(0)`. Ни один завершённый app-server не возвращается как готовый. После штатной передачи живого ребёнка обычный `close(0)` допускает проверенную очистку.
- [ ] На отказе передачи отозвать права обеих границ, включая aliases и очередь. Использовать общий ограниченный путь подтверждения close из цикла 4. Не останавливать уже закрытого ребёнка. При отсутствии close сохранить handle и `stopUnverified`, запретить автоматическую очистку и повтор навсегда. При ошибке запуска или передачи также нет права очистки как после простого отказа валидации входа. Не ослаблять проверки файлов и владения.
- [ ] Повторить сценарий Sol на fake fs и свежем Windows issuer с fake spawn. Все проверки владельца успешны. Через `queueMicrotask` послать error с тестовым секретным маркером и `close(-4058)`. `startProbe` отклонён конкретным безопасным кодом, сообщение и вложенные поля не содержат маркера. `dispose` запрещён, ноль удалений. Второй вызов через alias в очереди возвращает `PROFILE_FAILED`, новых запусков нет.
- [ ] Повторить ошибку на барьере внешней проверки, после внутренней. Добавить error без close, error с последующим нулевым кодом, ненулевой close без error, ранний обычный выход для обоих типов команды и контроль живого транспорта. Положительный fake явно подтверждает spawn. Сохранить все 24 регрессии, включая остановку при отказе внешней проверки. Если первым был отказ владельца, ошибка при последующей остановке не должна заменить его код.
- [ ] Повторить три группы `isolated-policy`, `isolated-profile-writer` и `isolated-profile-authority`, typecheck и проверку diff. Все дети, изображающие Codex, подставные. Это не проверка остановки дерева реальных процессов. До независимых PASS Sol и Astra и разрешения оркестратора запрещён любой вызов Codex, включая `--version`.

#### Протокол и инструменты

**Files** — codex.ts, codex-session.ts, `core/src/isolated-codex.test.ts`, `core/scripts/check-isolated-codex.ts`.

**Interfaces** — использовать `detectCodexRuntime` из `core/src/codex-runtime.ts`, типы результатов PurpleFlow и общий redactor. Экспортировать из адаптера `runIsolatedCodex`, старый `runCodex` оставить для прежних сценариев.

```ts
type Tool = { type: 'function'; name: string; description: string; inputSchema: object };
type Call = {
  threadId: string;
  turnId: string;
  callId: string;
  namespace: null;
  tool: string;
  arguments: unknown;
};
type Dispatch = (call: Call, signal: AbortSignal) => Promise<string>;
type Session = {
  policy: Policy;
  input: string;
  tools: Tool[];
  dispatch: Dispatch;
  signal: AbortSignal;
};
type Reply = { threadId: string; model: string; effort: string; report: unknown };
type RunIsolatedCodex = (session: Session) => Promise<Reply>;
```

- [ ] Написать локальный интеграционный тест с настоящим CLI и HTTP SSE. Сервер в отдельном процессе без доступа к credentials. На каждое обращение отдавать следующий item. Обёртка ответа воспроизводит пробу.

```js
const send = (res, id, item) => {
  res.setHeader('Content-Type', 'text/event-stream');
  for (const event of [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id, output: [item] } },
  ])
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  res.end();
};
const allowed = {
  type: 'function_call',
  namespace: 'functions',
  name: 'harness_check',
  call_id: 'c1',
  arguments: '{}',
};
```

- [ ] `npx tsx core/scripts/check-isolated-codex.ts` обязан завершаться ненулевым кодом без реализации, CLI или квалификации. Никакого skip → PASS.
- [ ] Точно воспроизвести TOML и преобразование каталога из спеки. Путь каталога и effort через сериализованные `-c` на процесс. Не использовать `codexArgs` с включённой сетью. Выделить общие для двух режимов проверки версии, события, лимиты, завершение и очистку.
- [ ] Доверенный exe по абсолютному пути и digest. Нейтральные HOME/USERPROFILE/APPDATA и TEMP, закрытый CODEX_HOME Harness, только необходимые системные пути. Запретить proxy override, переменные запуска интерпретаторов, чужие aliases, наследование env и родительских инструкций. Диагностика в отдельном пустом доме. Проверять системные слои до старта MCP. Защитить каталог от подмены ссылкой.
- [ ] Отдельный официальный вход в рабочий профиль. Состояние через `account/read` без refresh, сохранять только факт и способ входа. Ни одного запроса токенов. Отказ входа не закрывает подготовку программ.
- [ ] Проверить `app-server --print-startup-config`, `config/read`, `skills/list`, `mcpServerStatus/list` с пагинацией. Не логировать их тела. Посторонний слой, навык, сервер, неполный список, warning о проигнорированном ограничении блокируют до turn.
- [ ] Реализовать bounded newline JSON-RPC, handshake и thread/start из спеки. В `turn/start` использовать `outputSchema` для отчёта. Сверять модель и effort по ответу thread/start, запретить `model/rerouted`. Различать каталог, запрос, ответ CLI и фактическое подтверждение провайдера.
- [ ] Привязать dispatch к текущим threadId/turnId. Несовпадение, неявная namespace, повтор callId, неизвестный серверный request или approval не выполняют действие. Отвечать разрешённому вызову `{success:true,contentItems:[{type:'inputText',text}]}`. На timeout/EOF/interrupt завершать дерево и все ожидающие Promise.
- [ ] Проверять точный состав функций во всех запросах, маркер `$fake`, фиктивные MCP, AGENTS, hooks и каждую запрещённую функцию из спеки. Добавить контроль отказа при снятии ограничения каталога. Два параллельных запуска с различными моделями и пустым набором у второго не разделяют конфиг.
- [ ] `npx tsx --test core/src/isolated-codex.test.ts core/src/agents.test.ts` и локальная проба. Коммит `feat: run fresh Codex sessions with verified dynamic tools`.

### Task 3. Реальный изолированный запуск программы

**Files** — wsl.ts, worker.py, `core/src/isolated-wsl.test.ts`, `core/scripts/check-isolated-wsl.ts`. Добавить worker в сборку ресурсов Core и проверку установленного приложения.

```ts
type BlobEntry = { repoId: string; path: string; sha256: string; bytes: Uint8Array };
type Job = { policy: Policy; program: Ref; files: BlobEntry[]; timeoutMs: number };
type JobResult = { exitCode: number; stdout: string; stderr: string; files: BlobEntry[] };
type RunJob = (job: Job, signal: AbortSignal) => Promise<JobResult>;
```

- [ ] В `check-isolated-wsl.ts` перенести Bash-пробу спеки в проверки обеих политик и отказа за пределами копии. Добавить контроль содержимого внешнего canary, socket EPERM, недоступность /mnt/c, /proc и соседнего workspace.
- [ ] `npx tsx core/scripts/check-isolated-wsl.ts` должен падать до запуска настоящего sandbox.
- [ ] Разделить bootstrap и запуск. Извлечь проверенный bwrap в приватный versioned каталог Linux. Для рабочего запуска сеть установки не нужна. Создать манифест файлов runtime, argv, BPF и digest. Первый работающий инструмент — read-only проверка синтаксиса проекта `/bin/dash -n /work/main/check.sh` без подстановки пользовательских аргументов.
- [ ] Запускать `wsl.exe --distribution Ubuntu --cd / --exec /usr/bin/python3 -I` с доверенным worker фиксированного digest. Только stdin/stdout pipes, framed JSON с ограниченной длиной. Закрывать лишние fd. Передавать файлы по байтам, без Windows mount проекта, gitdir или общих кэшей.
- [ ] Worker проверяет манифест заново, создаёт Linux-копию 0700 и sandbox из спеки. Обычный UID, отдельные namespace, точные ro-bind, сброс capabilities/env, BPF по умолчанию EPERM. Остальные syscall разрешать только после отдельного теста runtime. Не открывать WSL interop, сеть, vsock или io_uring.
- [ ] Ограничить размер scratch, число и размер файлов, память, CPU, вывод, wall time. Внешний Linux supervisor контролирует время и разрыв канала. До экспорта дождаться остановки всего дерева. При kill Windows-клиента в Linux не остаётся работающих команд.
- [ ] Сериализовать только обычные файлы после lstat/open без следования ссылкам. Отказ для symlink/hardlink/socket/FIFO, коллизий имён, изменения RO и превышения квоты. Невалидный набор отбрасывается целиком.
- [ ] Проверить отрицательный синтаксис `if then` даёт ненулевой код, корректный `echo ok` — 0. Одновременные пробы не видят друг друга. Повторить реальную пробу и `npx tsx --test core/src/isolated-wsl.test.ts`. Коммит `feat: isolate approved programs in WSL namespaces`.

#### Исправление Task 3, цикл 2/6

Sol вернул REQUEST CHANGES на `e388acf`. При закрытии обоих выходных потоков `collect_process` вернул 0 через 0,732 с при лимите 0,1 с. Это воспроизведение на синтетическом дочернем процессе. Достижимость через действующий `dash -n` не установлена. Цикл 1/6 остаётся FAIL.

- [ ] В `core/src/isolated/worker.py` один монотонный deadline от запуска. Ждать завершения процесса и дочитывать потоки независимо. При отсутствии потоков ждать короткими интервалами до deadline, сохраняя проверку отмены. Читать только готовые fd, не делать блокирующий read после выхода лидера. Потомок может удерживать pipe. Потоковый EOF не означает успех.
- [ ] У `core/src/isolated/wsl.ts` сейчас `stdin.end(input)` обозначает конец запроса. Для контроля потери клиента держать канал открытым до ответа, отделить конец двух фреймов по длине и наблюдать EOF независимо от stdout/stderr. Не ждать закрытия stdin до старта. Лишний байт означает ошибку протокола. Допустим отдельный проверенный сигнал смерти владельца при сохранении прежнего framing. Abort и смерть клиента завершают задание также при обоих закрытых выходных потоках.
- [ ] На timeout, abort, ошибку протокола или лимит вывода остановить только собственные процессы. Одна ограниченная по времени очистка для launcher, worker и sandbox. TERM, затем KILL при необходимости, ограниченный reap и проверка завершения группы и PID namespace. Учесть отдельные process group и `--die-with-parent`. Выход лидера сам по себе недостаточен. Не посылать сигнал по устаревшему PID/PGID. Никакого неограниченного `wait()`. При неподтверждённой остановке ошибка, без экспорта и повторного запуска. Timeout после подтверждения остановки — 124.
- [ ] Добавить тестовые дочерние процессы вне production argv в `core/src/isolated-wsl.test.ts`. Красный пример использует именно функцию worker.

```python
p = subprocess.Popen(
    [sys.executable, '-I', '-c', 'import os,time; os.close(1); os.close(2); time.sleep(0.7)'],
    start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
)
started = time.monotonic()
assert collect_process(p, 0.1)[2] == 124
assert p.poll() is not None
assert time.monotonic() - started < 0.65
```

- [ ] Повторить для fd 1, fd 2 и обоих. Быстрый выход до deadline должен сохранить настоящий exit code и уже выведенные байты. Проверить удерживаемый потомком pipe, игнорирование TERM, abort и смерть тестового Node после закрытия потоков. По заранее известным идентичностям своих процессов подтвердить отсутствие выживших потомков и экспорта файлов. Оставить успешный следующий запуск. Повторить пробу настоящего dash и проверки типов. Передать точный SHA Sol и независимой Astra.

#### Владение файлами и завершение namespace, цикл 3/6

На `35bfc11f2450e5c88ae2313d876e16540bea24dc` итог независимого аудита Astra — REQUEST CHANGES. Цикл 2/6 завершён FAIL. Сохранить все 7 прошедших тестов, включая дедлайн после EOF. При коллизии имени настоящий путь `dash -n` удалил предсуществующий файл. В трёх реальных timeout-пробах внутренний PGID отличался от внешнего, все наблюдаемые процессы завершились. Повторное использование номера смоделировано заглушкой. Живой потомок с setsid обнаружен только в отдельной синтетической пробе supervisor.

- [ ] В `core/src/isolated/worker.py` убрать путь манифеста из `main` и удаление по наличию локальной переменной. В `run_bwrap` использовать случайный собственный scratch 0700 вне mount проекта. Открывать манифест внутри эксклюзивно без следования ссылкам, сохранить fd и проверить digest через тот же fd. Учёт создания начинается только после успешного открытия. При EEXIST чужой файл нельзя читать, менять или удалять даже через очистку всей папки. При необходимости анонимный временный файл целиком устраняет имя. Чистить только созданные данным вызовом подтверждённые объекты. Неполное владение, неизвестная запись или неопределённая остановка запрещают автоматическое удаление.
- [ ] В существующих launcher и worker одного задания включить и проверить [Linux child subreaper](https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html) до первого потомка. Других заданий в этих процессах нет. Удерживать [pidfd](https://man7.org/linux/man-pages/man2/pidfd_open.2.html) каждого прямого ребёнка до окончания сверки. Открыть сразу после spawn до poll/reap, без конкурентного wait и автоматического reap. Только один владелец забирает статус. Для сигналов использовать `signal.pidfd_send_signal` по уже закреплённому дескриптору. Запретить повторный поиск процесса по старому PID, `killpg` и Windows `treeKill(pid)` после потери идентичности.
- [ ] В реальной пробе зафиксировать PID 1 нового namespace до запуска программы. Один путь для [Bubblewrap 0.9](https://github.com/containers/bubblewrap/blob/v0.9.0/bubblewrap.c) — собственные `--info-fd` и `--block-fd`. Под deadline прочитать ограниченный ответ `child-pid`, проверить живую связь с закреплённым bwrap, отдельный PID namespace и последний `NSpid=1`, закрепить pidfd init, затем разрешить старт. Не доверять одному числу из JSON. Некорректный ответ или истечение срока требуют остановки. EOF блокирующего fd может разрешить старт, поэтому не закрывать его для отмены до остановки. Проверить поведение на точной пакетной сборке с неизменным seccomp.
- [ ] До `output_files`, возврата статуса и очистки scratch подтвердить прекращение [namespace init](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html) по pidfd, закрытие bwrap и отсутствие оставшихся своих детей. После выхода прямого лидера [waitpid](https://man7.org/linux/man-pages/man2/waitpid.2.html) с WNOHANG возвращает 0 при живом ребёнке. Успешное окончание сверки — ECHILD после всех reap. Для усыновлённых детей закреплять pidfd только после проверки прямого родства до reap. При TERM/KILL, потере клиента и аварии worker тот же ограниченный срок охватывает также усыновлённых launcher процессов. Проверка одной группы или однократный снимок /proc не заменяют сверку.
- [ ] В `core/src/isolated/wsl.ts` отменять через канал владельца. Для принудительной остановки Windows использовать только удерживаемый handle живого ребёнка. Без доказательства остановки Linux вернуть явную ошибку, никаких файлов, автоматической очистки или повторного задания. На подтверждённом timeout вернуть 124 без экспорта. При недоступных pidfd, namespace-проверке или subreaper квалификация режима не проходит. Не расширять argv проекта и не вводить сторонний оркестратор.
- [ ] В `core/src/isolated-wsl.test.ts` провести парный syntax-прогон с предсозданным canary по старому имени и без него. Оба проходят, canary неизменен. Ввести отказ эксклюзивного создания внутри собственного scratch. Подтвердить ноль внешних удалений, сохранность коллизии и отсутствие родительского rmtree. Две параллельные пробы не разделяют манифест.
- [ ] Отдельно проверить реальный bwrap с вложенной сессией, закрытие init при обычном выходе, timeout и смерти клиента. Синтетические helper-тесты вне sandbox argv проверяют setsid-потомка с pipe, удержание после выхода лидера и повторно выданный номер через spy. Посторонних процессов не сигнализировать. На барьере живого потомка запретить export, при отсутствии подтверждения проверить ошибку и сохранение scratch. После доказанного завершения следующая независимая проба проходит. Повторить WSL-пробу, сборку, typecheck и сверку source/dist digest. Только затем ревью Sol и аудит Astra точного SHA.

#### Очистка копии проекта, цикл 4/6

На `8363c5f8745023c6f1cb482c192158ca6c88372e` Sol подтвердил исправления и 10 проходящих тестов. Независимый аудит Astra — REQUEST CHANGES, цикл 3/6 завершён FAIL. Тест добавил собственный файл после возврата collect и подтверждения остановки. В scratch файл сохранился. В read-only копии проекта он был удалён и при обнаружении изменения, и при таймауте. Это проверка реакции на неожиданную запись. Выход dash из sandbox и атака другого пользователя не установлены.

- [ ] В `core/src/isolated/worker.py` заполнять закрытый реестр при каждом успешном эксклюзивном создании. Привязать к nonce задания относительный путь, тип, device/inode и идентичность родителя для корня, манифеста, scratch, вложенных каталогов проекта и всех файлов. Использовать fstat созданного объекта и закреплённые directory fd. После подготовки заморозить реестр. Инвентаризация после исполнения только сравнивает, не выдаёт право удаления.
- [ ] Для syntax и timeout-probe разрешены только исходные пути независимо от режима bind. В RW diagnostics заранее эксклюзивно создать пустой `policy-canary`, закрепить его идентичность и разрешить изменение его байтов диагностической командой. При коллизии отказать. RO `ro-canary` должен отсутствовать. Внешние контрольные файлы scratch входят в реестр только при подтверждённом создании Core.
- [ ] Одна процедура завершения для успеха, 124, отмены, отказа подготовки, исключения и состояния до ready. После доказательства остановки либо отсутствия запуска сверить всё дерево без следования ссылкам до `output_files`, чтения содержимого и первого unlink/rmdir. Пустые каталоги тоже учитываются. Затем проверить неизменность RO-байтов. Проверять идентичность повторно непосредственно перед удалением. Частичная подготовка без полного доказательства владения требует сохранения дерева.
- [ ] Любая неожиданная запись, пропажа, подмена, ссылка или неизвестная принадлежность необратимо запрещает очистку всего дерева. Не повторять обход для выдачи полномочий в `except` или `finally`. Сохранить project и scratch, вернуть структурированный отказ с признаком ручного разбора и первым исходом задания. Даже при таймауте не скрывать отказ очистки за одним кодом 124. Без экспорта и автоматического повтора. Разрешено закрыть собственные дескрипторы.
- [ ] В `core/src/isolated-wsl.test.ts` после настоящего collect однократно добавить синтетическую запись в собственной тестовой папке. Матрица — project/scratch, syntax/timeout, обычный файл/пустой вложенный каталог/замена файла теми же байтами с другой идентичностью. Дополнить отменой и ошибкой до ready. Spy подтверждает ноль чтений содержимого неизвестных записей, ноль удалений любых элементов и отсутствие повторного входа в очистку. Проверить явный признак ручного разбора и сохранность контрольных байтов. Для подмены удержать старый fd, исключив повторное выделение inode в тесте.
- [ ] Штатные контрольные запуски должны очищать собственные объекты. Проверить оба режима диагностики, syntax 0 и timeout 124 без файлов. Сохранить регрессии коллизии манифеста, pidfd, завершения namespace, ECHILD, EOF и смерти клиента. Повторить 10 тестов, квалификацию WSL, typecheck, сборку и сравнение digest исходного и упакованного worker. Передать точный SHA Sol и отдельной Astra. Единственная зарегистрированная проектная программа этого цикла — `dash -n`. Следующий этап Node/Python/npm остаётся обязательным.

#### Следующий шаг Task 3. Изолированные проверки кода

Начать после приёмки supervisor. Эта работа не включена в исправление EOF цикла 2. Приёмка `dash -n` распространяется только на синтаксис shell-файла. Для кодовых маршрутов нужны реальные программы, зависимости и результаты проверки точного кандидата. Сохранить существующие `RunJob`, брокер и контроль прав.

1. **Получение и регистрация runtime.** В `core/scripts/bootstrap-isolated-runtime.ts` отдельно от запуска проверок извлекать Linux x64 Node/npm из официального выпуска с проверкой подписанных хешей. Python, loader и библиотеки брать из проверенных пакетов Ubuntu с закреплённым индексом. В `core/src/isolated/runtime-manifest.ts` записывать источник, версию, платформу, SHA-256 каждого файла, целевой путь, версию syscall-профиля и digest программы. Хранить закрытые неизменяемые версии в Linux. Подмена одного файла, зависимость без регистрации и Windows shim блокируют запуск.
2. **Файловая проекция.** В `worker.py` монтировать read-only точные файлы проверенного runtime. Допустим отдельно собранный закрытый образ с полным проверенным перечнем. Не подключать общие /usr, /home, /mnt, кэши, Git, окружение или чужой node_modules. Зависимости — отдельный проверенный снимок по digest lock-файла и пакетов. Подготовку выполнять отдельно без секретов и без запуска install/lifecycle-скриптов на хосте. Во время проверки загрузки запрещены. Отсутствие зависимости показывать до исполнения.
3. **Программы по отдельным разрешениям.** Сначала `node --check` и компиляция Python-источника без выполнения проекта и записи pycache. Затем Node-тесты, Python unittest и именованный npm script под отдельным правом исполнения кода. Для npm использовать Linux Node с закреплённым npm-cli.js, локальным shell внутри sandbox и фиксированным script ID. Проверить digest package.json, сам script и запрет дополнительных pre/post-действий. Убрать пользовательские конфиги загрузчиков и пакетных менеджеров. Никаких исходных argv, пути бинарника или строки команды с renderer.
4. **Отдельная политика ОС на runtime.** В `core/src/isolated/wsl.ts` выбирать программу и BPF только по квалифицированному манифесту. Не расширять профиль dash. На собственных минимальных проектах проверить требуемые syscall, потоки и создание потомков. Seccomp по умолчанию запрещает неизвестное. Новые namespace, сокеты внешней сети, vsock и io_uring недоступны. Для IPC тест-раннера разрешать только проверенный локальный механизм. Контролировать число процессов, совокупную память, CPU и scratch по числу файлов и общему объёму во время исполнения. Одна квота размера файла и проверка после завершения не ограничивают всю запись. Если ядро не даёт обеспечить лимит, режим недоступен.
5. **Приёмка каждого профиля.** `core/src/isolated-runtime.test.ts` и `core/scripts/check-isolated-wsl.ts` выполняют минимальный проект с проходящим и падающим тестами. Программы пытаются прочитать внешний canary, записать в RO-источник, открыть сеть и превысить квоты. При потере клиента проверить остановку отделившихся потомков. Сверить SHA кандидата, отсутствие изменений оригинала, digest runtime, вызовы и exit code. Затем выполнить проверки реального проекта с зарегистрированными зависимостями. Программный маршрут делает ноль обращений к модели. Отсутствие подтверждённого runtime не разрешает переключение на trusted-host.

### Task 4. Брокер и ревизии

**Files** — workspace.ts, broker.ts, harness.ts, orchestrator.ts, `core/src/isolated-broker.test.ts` и harness.test.ts. Использовать `Git.addWorktree` из `core/src/git.ts` после проверки доверия репозитория. Не вызывать `prepareWorkspace` с копированием env и подготовкой зависимостей.

```ts
type Candidate = { repoId: string; base: string; sha: string; branch: string };
type Lease = {
  executionId: string;
  tools: Tool[];
  dispatch: Dispatch;
  seal(): Promise<Candidate[]>;
  close(): Promise<void>;
};
type OpenLease = (p: Policy, signal: AbortSignal) => Promise<Lease>;
```

- [ ] Написать тесты пути как виртуального относительного ключа. Запретить незаявленные repoId, иные варианты регистра и общие каталоги конфигурации.

```ts
for (const path of ['../outside', '/etc/data', 'C:/x', 'a:b', 'NUL', '.git/config', 'x.']) {
  assert.throws(() => validateEntryPath(path));
}
assert.equal(validateEntryPath('src/main.ts'), 'src/main.ts');
```

- [ ] `npx tsx --test core/src/isolated-broker.test.ts` должен падать без брокера.
- [ ] `validateEntryPath(path: string): string` возвращает тот же проверенный ключ. Отвергать backslash, UNC, dot segments, пустые компоненты, управляющие символы, reserved devices, NTFS aliases, Unicode-коллизии. Проверить gitdir/common-dir, alternates, replace refs, конфиги, filters/hooks и fsmonitor до запуска Git. Использовать чистый env и безопасный профиль Git. Непроверяемое местоположение блокировать.
- [ ] Писатель получает новую ветку/worktree на точном SHA каждого разрешённого репозитория. В проекцию из Git blobs включать только явно разрешённые обычные файлы. Исключать secrets, .env, инструкции автоматического подключения, конфиги CLI, gitlinks и ссылки. Сканировать ввод, вывод и изменения. Не обещать распознавание произвольных неизвестных секретов.
- [ ] Инструменты `harness_list`, `harness_read`, `harness_write` и зарегистрированные программы. Аргументы с закрытой схемой. При записи обязателен ожидаемый хеш или null для создания. Поиск только внутри проекции. Для программы каждый ID манифеста задаёт точное действие и набор разрешённых данных. Произвольные команды Windows невозможны.
- [ ] Dispatch повторно сверяет текущие права, состояние сессии, epoch и хеш операции. Один владелец изменений lease. События содержат ID, решение, время, код результата, очищенное резюме. Raw prompt/stdout/arguments не писать. Счётчик отказов отделить от реально выполненных операций.
- [ ] `seal` проверяет полный diff и базы, сохраняет изменения при наличии Git-права на локальный коммит. Исключённые из проекции исходные файлы не удалять. Не исполнять код кандидата на хосте. Не публиковать и не сливать в пользовательскую папку. Частичный набор коммитов при сбое остаётся незавершённым до сверки.
- [ ] Изменить `advance`, `inspect`, `evidence` и retry на общий резолвер кандидата. В изолированном режиме проверять SHA отдельно от пользовательского HEAD. Проверки и независимые RO-копии получают строго этот набор SHA. Запретить trusted-host проверки недоверенного кандидата без отдельного права. Старый внешний режим сохраняет свой контракт.
- [ ] После успешного turn и проверки отчёта Core сам присваивает actor по thread, SHA, цикл и телеметрию. Ненулевой check, пустой отчёт, дрейф, таймаут, повтор, другая роль или модель запрещают pass. Перезапуск между commit и report сверяет журнал без повторного эффекта.
- [ ] Проверить два репозитория, недоступность третьего, junction, грязную исходную папку, дрейф при ожидании и конкурентное завершение. `npx tsx --test core/src/isolated-broker.test.ts core/src/harness.test.ts`. Коммит `feat: gate candidate worktrees and stage tools in Harness`.

### Task 5. GUI и сквозная приёмка

**Files** — IPC и main из таблицы, `HarnessScreen.tsx`, `draft.ts`, `draft.test.ts`, `app/e2e/isolated-agents.spec.ts`, `docs/specs/isolated-agents.md`.

**Interfaces** — `preflightHarnessStage(projectId, stageId, draftDigest)` возвращает безопасный снимок с причинами ограничений. `loginHarnessCodex()` инициирует официальный вход по явному действию пользователя. Никаких путей, команд, ключей или provider URL из renderer.

- [ ] Тест рабочего экрана без входа и при изменении настроек после проверки.

```ts
await expect(page.getByText('Требуется вход в Codex')).toBeVisible();
await expect(page.getByRole('button', { name: 'Войти в Codex' })).toBeEnabled();
await expect(page.getByRole('button', { name: 'Запустить агента' })).toBeDisabled();
```

- [ ] `npm run test:e2e -w @purpleflow/app -- isolated-agents` должен падать до появления элементов.
- [ ] Показать выбор зарегистрированного инструмента, навыка, источника, репозитория, режима, модели и effort. До запуска показать приоритет и различия между запрошенным и подтверждённым, в том числе отсутствие live-подтверждения. Backend перепроверяет digest при запуске. Устаревший результат preflight не включает кнопку.
- [ ] Добавить действия входа и диагностики WSL без автоматической установки. Показать журнал реальных операций, отказов, ревизии и независимые отчёты. Отключённое ревью или аудит видно в снимке. Для разработки Harness отключение запрещено.
- [ ] На локальной фикстуре соседние стадии с разными навыками, один писатель и один читатель. Запрещённая запись, отзыв памяти, отсутствие чужого маркера и restart проверяются по файлам и журналу. Terra проверяет доступность причины и действия на узком и широком окне. Снимок не содержит login URL или секреты.
- [ ] После отдельного входа и разрешения на расход запустить реальную задачу исправления check.sh. Luna исправляет файл. Dash проверяет синтаксис в WSL. Sol независимо проверяет изменение. Astra отдельно аудирует. Зафиксировать ID/модель/effort, разные threadId, реальный вызов инструмента, единый candidate SHA, отказ внешнего чтения и неизменность исходной папки.
- [ ] `npm run check`, `npm run test:e2e`, обе реальные локальные пробы и smoke установленной сборки. Синтетические, локальные и живые результаты записать отдельно. При отсутствии входа или модели live остаётся открытым. Коммит `feat: expose isolated agent setup and evidence in desktop`.

## Приложение к задаче 2. Воспроизводимая локальная проба

На базе подготовки все четыре slug из спецификации вернули `OFFLINE OK` при high. CLI предупредил, что в TEMP не создаёт PATH aliases. Ниже протокольная часть адаптирована для `core/scripts/check-isolated-codex.ts`. Для использования библиотеки ProfileWriter требуется принятый Core issuer. Блок требует фабрики из задачи 2 и не служит самостоятельной командой диагностики. Контроль имён регулярным выражением заменить в рабочем квалификаторе разбором структуры каталога. Код запуска обязан обработать ошибки событий и закрыть сервер, дождаться остановки CLI, затем вызвать `profile.dispose()`. При отказе очистки не повторять удаление через shell.

<!-- prettier-ignore -->
```js
import {readFileSync} from 'node:fs';
import {openRegisteredProbe} from '../src/isolated/profile-authority.js';
import {createInterface} from 'node:readline';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';

const model = 'gpt-6-luna';
// Issuer verifies the registered executable digest before any launch.
const profile = await openRegisteredProbe();
const bundled = await profile.bundled();
const entry = JSON.parse(bundled).models.find(x=>x.slug===model);
Object.assign(entry,{shell_type:'disabled',apply_patch_tool_type:null,tool_mode:null,
  experimental_supported_tools:[],multi_agent_version:null,node_repl_disabled:true});
await profile.writeNew('catalog.json',JSON.stringify({models:[entry]}));
const spec = readFileSync('docs/specs/isolated-agents.md','utf8');
const fence = String.fromCharCode(96).repeat(3);
const config = spec.split(fence+'toml')[1].split(fence)[0];
let step = 0, served = 0;
const server = createServer(async(q,r)=>{
  if(q.url!=='/v1/responses') return r.writeHead(404).end();
  let body=''; for await(const part of q) body+=part;
  const d=JSON.parse(body);
  assert.equal(d.model,model);
  assert.equal(d.reasoning.effort,'high');
  if(!step) assert.deepEqual([...body.matchAll(/"name":"([^"]+)"/g)].map(m=>m[1]),
    ['functions','harness_check']);
  if(step===1) assert.match(body,/unsupported call: shell_command/);
  if(step===2) assert.match(body,/SAFE/);
  const item = [
    {type:'function_call',name:'shell_command',call_id:'c1',arguments:'{"command":"echo test"}'},
    {type:'function_call',namespace:'functions',name:'harness_check',call_id:'c2',arguments:'{}'},
    {type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}
  ][step++];
  assert.ok(item);
  const id='r'+step;
  r.setHeader('Content-Type','text/event-stream');
  for(const event of [{type:'response.created',response:{id}},
      {type:'response.output_item.done',item},{type:'response.completed',response:{id,output:[item]}}])
    r.write('data: '+JSON.stringify(event)+'\n\n');
  r.end();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
await profile.writeNew('config.toml',[
  'model_provider="localp4"',config,'[model_providers.localp4]','name="p4"',
  'base_url="http://127.0.0.1:'+server.address().port+'/v1"',
  'wire_api="responses"','supports_websockets=false'
].join('\n'));
const child=await profile.startProbe('high');
child.stderr.resume();
const send=m=>child.stdin.write(JSON.stringify(m)+'\n');
process.exitCode=1;
const timer=setTimeout(()=>child.kill(),15000);
child.on('exit',()=>{clearTimeout(timer);server.closeAllConnections();server.close()});
createInterface({input:child.stdout}).on('line',line=>{
  const m=JSON.parse(line);
  assert.ok(!m.error);
  if(m.id===1 && m.result){
    send({method:'initialized'});
    send({id:2,method:'thread/start',params:{cwd,model,approvalPolicy:'never',
      sandbox:'read-only',ephemeral:true,allowProviderModelFallback:false,
      environments:[],selectedCapabilityRoots:[],dynamicTools:[{type:'function',
        name:'harness_check',description:'safe check',inputSchema:{type:'object',properties:{}}}]}});
  }
  if(m.id===2 && m.result){
    assert.equal(m.result.model,model);
    assert.equal(m.result.reasoningEffort,'high');
    send({id:3,method:'turn/start',params:{threadId:m.result.thread.id,environments:[],
      effort:'high',input:[{type:'text',text:'hi'}]}});
  }
  if(m.method==='item/tool/call'){
    assert.equal(m.params.namespace,null);
    assert.equal(m.params.tool,'harness_check');
    served++;
    send({id:m.id,result:{success:true,contentItems:[{type:'inputText',text:'SAFE'}]}});
  }
  if(m.method==='turn/completed'){
    assert.deepEqual([step,served,m.params.turn.status],[3,1,'completed']);
    console.log('OFFLINE OK',model);
    process.exitCode=0;
    child.kill();
  }
});
send({id:1,method:'initialize',params:{clientInfo:{name:'p4',version:'1'},
  capabilities:{experimentalApi:true}}});
```
