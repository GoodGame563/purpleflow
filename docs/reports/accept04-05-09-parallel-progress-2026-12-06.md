# Параллельная поставка 04, 05 и 09

06.12.2026. Основание — [D-22](../specs/decisions.md#d-22-параллельная-работа-04-05-и-09). Реестр сохраняет **50/180 accepted, 3/19 закрытых этапов**. Следующие результаты не являются закрытием этапов.

| Поток | Проверенный результат | Следующий результат |
| --- | --- | --- |
| 04 | Product source `bd3a9ce` получил SOURCE PASS; сборки готовы. Составные автоматические проверки на тестовой ревизии `1032e8f` описаны [отдельно](accept04-automatic-qualification.md), исходный stock FAIL сохранён. Terra через GUI собрала пять связей, создала четыре документа и проверила preview приоритета. Владелец сохранил граф; запуск остановился на точном вопросе до любых эффектов. | После принудительного рестарта тот же вопрос сохранён, но stale V2 lock от оборванного polling привёл к карантину и disabled answer. GUI recovery FAIL сохранён; Sol исправляет узкий zero-issued pending путь без ослабления issued/unknown quarantine. Независимая подготовка агентного сценария продолжается, итоговый аудит ещё не запускался. |
| 05 | R3 на `6b0f354` получил SOURCE PASS: все шесть R1 и три R2 закрыты. Остановка второго этапа сохраняет первый succeeded, preflight-stop не выдаёт execute, неизвестный исход после execute блокирует повтор. Root объединил этот срез в `ec00ee1`; продуктовое дерево совпадает с проверенным срезом. | Отдельная защищённая привязка секретов на существующем Electron safeStorage и общая интеграция с 09. Новая feature не входит в SOURCE PASS `6b0f354`. Затем GUI и отдельный итоговый аудит. |
| 09: рабочее пространство | R4 на `6543201` получил SOURCE PASS первого workspace/cache блока: сохранены квитанции при сбое чтения, черновики, точный diff и подтверждение конкретной формулировки в обоих порядках конкурентного редактирования. 64 независимые комбинации подтверждений прошли. | Интеграция двух методов API через 05, анализ и подключение retained-вакансий. Это ещё не GUI и не приёмка всех JWS-01–08. |
| 09: программный сбор | Выделен отдельный Sol, ветка `codex/accept09-sources-sol`, база Root `0be087b`; стабильные DTO `2a1f599`. Контракт подготовлен Astra. | Одна страница через существующий SitePageWriter и job-проход, точные допущенные версии вакансий, повтор/курсор/дедупликация без модели. Сквозная интеграция с 02 принадлежит 05. |

05 единолично объединяет CoreApi, Orchestrator/Kernel, IPC, Harness и навигацию. Модули 09 используют внедряемые порты. Рабочие копии и временные файлы находятся на D:, уже проверенная копия 04 заморожена на время GUI. Изменения пользовательского профиля, опыта, заметок, документов и истории не допускают потери данных при обновлении.

## Независимые свидетельства

- 05 R1: [source-review.md](D:/codex-evidence/accept05-source-95a70d8/source-review.md), SHA256 `9875A0CA0AA8265D6A47DBE26437C8387539ADD62E4C61A21088FDED5FD69236`.
- 05 R2: [source-review.md](D:/codex-evidence/accept05-source-2ad3587/source-review.md), SHA256 `56ED5177B13D599EC88066BF4AAF12D81E3900E54115A45BF588F86C2C4A8C8A`.
- 05 R3 PASS: [source-review.md](D:/codex-evidence/accept05-source-6b0f354/source-review.md), SHA256 `3406F0C9054FBBA1C33D3491DEAC2DD8E7AAFA8529F9958229C0736C129AD528`.
- 09 R2: [source-review.md](D:/codex-evidence/accept09-source-f566d6e/source-review.md), SHA256 `87eb4794fed4a712d5254fe54e6091e22f69ad543b38e47ab12f867f2ee2cbbe`.
- 09 R3 FAIL: [source-review.md](D:/codex-evidence/accept09-source-f4ce762/source-review.md), SHA256 `a323c3b74a8779e43aef857fe6bea6ee42ec43163324a5bec0ead98d9cabf4fd`.
- 09 R4 PASS: [source-review.md](D:/codex-evidence/accept09-source-6543201/source-review.md), SHA256 `f3eb561a4cac474e6c4cdbf5513ddbc7c42eb082c2f669c06906fd70068ef9c7`.
- 04 GUI, промежуточный индекс: [index.json](D:/CodexAcceptance/h4-0933ace8/terra-evidence/index.json), SHA256 `4f5a97ccbb701461dc82702af56a2693b19ad6442eb47d1aa14daed04be944f0`. Это ещё не итоговая приёмка.
- [Контракт программного сбора](D:/codex-evidence/accept09-collection-decomposition.md), SHA256 `FA9DA790FB2FFE187BED2637AE08DCE2892CB75E35F3B9BC2A45931D21B94181`.
- [Контракт защищённых ссылок](D:/codex-evidence/accept05-secret-binding-contract.md), SHA256 `DC47CAD3F9AFC046AAD96907006087907EEC532C2D736F02ECE089728A421D6F`.
- 04 recovery FAIL: [скриншот карантина](D:/CodexAcceptance/h4-0933ace8/terra-evidence/graph-restart-quarantine.png), SHA256 `b30b68d524b117b2caa5d949e086f02ed53166359f0cb256ebd5eefe1ecd004b`; [блокировка ответа](D:/CodexAcceptance/h4-0933ace8/terra-evidence/graph-restart-disabled-answer.png), SHA256 `005ce632a108f97870ce5dc5d1fae7dc2d111d641a4d98f9eaaf691c9a099e00`. Root сохранил точные run/question и ноль эффектов в [checkpoint](D:/CodexAcceptance/h4-0933ace8/checkpoints/waiting-before-restart/receipt.json); [остановка только тестовых процессов](D:/CodexAcceptance/h4-0933ace8/restart-stop-receipt.json) подтвердила отсутствие выживших владельцев.

Живые hh.ru, сообщения рекрутеров и почта требуют настроенного владельцем подключения и разрешённого чтения. Отправка реальных откликов разработкой не разрешена. Программные локальные пробы, GUI и живой источник учитываются отдельно. Итоговый общий прогон относится к объединённому кандидату, а не к сумме успешных веток.
