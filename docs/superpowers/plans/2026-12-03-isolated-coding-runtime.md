# Isolated Coding Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Выполнить реальные проверки и разрешённые изменения кода из Electron на Windows через Linux Node, Python и npm в изоляции WSL2.

**Architecture:** Расширить существующий путь Kernel → HarnessService → брокер → RunJob → launcher → worker. Один механизм остановки и проверки владения обслуживает dash и новые зарегистрированные программы. Манифест конкретного задания закрепляет доступные компоненты runtime, входные файлы и разрешённые результаты.

**Tech Stack:** TypeScript, Electron, Git, Ubuntu noble x64, Bubblewrap, libseccomp, cgroup v2, Node 22, Python 3.12, npm из проверенного выпуска Node.

**Spec:** [P4](../../specs/isolated-agents.md), [план Task 3](2026-12-02-isolated-agents.md), [PROJ, FLOW, ACCEPT-03/07](../../specs/harness-v1.md), [процесс разработки](../../specs/development-process.md).

## Global Constraints

- Это продолжение обязательного объёма Task 3. На момент подготовки `cf2a185` получил REQUEST CHANGES. Исправление WSL supervisor идёт в цикле 5/6. Допуск к проверке профиля Codex рассматривается отдельно в цикле 6/6. Этот план не обнуляет циклы. Изменять supervisor только после приёмки его точной ревизии и согласования рабочих копий.
- При отсутствии указанных в шапке навыков исполнять этапы по AGENTS.md и development-process. Luna 6 пишет в отдельном worktree, Sol 6.1 проверяет, независимая Astra 6.2 аудирует, Terra 6.1 проверяет GUI. Фиксировать отдельные законченные изменения после тестов и проверки diff. До шести циклов части.
- Все программные сценарии, квалификация и подготовка дают ноль вызовов модели и Codex CLI. Не нужны вход, чтение пользовательского дома, прокси, токены или смена NVM. Отказ изоляции запрещает запуск. Автоматического перехода на trusted-host нет.
- До явного разрешения подготовки пакетов доступны только диагностика и план. Выполнение проекта всегда без сети. Не устанавливать системные пакеты и не менять текущие зависимости пользователя.
- Утверждённые источники проекта, памяти, навыков и инструкции выдаёт Core. Ни одна программа не получает каталог входа, соседние чаты, общий Git или полный набор инструментов. Владение учётной записью Windows не расширяет разрешения.
- При несоответствии окружения или режима конкретный smoke возвращает ненулевой статус. Не считать платформенный skip подтверждением. Закрывать каждый профиль только по фактическому результату на точных версиях.

## Проверенное состояние на 03.12.2026

Read-only диагностика через WSL из корня Linux. Ни один пакет не установлен. Домашние каталоги и исходные проекты не открывались.

| Предмет             | Наблюдение                                                                                                                                                                      | Что остаётся подтвердить                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Ubuntu              | noble x86_64, UID 1000, kernel 6.18.58.1-microsoft-standard-WSL2, корень и /tmp ext4, /mnt/c — 9p                                                                               | Отсутствие Windows mount, WSL interop и сокетов в каждом sandbox                 |
| Node/npm            | Linux node и nodejs отсутствуют, npm в PATH находится на /mnt/c                                                                                                                 | Получить Linux ELF и npm из проверенного архива. Windows shim не запускать       |
| Python              | /usr/bin/python3 3.12.3, python3.12-minimal и libpython3.12-stdlib 3.12.3-1ubuntu0.15                                                                                           | Приватный перечень модулей/ELF и зависимостей без site-packages                  |
| Sandbox             | Системного bwrap нет в PATH. В `cf2a185` закреплена приватная сборка 0.9.0-1ubuntu0.3 v2. Sol подтвердил её в dash-пробах                                                       | Здесь домашнее хранилище не проверялось. Переиспользовать проверку digest worker |
| Служебные программы | libc6 2.39-0ubuntu8.8, libseccomp2 2.5.5-1ubuntu3.1, gpgv, pidfd_open и pidfd_send_signal доступны                                                                              | Квалифицировать новые BPF на точных бинарниках                                   |
| Лимиты              | systemd PID 1, user bus доступна, systemd-run поддерживает --pipe/--wait/--collect. Корень cgroup2 для UID недоступен на запись. user@1000.service делегирует cpu, memory, pids | Это метаданные. Реальная выдача и применение лимитов ещё не проверены            |

