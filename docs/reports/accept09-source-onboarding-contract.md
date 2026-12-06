# ACCEPT-09: границы подключения источников и владельца страниц

06.12.2026. Согласование исполнителей collector/05/09, не продуктовая приёмка. Код collector R2 остаётся `4bce7a8`; ревью R2 требует дополнительный commit-time proof, поэтому этот кандидат не принят. Этот отдельный документ не меняет production DTO или shared файлы. Основание: [JWS-04/05](../specs/job-search-v1-crosswalk.md), [требования владельца](../specs/job-search-workspace.md), [отчёт collector](accept09-sources-package.md).

## Согласованная проводка

05 подтвердил: production использует существующий `executeBackgroundGraphProgram` и его `BackgroundOwnedCommand`, а не отдельный collect runtime. Сейчас 02 резервирует ref/pass/page/previous, проверяет claim и gate 04 непосредственно при выдаче, сохраняет issued и результат. Следующий небольшой Sol-этап связывает именно этот владелец с registered read 05 и job collector 09:

1. Внутри владельца существующего SQLite-журнала создать retained reader, position reader и read-state guard. Наружу передаются только closures; private DB не попадает в Kernel public API или renderer. Retained list/get внедряются в существующие зависимости `JobSearchService` 09.
2. 05 даёт host-only read-port над `ProgramAdapters` и текущим stage binding/context/admission. Пакет/операция/аккаунт/права/конфигурация/ревизия берутся из доверенного Core, фильтры — из подтверждённого снимка. Не запускается второй процесс или владелец страницы.
3. До issue владелец подготавливает зарегистрированный JobPass. На границе результата выбирается ровно один generic либо job commit. Нормализованный `{items,next,coverage}` сохраняется в той же записи команды до публикации; способ additive discriminator в shared типе выбирает 05, без второго журнала.
4. Для нового чтения нужны SQL guard и exact issued-page hook существующего graph owner. Для первой записи нужен отдельный hook чистого завершённого результата: exact claim/execution/pass/page/previous, подтверждённая остановка, `cleanOwnedOutcome`, сохранённое содержимое и его digest. Неизвестный исход не публикуется. После restart доказанный положительный результат допускает commit-only recovery; существующая exact receipt допускает replay без нового чтения и без требования, чтобы завершённая команда ещё была issued.
5. Последовательность проверок на объединённом кандидате: две страницы → одна обновлённая карточка и одно сообщение; повтор → прежняя receipt/ноль дублей; restart → сохранённая позиция; отозванный/устаревший/неизвестный исход → ноль новой публикации; ручной и плановый проходы → ноль модельных/GUI-агентных/отправляющих вызовов. Это будущая интеграционная проверка, не уже полученный результат.

Hook `assertCompletedPage(context,handle,pageDigest)` и helper SHA256 canonical `{items,next,coverage}` — предложенная узкая граница R3. Его реальную привязку к сохранённому результату 02 инжектирует 05. Проверка не принимает proof от renderer и не создаёт собственную политику восстановления.

## Небольшой контракт мастера источников

09 подтвердил: текущий `proposeSource` сохраняет результат модели и не создаёт подключение или квалифицированный пакет. Нормальных source DTO пока нет; workspace содержит только общий connections state/reason и retained вакансии. Единое место будущих DTO — `core/src/model/job-search-sources.ts`; 09 включает их в прежние `getJobSearchWorkspace` / `applyJobSearchCommand` с `expectedRevision`. Ниже проект контракта следующего шага, не реализованный API:

