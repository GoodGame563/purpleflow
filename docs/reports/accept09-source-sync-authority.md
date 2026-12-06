# ACCEPT-09: синхронный снимок Store для admission 05

Код: `d24d6d41919e41a82eb81769e6008b492bff51c8`.

Согласованный контракт — AC20 `D:/codex-evidence/accept09-production-qualification-contract.md` (SHA256 `AC20A9A81B139BFAF48FDF35FC946F2968337E81283B992253C5A99016A440DE`). Метод `JobSearchService.readJobSourceAuthority(projectId, request)` не входит в JobSearchApi/CoreApi/IPC. Один синхронный `store.read`, без await, view/provider/model callbacks и отдельного реестра.

Три request-варианта: `selection` читает актуальные source/selection без требования уже существующего proof; `qualified` дополнительно требует текущую qualification для той же полной identity и exact receipt ID; `prepared-application` находит intent и оба точных хеша, требует latest source, selected apply и соответствующую write qualification, сверяет сохранённые connection/epoch/config/digest/account/destination/operation/policy/trust. Исторический source/выбор/qualification не используется как fallback.

Возврат — замороженная закрытая структура с workspaceRevision, source record, selection, qualification и минимальными prepared refs/hashes. Тексты CV/письма, профиль, `binding.input` и полный артефакт не возвращаются. У prepared option ID отдельная семантика: это opaque производный ID приложения, он не равен raw selection.optionId. 05 пересчитывает его из current receipt и identity и сравнивает с сохранённым prepared ID. Задним числом proof pin старым артефактам не приписывается.

Это чтение текущего Store, а не самостоятельное разрешение отправки. В том же admission turn доверенный caller 05 проверяет canonical membership/access, connection/trust, независимое proof и secret pins; после secret await вызывает getter перед потреблением 04, без нового await до consume/spawn. Первый qualification signer не использует старую форму как самоудостоверение.

Проверки `job-search-source-authority.test.ts` — 3/3 PASS: один read, синхронный/frozen результат, ноль async ACL/view/host вызовов, начальный выбор без proof, exact proof, текущие версии/выбор/epoch, prepared binding hashes, закрытая проекция без синтетических private markers и различие raw/opaque IDs. Проверен отдельный переход receipt без смены identity: getter возвращает новый proof и старый prepared ID, поэтому обязательный caller compare обнаруживает несовпадение. Core source/test TypeScript, scoped ESLint/Prettier, diff-check PASS. Все данные синтетические на D:, эффектов нет. Нужен независимый SOURCE этого delta и production injection 05; реестр приёмки не изменён.
