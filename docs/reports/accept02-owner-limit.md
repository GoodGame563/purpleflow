# ACCEPT-02: disposition прежнего native LIMIT сбоя

Дата: 05.12.2026. Исполнитель: Sol 6.1. Исследованная база: `675139473fd6bc12f424d54652786b59fc7c413a`; ветка `codex/accept02-owner-limit-sol`. Область: существующий ProcessOwner, необходимый для фонового Python и pageImport. Это диагностика зависимости, не приёмка ACCEPT-02.

## Исходный отрицательный результат

На `a9a7e0e5a08398131f93efd7c6eefe75d5faff9b` штатная общая проверка завершилась с 770 pass, 1 fail, 176 skip. Единственный fail — `native records LIMIT before output backpressure in standalone and receipt protocols`: после сигнала HANDLE корневого Node внешний job последовательно показал helper+conhost, затем только helper; мгновенный `WaitForSingleObject(aux_handle, 0)` ещё не вернул сигнал. [Исходный failure](C:/Users/radio/.codex/evidence/accept01-qualification-a9a7e0e/stock-check-corrected-20261204T211828Z/native-failure.txt), SHA256 `25B43914E71FF11CAAC0F61A9DA6375EEBC5A311B9E7D4390CD6D3ADE56373F0`.

Этот результат сохранён. Исторический full check остаётся FAIL. Оценка зависимости от штатного Codex в ACCEPT-01 не распространяется автоматически на background owner ACCEPT-02.

## Проверенная гипотеза и метод

Гипотеза: job accounting/PID list может очиститься до сигнала сохранённого HANDLE conhost. Production после пустого job отдельно ждёт HANDLE корневого процесса; тест дополнительно требует мгновенного сигнала HANDLE conhost. Для различения потребовалось наблюдать тот же сохранённый HANDLE после исходной мгновенной проверки.

Из точного `core/src/windows-owner.test.ts` извлечена Python-матрица. Её SHA256 `5EBDF8A3DCD0DD1C48904D6D3DA265C52292C647B23A22107710E8B4EC515F92` совпал со старым failure. Test source SHA256 `A38A59A4FB825F7281A52EB6E3D0B4DE8FB1EC519AC6EEF8AF2BF30AA31670EE` и native source SHA256 `38A30CED3EDC4691C5A016382D4665F9B3E79519146005B0A1EC32F529344883` совпали с квалифицированным A87 manifest.

Root полностью прочитал диагностический script и manifest, пересверил восемь входных SHA и согласовал один invocation. В отдельной диагностической копии исходный мгновенный результат записывается как `originalPass`; затем тот же HANDLE наблюдается до 5 секунд. `PASS` заменён на `DIAGNOSTIC_TRIAL_COMPLETE`, итог исходных проверок выводится отдельно. Базовый fixture и production source не изменялись. Все исходные проверки image/parent/живых retained HANDLE, точного состава внешнего job, квитанций, терминальных причин, каналов и границ вывода сохранены. Завершение чужого conhost не выполнялось; finally может завершить только собственный Popen helper.

