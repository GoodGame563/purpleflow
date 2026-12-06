# ACCEPT-09 · узкий контракт подготовленного отклика

06.12.2026. Предложение следующего leaf-пакета, ещё не реализованный API и не приёмка. Основа анализа `ffcda4a` и docs-end `8b2ff54`, независимо проверенные отдельно. Прочитан source-onboarding контракт `b447cafa:docs/reports/accept09-source-onboarding-contract.md`: источник хранит пользовательский замысел и ссылки, 05 владеет подключениями/политикой/vault/журналом, 02 — расписанием и страницами. Новые runtime, журнал отправок или универсальная форма подключения не создаются.

## Публичный ввод и данные

Два метода workspace сохраняются. Новые `JobCommand` принимают только сохранённые ссылки и ожидаемую revision:

```ts
type JobApplicationCommand =
  | {
      kind: 'prepareApplication';
      source: JobVersionRef;
      optionId: string;
      vacancy: JobVacancyRef;
      resume: JobVersionRef;
      letter: JobVersionRef | null;
      resumeTemplate: JobVersionRef | null;
    }
  | { kind: 'submitApplication'; applicationId: string }
  | { kind: 'reconcileApplication'; applicationId: string }
  | { kind: 'decideApplication'; applicationId: string; operationSeq: number; approve: boolean };
// Внешняя оболочка каждой команды содержит expectedRevision.
```

`source` — ссылка на единый source workspace из `model/job-search-sources.ts`; `optionId` разрешается доверенным Core как конкретная квалифицированная job-операция apply. Наличие произвольной write operation не даёт apply. Отсутствие источника/qualification/mapping видно как unavailable, без подстановки программы. DTO источника и generic config/trust/vault/rights 05 не копируются в новую схему.

Подготовленный артефакт живёт в существующем JobSearchStore: UUID, createdAt, source/option, точная вакансия, CV/letter/template refs и hashes, secret-free AdapterBinding и его digest, канонический targetKey, account/destination, connection revision, policyEpoch/trustEpoch и стабильный intent. UUID артефакта становится intent один раз. После подготовки запись неизменяема. У неё нет собственного dispatch/unknown/sent state: судьба отправки и consent остаются только у 05. Обновление опыта/профиля/CV не переписывает артефакт или отправленные версии.

Перед bind Core проверяет доступ к проекту, принадлежность ссылок, точные версии и готовность текстов/фактов. Материалы формируются программно через тот же проверяемый экспорт: при выборе схемы площадки binder получает только отображённые поля, а не исключённые разделы полного документа. Отсутствующее обязательное поле блокирует подготовку. Хеш исходной версии используется для целостности, хеш фактического AdapterBinding — для exact outgoing input.

## Host-only порт для согласования с 05

```ts
interface JobApplicationOption {
  id: string;
  source: JobVersionRef;
  title: string;
  connectionId: string;
  connectionRevision: string;
  connectionEpoch: number;
  configHash: string;
  packageDigest: string;
  operation: string;
  accountId: string;
  destination: string;
  policyEpoch: number;
  trustEpoch: number;
  mode: AdapterMode; // Текущая проекция 05, не собственная политика 09.
}
type JobApplicationMaterial = {
  reference: JobVersionRef;
  documentHash: string;
  representation: { format: 'markdown'; text: string } | { format: 'fields'; fields: Record<string, string> };
};
interface JobPreparedApplication {
  id: string;
  intent: string; // Равен id, однажды сохранённому до handoff.
  createdAt: string;
  option: JobApplicationOption;
  vacancy: JobAnalysisVacancy;
  resume: JobApplicationMaterial;
  letter: JobApplicationMaterial | null;
  resumeTemplate: { reference: JobVersionRef; hash: string } | null;
  binding: AdapterBinding;
  bindingHash: string;
  targetKey: string;
}
interface JobApplicationPort {
  listOptions(projectId: string): Promise<JobApplicationOption[]>; // Только сохранённая квалификация/metadata.
  bind(
    projectId: string,
    selected: {
      source: JobVersionRef;
      optionId: string;
      vacancy: JobAnalysisVacancy;
      resume: JobApplicationMaterial;
      letter: JobApplicationMaterial | null;
    },
  ): Promise<{ option: JobApplicationOption; binding: AdapterBinding; targetKey: string }>;
  submit(projectId: string, prepared: JobPreparedApplication): Promise<AdapterOperationRow>;
  listOperations(projectId: string, intents: string[]): Promise<AdapterOperationRow[]>;
  act(projectId: string, key: string, seq: number, action: 'approve' | 'deny' | 'reconcile'): Promise<AdapterOperationRow>;
}
```

