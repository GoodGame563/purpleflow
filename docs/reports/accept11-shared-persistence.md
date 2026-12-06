# ACCEPT-11 shared persistence checkpoint

This checkpoint integrates the SOURCE-reviewed 0761a9c leaves into the clean stage 06 delivery branch. It is an intermediate code checkpoint, not stage acceptance or the complete notification transport.

The existing background journal migrates schema 7 to 8 in its own transaction. Current-schema corruption remains an error. Notification delivery recovery changes an interrupted `sending` row to `unknown` without retry. Harness saves capture observation timing and trusted tool lifecycle metadata; actual row creation supplies the queue witness. An after-save projection callback cannot turn a successfully persisted run into an execution storage failure. Browser-safe public types now reference the actual leaves.

Scoped evidence on D: `accept11-shared-journal-scope.log` passed 91 existing journal controls and three integration controls; its fourth integration fixture initially omitted a required external-stage profile. The corrected four integration controls passed in `accept11-shared-hooks-green.log`. Migration/timing controls separately passed 7/7 in `accept11-shared-persistence-green.log`. All logs are under `D:/CodexTemp`. Core test and actual renderer TypeScript, scoped ESLint, Prettier and diff checks passed. No full build or external notification/model call ran.

Remaining shared work: authoritative notification projection/recovery/dispatcher, protected adapter transport, main-only notification/artifact bridge, owner navigation and GUI mounting. These are a separate integration delta and require independent SOURCE before the one combined build and GUI checks.
