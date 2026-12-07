# Host-only control probe association

Base: `0af65156a7820f3869ad3315d1a00eaff7d9e294`. This is the bounded association required by contract `20B715DFBA1F06BCE37E1CF6786D9B4F483E1199DCE10317CDAB488F2F84E5F9`, before production host composition. It does not qualify an account or execute the external control fixture.

The existing AdapterJournal can atomically retain a closed `controlProbe` association when the host creates a new owner write. Source/version, selected option and full trusted pins hash are immutable; an existing generic operation cannot gain the association. The public row never includes it. The separate private WRITE-proof projection exposes it only to the host correlator.

The existing job-target port gains a synchronous entry check before intent lookup and again after connection resolution. The private control-submit method requires that capability, owner context and a non-null qualified target. Normal raw submit uses the same check without an association, so a host can refuse both reservation of a probe intent and adoption of an existing probe. Reopen requires the exact original association. Final dispatch repeats the same entry validation through the existing job-target check before consent/native issue. There is no new permission policy or public API.

Validation: 42/42 service and ledger controls passed, including Ask, restart, raw-entry refusal before/after creation, no retrofitting, immutable pins, unavailable target and late authority loss with zero executes/unused consent. TypeScript, scoped ESLint, Prettier and diff checks passed. Evidence: `D:/CodexTemp/accept09-control-probe-association-green.log`. Initial invocation used an incorrect loader-relative path; a later negative fixture initially collided with an unrelated pending input before reaching the intended target check. Both traces remain alongside the green result; no assertions were weakened.

Production fixture pins, independent recipient ACK, explicit GUI qualification action and ApplicationPort composition remain separate work. The native WRITE-ref prerequisite `01fecee` has its own pending independent review; this report is author evidence, not SOURCE or final acceptance.