Microsoft описывает сигнал process object как признак завершения процесса; PID list отдельно перечисляет связанные с job процессы. Эти документы не доказывают именно наблюдавшийся порядок переходов conhost: [завершение процесса](https://learn.microsoft.com/en-us/windows/win32/procthread/terminating-a-process), [список процессов job](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_process_id_list).

## Фактический результат одного запуска

Команда: `C:/Python312/python.exe` с аргументами из [диагностического manifest](C:/Users/radio/.codex/evidence/accept02-owner-limit-sol/diagnostic-manifest.json). Период: `2026-12-05T11:40:29.573Z` — `2026-12-05T11:40:33.300Z`. Exit 0; stderr пустой. Вызовов модели, GUI, VM, login, provisioning и изменения auth не было.

| Наблюдение                                       | Результат                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Диагностические комбинации                       | 16 завершены: standalone/receipt × stdout/stderr × четыре исходных варианта           |
| Исходная мгновенная проверка conhost             | 16 passed, **0 failed**                                                               |
| Retained HANDLE conhost после bounded-наблюдения | Во всех 16 случаях сигнал, exit code 0                                                |
| Вывод                                            | Ровно 5000 доставленных байт на выбранном канале в каждом случае                      |
| 5001 байт / split 5000+1                         | Сохранён LIMIT; поздний STOP его не заменил                                           |
| Ровно 5000 байт + поздний STOP                   | code/exitCode 0, без stopReason                                                       |
| receipt-v1                                       | Точные profileId/ownerId/attemptId и localStop verified; limitStream только при LIMIT |
| Shared ProcessOwner                              | Исходный A87 SHA после запуска неизменён                                              |

Повторных native-запусков не было. Это **не исходный тестовый PASS**, не новый full check и не доказательство отсутствия дефекта.

## Disposition и дальнейший gate

Прежний сбой не воспроизвёлся. Гипотеза teardown-гонки не подтверждена различающим наблюдением: исходный мгновенный HANDLE уже был сигнализирован во всех 16 случаях. Производственный дефект и его точная причина пока не установлены. Нет основания менять ProcessOwner, добавлять повторные попытки, увеличивать время исходного теста или убирать его assertion. Production, исходный тест, build script и native-бинарники оставлены без изменений; здесь поставляется только план и честная запись диагностики.

Перед закрытием ACCEPT-02 общий кандидат должен пройти обязательные native-регрессии. Если тот же сбой повторится, сохранить исходные job/HANDLE observations и диагностировать конкретное различие. Независимое source/evidence ревью Astra назначает Root; отдельный аудит и GUI-приёмка остаются финальными gates целого ACCEPT-02. Этот отчёт не меняет статусы приёмочного реестра.

## Условия финальной квалификации ACCEPT-02

1. Зафиксировать точный общий Git SHA и установленную сборку; проверить происхождение ProcessOwner, source/build hashes и digest фактически поставленного ресурса. Старый A87 manifest с candidate `a9a7e0e` не выдавать за manifest нового кандидата. Shared A87/C064 артефакты этой диагностикой не разрешено перезаписывать.
2. На том же кандидате выполнить существующие `core/src/windows-owner.test.ts` и `core/src/windows-receipts.test.ts`, включая исходную LIMIT-матрицу. Для альтернативного квалифицированного native-артефакта передать точные `PURPLEFLOW_OWNER_ARTIFACT_MANIFEST` и `PURPLEFLOW_OWNER_ARTIFACT_MANIFEST_SHA256`; они должны соответствовать текущему test/native/build source и helper path. Изменённые protected source blobs требуют собственного рассмотренного происхождения, а не подгонки старого manifest.
3. Выполнить штатные `npm run check` и `npm run build`, сохранив полный exit, raw logs, skips и идентичность native-файлов. Диагностический exit 0 не заменяет эти результаты и не отменяет исторический FAIL.
4. Проверить actual owner в установленном ACCEPT-02: допуск точной программы, реальный ручной и фоновый Python/pageImport, квитанции, LIMIT/остановку, восстановление и отсутствие повторного неизвестного эффекта. Отрицательные missing/tampered-resource контроли должны отказывать до spawn; синтетическая модельная ветвь не подменяет запуск Python.
5. На общем кандидате завершить независимое ревью изменений, финальную GUI-приёмку Terra и отдельный аудит целого ACCEPT-02 по его плану. Новый конкретный отказ сохраняется и разбирается; серия одинаковых повторных запусков не является исправлением.

Перечисленное — оставшиеся gates общего этапа, а не новые запуски, выполненные или разрешённые в этой подзадаче.

## Проверки документации

Prettier с явным пустым ignore-файлом проверил оба новых Markdown-файла (обычный `.prettierignore` исключает `*.md`); `git diff --cached --check` прошёл. `node --test scripts/personal-boundary.test.mjs`: 2 pass, 0 fail. TypeScript и production source не изменялись, отдельные typecheck/ESLint/сборка для этого документационного коммита не запускались.

## Артефакты и контрольные суммы

Все артефакты находятся вне Git, в `C:/Users/radio/.codex/evidence/accept02-owner-limit-sol`.

| Файл                                                                                                             | SHA256                                                             |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [diagnostic-manifest.json](C:/Users/radio/.codex/evidence/accept02-owner-limit-sol/diagnostic-manifest.json)     | `529DD5E3C417B7F0CA637918D97315A7754FDE83B977224BBF288DC9A0693381` |
| [native-drain-diagnostic.py](C:/Users/radio/.codex/evidence/accept02-owner-limit-sol/native-drain-diagnostic.py) | `E3581A0E817AEB3629E0F31B6A4AF1A4B84F876D6B3553DC913391B6C7AA759C` |
| [diagnostic-result.json](C:/Users/radio/.codex/evidence/accept02-owner-limit-sol/diagnostic-result.json)         | `7A29FC6015D8DF2A378E38169CB1868BC3B6191B4FFB2ADCB3FAD95CB10D8203` |
| [diagnostic.stdout.raw](C:/Users/radio/.codex/evidence/accept02-owner-limit-sol/diagnostic.stdout.raw)           | `731100740D00B72299A860B1968D7F167467ABDFB1B25433B739611F5AA74336` |
| [diagnostic.stderr.raw](C:/Users/radio/.codex/evidence/accept02-owner-limit-sol/diagnostic.stderr.raw)           | `E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855` |

Использованный helper: `C:/Users/radio/.codex/worktrees/accept-01-delivery/app/native-bin/win32-x64/ProcessOwner.exe`, SHA256 `A87E1A023D2F074FCA053722F867DE44698BD5ADBA0D6E226425BBEFA3505049`. [Исторический A87 manifest](C:/Users/radio/.codex/evidence/accept01-qualification-a9a7e0e/qualified-a87-manifest/artifact-manifest.json), SHA256 `E62BA35C1B42DB869ABCAD772FE81221FEB740D9C9584C586907D9A6147D3C0C`. Его старый candidate/path не переиздавались за текущую исходную ревизию.