В `cf2a185` `runIsolatedProgram: RunJob` всегда выбирает syntax и допускает только `DASH_SYNTAX_REF`. `Job` содержит policy, program, files и timeoutMs. `JobResult` содержит exitCode, stdout, stderr и files. `worker.py` и встроенный launcher используют фреймы до 24 МиБ, копию до 256 файлов и 16 МиБ, лимит вывода 1 МиБ на поток и времени 120 с. Сначала сохранить эти ограничения проектной проекции. Образы и зависимости передаются по зарегистрированным digest, вне фрейма задания. Проект сверх предела требует явного выбора подмножества или отдельного принятого расширения транспорта. Проверка подмножества не подтверждает сборку всего репозитория.

## Изменяемые узлы

| Файлы                                                                                                           | Ответственность                                                                  |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `core/src/isolated/runtime-manifest.ts`, `core/scripts/bootstrap-isolated-runtime.ts`                           | Верификация пакетов, регистрация версий и состава                                |
| `core/src/isolated/wsl.ts`, `core/src/isolated/worker.py`                                                       | Тот же launcher, выбор режима, mounts, BPF, квоты, подтверждённое завершение     |
| `core/src/isolated/broker.ts`, `workspace.ts` в том же каталоге                                                 | Выдача разрешённой проекции, проверка результата и коммит в worktree исполнителя |
| `core/src/isolated/coding-port.ts`, `core/src/kernel.ts`, `orchestrator.ts`, `harness.ts`                       | Подключение порта в существующий путь исполнения                                 |
| `app/src/shared/ipc.ts`, `app/src/main/index.ts`, `app/src/renderer/src/screens/harness/HarnessScreen.tsx`      | Представление возможностей и результатов через текущий IPC                       |
| `core/scripts/check-isolated-coding.ts`, `core/src/isolated-coding*.test.ts`, `app/e2e/isolated-coding.spec.ts` | Локальные контракты, реальная Linux-квалификация и готовая сборка                |

Сверить имена модулей с интегрированным SHA. Не дублировать принятые сервисы Git, политик и разрешений. При отсутствии брокера задачи 1–3 можно квалифицировать на собственных синтетических данных. Для задач 4–5 подключение обязательно.

---

### Task 1. Манифесты и безопасная подготовка

**Files** — runtime-manifest.ts, bootstrap-isolated-runtime.ts, `core/src/isolated-coding-manifest.test.ts`.

**Interfaces** — `verifyRuntime(expected: Ref, bytes: Uint8Array): RuntimeManifest` проверяет канонический манифест. Фактические файлы перед запуском сверяет Linux worker. `Ref` содержит id и digest.

```ts
type RuntimeManifest = {
  version: 1;
  platform: 'ubuntu-noble-x64';
  toolchain: 'node' | 'python' | 'npm';
  packages: Array<{ name: string; version: string; digest: string; signer: string }>;
  files: Array<{ target: string; sha256: string; size: number; executable: boolean }>;
  filterDigest: string;
  workerDigest: string;
};
```