```ts
type JobSourceOperation = 'search' | 'read-recruiter-messages' | 'read-mail' | 'apply' | 'update-resume';

type JobSourceInput = {
  id?: string;
  address: string;
  desiredOperations: JobSourceOperation[];
  existingConnectionId: string | null;
};
type JobSourceManualStep = {
  kind: 'login' | 'otp' | 'captcha' | 'configure-connection' | 'install-package' | 'unsupported';
  message: string;
};
type JobSourceOperationView = {
  operation: JobSourceOperation;
  state: 'qualified' | 'unverified' | 'unsupported' | 'needs-auth' | 'stale';
  optionId: string | null;
  reason: string;
  evidenceRefs: string[];
  authNeeded: boolean;
  manualStep: JobSourceManualStep | null;
};
type JobSourceOnboardingView = {
  source: JobSourceInput & { id: string; version: number };
  qualifiedCapabilities: JobSourceOperationView[];
  proposalKey: string | null;
};
type JobSourceCommand =
  | { kind: 'saveSource'; input: JobSourceInput }
  | { kind: 'selectSourceConnection'; source: { id: string; version: number }; optionId: string }
  | { kind: 'qualifySource'; source: { id: string; version: number }; optionId: string; operation: JobSourceOperation };
```

Canonical operation IDs согласованы с 09. Старый `messages` сохраняется только как legacy label исторического model proposal; он не выдаёт право и не выбирает произвольную read/write операцию. Различие recruiter/mail для новых предложений должно быть явным. Новый URL не означает connected, не запускает сбор и не гарантирует универсальную интеграцию.

`optionId` — выбор из текущего доверенного каталога Core, а не renderer binding или полномочие. Он разрешается заново по проекту и точной job-specific операции. 05 уже предоставляет `listProgramAdapters(projectPath): ProgramAdapterConnection[]`: public record содержит connectionId/revision/digest/configHash/accountId/destination/epoch/trusted/revoked/rights, manifest — access/capability/input/output. Wizard переиспользует этот источник и существующую форму 05, не копирует config/trust/vault/rights. Qualification не выводится из наличия URL, пакета, capability `site.read` или успешного preflight: нужны реальные scoped подтверждения конкретной операции, схемы/фильтров/пагинации/связей и привязка свидетельств к ревизии. Изменение binding инвалидирует прежний результат.

Для source workspace 09 хранит только пользовательский замысел и ссылки на существующие connection/proposal/evidence; операции и cursor остаются в 05/02. Новые поля проходят его CAS, миграцию на копии и сохранение прежних профилей/фактов/резюме/истории. Личные значения, права и авторизацию владелец задаёт внутри GUI. Manual login/OTP/CAPTCHA передают управление защищённому существующему host пути; значения и секретные reference IDs не попадают в source DTO или модель. Если конкретный путь пока отсутствует, состояние остаётся needs-auth/unsupported с ручным шагом.

## Минимальный следующий объём

- **Sol 05:** после freeze/review leaf подключить единственный owner 02, private readers/guards и registered read-port, сохранить остановку/unknown/recovery. Своим мини-планом зафиксировать shared discriminator и proof hook; не смешивать generic и job публикации. Проверить перечисленный совместный программный сценарий.
- **Sol 09:** отдельным этапом добавить source DTO/команды/хранение по согласованному контракту, выбор существующего qualified подключения, per-operation ограничения, состояние ручной авторизации и ссылки на qualification evidence. Общие broker/API/IPC изменения объединяет 05. Отсутствующий пакет ведёт в текущий `proposeSource`; нынешний текстовый результат ещё не является исполняемым пакетом. Для полного JWS-04 потребуется обычное поручение существующему PurpleFlow на подготовку пакета, его проверка/inspect/install/trust через 05 и последующая qualification. До этого JWS-04 остаётся открытым, а кнопка не имитирует connected.
- **Luna позже:** отдельный `SourceOnboarding.tsx` с готовыми props и callbacks на эти команды. Никаких собственных вызовов адаптера, сетевых запросов, секретных полей или второго generic form. Основной экран и источник данных подключает 09 Sol после стабилизации контракта.

Согласованы принципы и существующие точки интеграции; точные новые shared DTO и реализация ждут мини-плана 05 и отдельного исполнительского этапа. Чтение живых аккаунтов/авторизация/отправки не запускались. Этот документ не принимает JWS-04/05 или ACCEPT-09 и не отменяет независимые проверки, Terra и финальный аудит.
