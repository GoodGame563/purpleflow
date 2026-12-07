# Generated source-read default rule policy

**SOURCE pending.** Product `69045f11b9086313bb5732ab13511c055a009907`, branch `codex/accept09-rule-version-fix`, base Root `f986faa9`. Only the existing draft generator and its focused test change. No matcher, schema, immutable guard, receipt format, qualification authority or public API change.

The actual qa1 setup showed search passing and recruiter import stopping before adapter issue with `Rule version is immutable`. Its saved STOP SHA256 remains `E7BF85CE2E75216B884EF65B6D6E9E99A202DA91736B010071F8240F60F2BBFB`; no change was made to that profile or operator. Root separately terminated its verified owned launcher tree, recorded forced cleanup/exit1 and observed PID reuse; that is not a graceful terminal receipt or permission to replay. This fix does not release its held claim or authorize another setup/turn.

The old builder reused project-wide version `job-source-control-v1` while changing the rules from vacancy/open to recruiter-message/incoming or mail/incoming. The existing journal correctly rejects that substitution. Giving incomplete per-kind sets distinct versions avoids the exception but makes earlier kinds lose classification when the latest project-wide head advances. That behavior was reproduced before selecting the final change.

Each new supported read draft now includes the same complete default policy with three unique IDs: vacancy/open/new, recruiter-message/incoming/new and mail/incoming/new. Version `job-source-control-v1:<SHA256>` uses existing canonical `hashJobValue` over the exact rules. Identical rules reuse a version independently of source, public query or display metadata. Future changed content produces a different key. Rules are fresh per draft; qualification pins, scope and adapter binding remain exact copies under their existing authority checks. Rule content grants no additional source/account/operation access.

No historical row is rewritten. Legacy `job-source-control-v1` stays valid historical data. Existing snapshots still carry their original versions and receipts. No migration masks the immutable guard, and the latest-head/global matcher are unchanged; their new head now contains the complete default policy.

## Verification

The new sequential control uses actual `SqliteBackgroundJournal` and its open/commit page writer, not a fake rules map. It seeds the real legacy vacancy-only v1 rule row, generates search → recruiter → mail drafts in one project, commits their pages, replays the exact first page, closes/reopens the journal and compares saved rules, records and both receipt tables. The retained reader returns all three kinds. Queue decisions after mail/reopen retain new/open or new/incoming classification for all three kinds and share one rule version. A different payload under that same version still throws `Rule version is immutable`. This is a local writer/reader test with synthetic trusted inputs, not Native execution or qualification of a live provider.

| Evidence under `D:/codex-evidence/` | Result | SHA256 |
| --- | --- | --- |
| `accept09-rule-version-red.tap` | Original constant-version collision RED1/1 | `735AC975BE27F296827BA55431FB9486A65CC3028E930CB62D9B340ECE9FAA56` |
| `accept09-rule-classification-red.tap` | Incomplete per-kind policy loses vacancy status after mail, RED1/1 | `8F1AB887C9AFAF96458967649480E857B4488F3A4E5A2F0EC2FD23ABC91E783B` |
| `accept09-rule-classification-green.tap` | Complete shared policy GREEN1/1 | `83DCF91D75CF72AEDE317B939A9ABB45345C18830DC890A3554E2B7AB81D210B` |
| `accept09-rule-policy-scoped.tap` | Draft/closed public read/descriptor/source authority and agent admission 34/34 | `C049588C8EA8DCCE1E47893EA05BF2D3DE38933CEC01F84636EF4CE7C0ECC3C4` |
| `accept09-rule-policy-reader.tap` | Existing actual retained-host exact opaque rule-version controls 3/3 | `9E45D15A31B712C795CD376EE3C1790BFE5883D5A6B03C1AD44C6FEC4453BD3B` |

The temporary per-kind candidate was never committed or SOURCE-qualified; its WIP patch is retained outside Git at `D:/codex-evidence/accept09-rule-version-per-kind-wip.diff`. Its initial positive checks are not relabeled as final policy evidence. Both final Core type projects, changed-area ESLint, Prettier and diff checks pass. No full build, SDK, Native helper, model or actual app profile was invoked. Registry counts and acceptance status are unchanged. Independent SOURCE is the remaining gate.