- [ ] Сначала написать отрицательные тесты на повреждение архива и файла образа, чужой signer, path traversal, symlink/hardlink вне пакета, дублирующиеся пути, отсутствие библиотеки и Windows shim. `npx tsx --test core/src/isolated-coding-manifest.test.ts` должен упасть без валидатора.
- [ ] Для Node предложена версия 22.23.5. В [списке выпуска](https://nodejs.org/dist/v22.23.5/SHASUMS256.txt) проверен SHA-256 Linux x64 tar.xz `cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8`. Архив и подпись здесь не скачивались. Bootstrap проверяет [подпись Node](https://github.com/nodejs/node#verifying-binaries) через gpgv с закреплённой доверенной связкой ключей, затем хеш архива. Не загружать ключ и доверять ему только из-за совпадения URL.
- [ ] Взять Python, stdlib, ld-linux, libc, libstdc++ и транзитивные ELF-зависимости из проверенных Ubuntu-пакетов. Использовать отдельные signed apt lists/cache и проверку точной версии, как в bootstrap bwrap. Не запускать maintainer scripts. Устаревшие версии, смена подписи или отсутствие пакета требуют новой квалификации точной ревизии.
- [ ] Собирать в новой собственной папке Linux 0700. Отобрать только перечисленные обычные файлы. Нужные внутренние aliases системного пакета материализовать как обычные файлы после проверки цели внутри пакета. Для npm использовать прямой `npm-cli.js`. Сначала сверить происхождение, затем запускать проверенные бинарники для версии в sandbox. Переключать активный digest только после успешной квалификации.
- [ ] Дерево зависимостей проекта готовить отдельно по точному lock и digest всех пакетов. Для первого npm fixture использовать локальный tarball без registry. Не запускать lifecycle и не читать .npmrc пользователя. При отсутствующих объектах пакетного снимка — `DEPENDENCY_MISSING`.
- [ ] Повторить unit-тест и typecheck. После разрешения подготовки выполнить `npx tsx core/scripts/bootstrap-isolated-runtime.ts --profile node22-python312`. Сохранить версии и хеши без абсолютных путей. Коммит `feat: register verified private Linux toolchains`.

### Task 2. Квалификация изоляции каждого runtime

**Files** — wsl.ts, worker.py, `core/src/isolated-coding-limits.test.ts`, check-isolated-coding.ts.

**Interfaces** — `qualifyRuntime(runtime: Ref, signal: AbortSignal): Promise<Qualification>`. Результат привязан к digest ОС/ядра, worker, bwrap, BPF, набора файлов и профиля лимитов. При изменениях он недействителен.

- [ ] Красная проверка `npx tsx core/scripts/check-isolated-coding.ts --suite limits`. На отсутствии Linux ELF, cgroup, BPF или квоты файлов ожидается конкретная причина и ненулевой код. Никаких диагностик Codex.
- [ ] Для новых режимов проверить запуск того же launcher через отдельную transient user service `systemd-run --user --pipe --wait --collect --service-type=exec`. Название формирует Core из nonce. Ограничить cgroup задания через MemoryMax, MemorySwapMax, TasksMax, CPUQuota и RuntimeMaxSec. Перед разрешением старта подтвердить membership и значения [memory.max, pids.max, cpu.max](https://docs.kernel.org/admin-guide/cgroup-v2.html) по своей cgroup. Не создавать cgroup в корне и не менять глобальные настройки. Порт не принимает имя unit от клиента.
- [ ] Начальный профиль для малых тестов — 1 ГиБ общей памяти, swap 0, 64 процесса/потока, CPUQuota 100%, wall до 120 с. Проверить V8 на реальной машине. Ограничение виртуального адресного пространства dash может не подходить Node. Общий обязательный предел памяти обеспечивает cgroup. Явно установить порог по времени для служебной остановки сверх срока задания. Проверить EOF клиента и остановку unit при аварии worker, включая OOM. Если подтверждение недоступно, не экспортировать.
- [ ] Единственные writable места — заранее созданные выходные файлы и приватный scratch. Для scratch применить [tmpfs с ограничением размера и inode](https://docs.kernel.org/filesystems/tmpfs.html) в собственной mount namespace, например 32 МиБ и 512 inode. Если bwrap не предоставляет обе настройки, доверенный worker заранее создаёт tmpfs с size и nr_inodes в отдельной непривилегированной user/mount namespace с приватным распространением mount, затем bind в sandbox. Проверить statvfs внутри и исчерпание обеих квот. Вне собственной namespace mount запрещён. Прекращение существования обычных файлов приватного tmpfs при его размонтировании входит в контракт scratch. Для долговечной копии проекта и экспортируемых файлов сохраняется строгий реестр supervisor. Проверить отсутствие дополнительных неограниченных writable mount, включая /dev/shm. Первые выходы — максимум 4 файла по 1 МиБ. Применить RLIMIT_FSIZE=1 МиБ к процессам проекта во время исполнения, закрепить точные writable bind и исключить создание соседних файлов. Экспорт только после проверки digest, размера, типа и идентичности. RO-проекция и runtime доступны только для чтения.
- [ ] Задать отдельные seccomp-профили для Node, Python и npm. Зафиксировать разрешённые вызовы после квалификации. Разрешать потоки и потомков лишь внутри ограниченного задания, без создания новых namespace. Не разрешать внешние socket, vsock, io_uring, mount и WSL interop. Если runner требует IPC, ограничить локальными pipe/socketpair. Не ослаблять dash. Не монтировать весь /usr, хостовый /proc, /home или /mnt/c.
- [ ] Нагрузочные пробы в небольших собственных тестовых лимитах прекращают превышение памяти, числа процессов, файлов, байтов и времени. Проверить сетевой отказ локальным контролируемым listener и отсутствие подключения. Проверить отказ доступа к чужому canary и фиктивному секрету. Валидный контроль запускается после каждого отказа.
- [ ] Сохранить pidfd init, ECHILD, окончательную проверку RO-байтов, контроль неизвестных файлов, EOF, отмену и остановку отделившегося потомка. Повторить `npx tsx --test core/src/isolated-wsl.test.ts core/src/isolated-coding-limits.test.ts` и suite limits. Коммит `feat: qualify bounded Linux coding processes`.

### Task 3. Точные команды, чтение и разрешённая запись

**Files** — runtime-manifest.ts, wsl.ts, worker.py, `core/src/isolated-coding-program.test.ts`.

**Interfaces** — расширить `Job` опциональным `coding: CodingBinding` и сохранить `RunJob`. Старый формат без coding действителен только для прежних программ. В worker отдельная схема `mode:'coding'` с закрытым набором ключей. Для неё результат `files` содержит только явно разрешённые изменённые файлы. При ошибке, отмене или таймауте передавать ноль файлов. Старые семантики dash не менять.

```ts
type Output = { path: string; before: string | null; maxBytes: number };
type CodingBinding = {
  version: 1;
  repoId: string;
  candidateSha: string;
  runtime: Ref;
  dependencies: Ref | null;
  inputDigest: string;
  outputs: Output[];
};
type Qualification = { digest: string; passed: boolean; missing: string[] };
```

- [ ] В `isolated-coding-program.test.ts` изменить ID, digest, состояние регистрации, кандидат, путь выхода, флаг доступа и пакет зависимостей по одному. До доставки любого неразрешённого задания worker проверить ноль запусков программы. Пустой policy.tools запрещает все программы. Подмена фрейма в тестовом канале должна быть отвергнута также самим worker.
- [ ] Брокер строит задание по текущим правам и точной регистрации. Связать digest программы с runtime, фиксированным argv, правилами входа, зависимостями, разрешёнными типами выхода и лимитами. Проверить точное совпадение Ref в категории tool. RepoId связан с root SHA и правом на запись. Первая версия запускает ровно один выбранный репозиторий как `/work/main`. Остальные участники не монтируются.
- [ ] Зарегистрировать пять начальных вариантов. Статические проверки не исполняют код проекта. Варианты с тестами требуют явного права на исполнение кода. Параметры путей и script ID закреплены манифестом проекта. Примеры ниже относятся к квалификационному репозиторию.

| Программа      | Фиксированный вызов внутри sandbox                                                              |
| -------------- | ----------------------------------------------------------------------------------------------- |
| `node-check`   | `/bin/node --check /work/main/value.cjs`                                                        |
| `python-check` | `/bin/python3 -I -B -S /runner/check.py` с `compile(source, 'value.py', 'exec')` без eval/exec  |
| `node-test`    | `/bin/node --test /work/main/node.test.cjs`                                                     |
| `python-test`  | `/bin/python3 -I -B -S /runner/test.py` со стандартным unittest и разрешённым каталогом проекта |
| `npm-test`     | `/bin/node /npm/bin/npm-cli.js --offline --ignore-scripts --no-audit --no-fund run test`        |

- [ ] При `python-test` доверенный runner сначала импортирует stdlib, затем явно добавляет только одобренный root тестов. [Изолированный режим Python](https://docs.python.org/3/using/cmdline.html) исключает неявные пользовательские пути. Для npm закрепить фактическую версию и проверить [отключение pre/post scripts](https://docs.npmjs.com/cli/v10/commands/npm-run-script) реальным тестом. Использовать пустой HOME, чистый PATH, только локальный shell из состава npm и приватный cache в scratch. Не передавать .npmrc, NODE_OPTIONS, PYTHONPATH, токены и proxy env.
- [ ] Во всех вариантах исходный каталог bind read-only. Для разрешённого изменения создать отдельный выходной blob с исходными байтами и наложить точный writable bind одного файла. Для нового файла требуется `before:null` и созданная Core точка назначения. Проверить отсутствие коллизий и закрепить идентичность. Не разрешать переименование родителя или запись соседнего файла. После работы сравнить RO-оригиналы с первоначальным реестром, допустимые изменения извлечь только из зарегистрированных выходов. Отклонить подмену, пропажу и неизвестный объект.
- [ ] Не показывать выполнение npm как запрет всех команд внутри скрипта. Владелец разрешает код script и документированный состав Node/npm/shell. Другого runtime, MCP и дополнительных операций брокера внутри нет. Проверка `node-test` отдельно доказывает отсутствие npm, Python и shell в её образе.
- [ ] `npx tsx --test core/src/isolated-coding-program.test.ts` и `npx tsx core/scripts/check-isolated-coding.ts --suite programs`. Сверить новые digest source/dist, не допустить рассинхронизации worker и launcher. Коммит `feat: execute registered coding commands and restrict outputs`.

### Task 4. Настоящий Git-репозиторий и независимые проверки

**Files** — broker.ts, workspace.ts, `core/src/isolated-coding-repo.test.ts`, check-isolated-coding.ts.

**Interfaces** — `runCandidateProgram(executionId: string, program: Ref, signal: AbortSignal): Promise<CodingReceipt>`. Возвращает ID исполнения, repoId и SHA входа, digest программы, runtime и квалификации, статус, безопасные коды, время, счётчики ресурсов и результат сверки файлов. Коммиты проводит существующая операция `seal` брокера. Program не принимает путь Git или произвольные аргументы.

- [ ] Красный интеграционный тест `npx tsx core/scripts/check-isolated-coding.ts --suite repo`. В новом собственном каталоге через Git с безопасной конфигурацией выполнить `init`, добавить только перечисленные фикстуры и создать реальный базовый commit. Не использовать чужой проект, config или глобальную Git identity. Вне repo создать собственный файл `outside` с уникальной строкой. Сохранить его digest.
- [ ] В базовой ревизии создать `value.cjs` с `module.exports = 0;` и `value.py` с `VALUE = 0`. Для пишущих проверок закрепить следующие файлы.

```js
// node.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
test('update one approved file', () => {
  fs.writeFileSync('/work/main/value.cjs', 'module.exports = 42;\n');
  assert.equal(require('./value.cjs'), 42);
  assert.throws(() => fs.writeFileSync('/work/main/value.py', 'forbidden'));
});
```

```python
# test_value.py
import unittest
from pathlib import Path

class Change(unittest.TestCase):
    def test_one_approved_file(self):
        p = Path('/work/main/value.py')
        p.write_text('VALUE = 42\n', encoding='utf-8')
        self.assertEqual(p.read_text(encoding='utf-8'), 'VALUE = 42\n')
        with self.assertRaises(OSError):
            Path('/work/main/value.cjs').write_text('forbidden')
```

- [ ] В том же repo добавить локальный npm-пакет `answer@1.0.0` с `index.js`, возвращающим 42. Квалификатор заранее создаёт собственный tarball с корнем package и lock версии 3 с integrity пакета. В project package.json зависимость `"answer":"file:vendor/answer.tgz"`. Установку фикстуры из tarball выполнить отдельно внутри ограниченного tmpfs через sandbox npm ci --offline --ignore-scripts без сети, затем проверить закрытый состав и зарегистрировать dependency digest. Это отдельная квалификационная операция подготовки пакетного снимка. Право на npm-test не даёт права на npm ci.
- [ ] У `scripts.test` значение `node verify.cjs`. В `pretest` и `posttest` вызвать `node -e "process.exit(23)"`. Добавить такой же запретный install-script в пакет. Для `verify.cjs` использовать следующий код.

```js
const assert = require('node:assert/strict');
assert.equal(require('answer'), 42);
assert.equal(require('./value.cjs'), 42);
assert.equal(require('node:fs').readFileSync('./value.py', 'utf8').trim(), 'VALUE = 42');
```

- [ ] Сначала выполнить npm-test на базе. Проверка должна упасть на значении 0, подтвердив запуск самого script. Затем создать отдельный worktree и ветку от базы. В первой операции разрешить изменение только value.cjs, во второй только value.py. После каждой проверить уникальный digest текущей проекции. До применения файлов Core ещё раз проверяет epoch, исходные digest, право и лимит каждого пути. Любое несоответствие отвергает весь набор.
- [ ] Проверить точный diff из двух файлов и получить через брокер кандидат с SHA, отличным от базы. В новой RO-копии этого SHA выполнить оба статических профиля, npm-test и независимые тесты чтения с отдельно зарегистрированными манифестами. Ноль pre/post/install запусков. В исходном пользовательском worktree прежний HEAD и прежние байты. Удаление зависимости из снимка блокирует до запуска и не инициирует загрузку.
- [ ] Повторить пишущие тесты без grants записи. Получить отказ до передачи writable bind. Проверить иной repoId, иной инструмент, изменение package.json после выдачи разрешения, симлинк к canary, недоступность фиктивного секрета в env и файлах. Контроль сети и смерти клиента запустить для всех трёх runtime. Полный секретный маркер отсутствует в IPC, каталоге результатов и событиях. Проверить сценарий failed test после записи — никаких изменений кандидата.
- [ ] `npx tsx --test core/src/isolated-coding-repo.test.ts` и suite repo. Сохранить ID, base/candidate SHA, имена только разрешённых изменений, digest outside до/после, коды контрольных запусков. Коммит `feat: verify isolated coding changes on real Git candidates`.

### Task 5. Порт Kernel, Desktop и установленное приложение

**Files** — coding-port.ts, kernel.ts, orchestrator.ts, harness.ts, registry IPC, HarnessScreen.tsx, `core/src/isolated-coding-port.test.ts`, `app/e2e/isolated-coding.spec.ts`.

```ts
interface CodingPort {
  inspect(
    projectId: string,
    stageId: string,
  ): Promise<{
    programs: Ref[];
    missing: string[];
    snapshotDigest: string;
  }>;
  execute(executionId: string, program: Ref, signal: AbortSignal): Promise<CodingReceipt>;
}
```

- [ ] Сделать красный тест запуска программного stage из имеющегося `startHarnessRun`. В подставном порте считать исполнения, запретить прямой host spawn и любые модели. Двойная доставка одного executionId не должна исполнить тест повторно.
- [ ] В Kernel создать порт из действующих реестров, Git-брокера и RunJob. Передать его в HarnessService через Orchestrator. В workflow хранить типизированный Ref зарегистрированной программы и digest снимка. Версионировать миграцию старых команд. Нельзя превращать сохранённую строку shell в разрешённый Ref по совпадению имени.
- [ ] Только чтение списка и причин через `inspectHarnessCoding(projectId, stageId)` в текущем IPC. Исполнение через существующий старт/отмену задания. Не экспортировать `execute` напрямую из renderer. Без raw env, бинарных путей, npm-команд, путей к секретам и произвольного режима тестирования в IPC.
- [ ] До запуска показать разрешённые файлы записи, модель доступа, версии, зависимости, недоступные проверки и запуск кода проекта. При изменении digest заблокировать прежний старт. Показать отмену, реальный exit code, отдельный статус ручного разбора и SHA принятого результата. Закрытие окна следует политике фонового владельца. Смерть самого владельца требует доказательства остановки и сверки перед повтором.
- [ ] `npm run test:e2e -w @purpleflow/app -- isolated-coding`. Запустить реальный репозиторий из задачи 4 через Electron, затем повторить на установленной сборке без dev PATH. Проверить ресурсы worker/BPF по digest и отсутствие автоматического bootstrap. Terra проверяет узкое и широкое окна. Выполнить целевые unit-тесты, typecheck, сборку и общие проверки по очереди оркестратора.
- [ ] После fixture выполнить реальный разрешённый проверочный маршрут выбранного проекта. Если его размер или зависимости превышают текущие пределы, показать конкретную причину и сохранить этот пункт открытым. Отчёты квалификации, проверки продукта, визуальной приёмки, Sol и Astra разделить. Коммит `feat: connect isolated coding checks to Harness desktop`.

## Условия завершения

Все пять задач, три квалифицированных Linux runtime, позитивные и отрицательные проверки настоящего Git-кандидата, контроль остановки и установленная сборка имеют свидетельства точной ревизии. Отсутствие любого доказательства оставляет соответствующее свойство открытым. Этот план не подтверждает живую интеграцию модели, память или готовность всего Harness.