Этот порт создаёт 05 в доверенном Core. Его аргументы не являются IPC: renderer не передаёт binding/input/context, адрес получателя, account identity, права или epochs. `bind` заново разрешает source/option/qualification и фиксирует проверенную идентичность; mapping не вызывает модель и ничего не отправляет. `submit` проверяет текущие поколения/отзывы перед передачей прежнего AdapterCall в существующий журнал. AdapterContext создаётся host, секреты получает существующий vault/utilityProcess 05. При невозможности подтвердить epoch/identity операция недоступна.

До handoff подготовленный артефакт атомарно сохраняется с историей через прежний CAS. Внешний submit не помещается внутрь транзакции workspace. После него результат читается из 05 по исходному intent, поэтому сбой между возвратом 05 и UI refresh не теряет связь и не создаёт новый ключ. Ask/Automatic/Forbidden вычисляет только 05; GUI показывает текущий режим, точное содержание, account/destination, версии и причину. Права меняются в существующем интерфейсе подключений Harness.

## Неизвестный исход и общая зависимость

Для одного канонического provider/account/vacancy другой CV, policy revision, connection alias или проект не должны обходить unknown. `targetKey` обязан происходить из квалифицированного provider resolver, а не из URL/свободной метки аккаунта renderer. 09 сопоставляет подготовленные артефакты и фактические строки журнала 05; перед новой выдачей требует status/reconciliation исходного действия. При недоступном чтении исход остаётся неизвестным и отправка блокируется. Обычная «не найдено» не считается absence.

Нужна быстрая сверка с 05: generic fingerprint всего input может различаться при смене CV, поэтому его нельзя выдать за domain-wide guard. Конкретную точку cross-project/alias проверки и чтения старого intent при отзыве согласовать до реализации submit. 09 не будет хранить параллельный журнал, угадывать внешний результат или автоматически повторять write. Даже после доказанного absence ручной повтор возможен только через существующий проверенный retry 05; первая поставка 09 может оставить лишь сверку.

## Проверки и владение

Новые собственные файлы 09: `model/job-search-applications.ts`, `services/job-search-applications.ts`, `job-search-applications.test.ts`, `screens/job-search/Applications.tsx`. 09 расширяет свои workspace DTO/store/validation/commands с проверенной copy-migration; общие CoreApi/Kernel/IPC/Harness/nav меняет только 05. Source-onboarding DTO остаются у соседнего Sol, qualified option и операция apply не дублируют их сущность.

На локальном зарегистрированном стенде: preparation сохраняет точные refs/hash/intent; Forbidden и Ask дают ноль effect до решения; одобрение связывается с exact operation seq; Automatic остаётся в выданной области; новые profile/CV versions не меняют подготовленное; timeout/restart сохраняет тот же intent, read-only reconcile находит внешнюю receipt, второй execute отсутствует; смена account/policy блокирует старую выдачу; другой CV/alias не обходит unknown; недоступный status не превращается в успех. Схема старого профиля проверяется на копии с backup/restore. Реальные аккаунты, отклики, письма и входы в разработке запрещены.

Контракт требует подтверждения узкой точки injection и domain guard от 05. После согласования — реализация, scoped проверки и отдельное source review; Terra и финальный аудит только на целом 09. Документ не переводит ACCEPT/JWS в accepted.

## Согласование с 05, 06.12.2026

05 подтвердил injection `JobSearchDependencies.applications: JobApplicationPort`, создаваемый в trusted Orchestrator поверх ProgramAdapters. Leaf 09 может реализовываться с этим портом и закрытым отсутствием портов. Два CoreApi метода сохраняются; общий код меняет только 05.

05 берёт малое расширение существующего журнала: private `domainTargetKey` от квалифицированного provider/account/vacancy resolver сохраняется в AdapterJournalRecord. Begin и последний pre-spawn guard сравнивают ключ по всем profile rows, включая другие проекты и aliases; unresolved write не обходится новым CV или intent. Это не второй журнал. При недоказанной identity/resolver option остаётся unavailable. Legacy unresolved rows без нового ключа нельзя молча считать отсутствующими: невозможность доказать их target закрывает выдачу до сверки/qualification.

Option дополнительно фиксирует общий connectionEpoch, configHash, packageDigest и operation, поскольку смена config/secret binding может не менять package revision или конкретный mode. Binder и submit сверяют точный snapshot вместе с policyEpoch/trustEpoch; секреты и их reference IDs в DTO не входят. Сам qualification/provider mapping ещё должен быть подключён и проверен: leaf-тесты не подменяют общей проверки guard 05 на объединённом кандидате.
