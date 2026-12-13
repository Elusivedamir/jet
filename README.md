# Jetson Messenger

Jetson Messenger is being developed from the approved product baseline. The owner selected Node.js + TypeScript as the primary backend direction; detailed architecture and security decisions remain evidence-gated. The **original business-plan PDF is the canonical product source** and must be preserved without edits.

## Canonical product source

- [Original business plan (PDF)](2_5197266343509931487_261123_112332.pdf) — authoritative source for product, business model, features, commercial assumptions and roadmap.
- [Verified business-plan baseline](docs/product/BUSINESS_PLAN_BASELINE.md) — structured from the complete 15-section, seven-page text supplied by the owner.
- [Product requirements and acceptance framework](docs/product/PRODUCT_REQUIREMENTS_AND_ACCEPTANCE.md) — staged requirements and release gates.
- [User journeys](docs/product/USER_JOURNEYS.md) — personal user, business owner and recipient flows.
- [Master prompt](docs/governance/MASTER_PROMPT.md)
- [Installed agent skills and provenance](docs/governance/AGENT_SKILLS.md)
- [Loop Code Review skill](.agents/skills/loop-code-review/SKILL.md) — iterative independent code-review workflow
- [Branch strategy](docs/governance/BRANCHING_STRATEGY.md)
- [Repository and branch inventory](docs/governance/REPOSITORY_INVENTORY.md)
- [Repository landscape research method and progress](docs/research/REPOSITORY_LANDSCAPE_METHOD.md)
- [Jetson-specific repository evaluation criteria](docs/research/JETSON_REPOSITORY_EVALUATION_CRITERIA.md)
- [Architecture synthesis and decision log](docs/research/JETSON_ARCHITECTURE_SYNTHESIS.md)
- [Stack candidate screen and PoC gate](docs/research/STACK_CANDIDATE_SCREEN_AND_POC_GATE_2026-11-27.md)
- [Agent task 05 — comparable server-stack PoC](docs/agent/tasks/AGENT_TASK_05_STACK_POC.md)
- [Go durable-message core PoC report](docs/research/GO_DURABLE_MESSAGE_POC_REPORT_2026-11-27.md)
- [Three-stack delivery PoC status and preliminary benchmark](docs/research/POLYGLOT_MESSAGE_POC_STATUS_2026-11-27.md)
- [Agent task 01 — message reliability](docs/agent/tasks/AGENT_TASK_01_MESSAGE_RELIABILITY.md)
- [Agent task 02 — CRM and campaigns](docs/agent/tasks/AGENT_TASK_02_CRM_CAMPAIGNS.md)
- [Agent task 03 — security, licenses and operations](docs/agent/tasks/AGENT_TASK_03_SECURITY_LICENSES_OPERATIONS.md)
- [Business-offer consent, dispatch and recipient visibility invariants](docs/architecture/BUSINESS_OFFER_CONSENT_AND_DELIVERY.md)
- [Node durable-message PoC and SSE connection controls](poc/node-server/README.md)
- [Production readiness and release gates — current status NO-GO](docs/architecture/PRODUCTION_READINESS.md)
- [Campaign dispatch queue design draft — not implemented](docs/architecture/CAMPAIGN_DISPATCH_DRAFT.md)
- [Consolidated discovery index — 1,185 candidates](docs/research/CONSOLIDATED_DISCOVERY_INDEX.md)
- [Initial README screening](docs/research/INITIAL_README_SCREENING.md)
- [Deep-dive backend comparison](docs/research/DEEP_DIVE_BACKEND_COMPARISON_01.md)
- [Deep-dive message delivery and persistence](docs/research/DEEP_DIVE_MESSAGE_DELIVERY_02.md)
- [Candidate scorecard template](docs/research/CANDIDATE_SCORECARD_TEMPLATE.md)
- [High-star projects and independent ratings](docs/research/POPULARITY_AND_RATINGS_TRACK.md)
- [Deep dive 03 — popular messaging platforms](docs/research/DEEP_DIVE_POPULAR_PRODUCTS_03.md)
- [Provisional visual direction](docs/design/VISUAL_DIRECTION_WORKING.md)

## Developer tooling

- [OpenCommit: local IDE commit-message hook and GitHub Action safety policy](docs/governance/OPENCOMMIT.md)

## Current status

**Implementation and verification.** The owner-approved primary backend direction remains Node.js + TypeScript (ADR-0003). Latest Node CI on commit `b7d9b589aeb3fbeeb0662b2712a9290d2ee62dab` passed [run #47158084294](https://github.com/Elusivedamir/jet/actions/runs/47158084294), including 65/65 PostgreSQL-backed tests, direct server build, production test-identity guard, all three hard crash/restart cases, shared v1 contract, benchmark, npm audit/license inventory and Trivy. Evidence artifact: [15753780510](https://github.com/Elusivedamir/jet/actions/runs/47158084294/artifacts/15753780510). Node now uses shared PostgreSQL expiring leases plus an in-process guard for SSE connection admission; slow-reader and actual multi-process HTTP/SSE tests remain open. Go passed its full workflow on the same commit: [run #47158084417](https://github.com/Elusivedamir/jet/actions/runs/47158084417). Kotlin's compilation, PostgreSQL integration, crash/restart, shared contract and Trivy all passed, but [run #47158084359](https://github.com/Elusivedamir/jet/actions/runs/47158084359) remains non-green at the conservative license gate: one component, `jakarta.annotation-api:2.1.1`, requires legal/product review. The license gate remains fail-closed. Campaign queue design is a draft only; no public send endpoint exists. This remains a research PoC, not production-ready. Production authentication/session lifecycle, full authorization, trusted-proxy deployment rules, slow-reader SSE tests, versioned migrations, backup/restore, sustained-load evidence, client implementation and legal approvals remain open. Detailed UI remains iterative.

Research up to 1,000 relevant public repositories in transparent tiers. No repository is adopted wholesale. Existing projects are learning sources only; choices require evidence and comparison against the business plan.

## Non-negotiable governance

The original business-plan PDF takes precedence over summaries, technical proposals, old prompts, previous implementations and assistant assumptions. If any discrepancy appears, record it and correct subordinate documents; do not silently alter the PDF or reinterpret its requirements.

Product scope, commercial model, user promises, release boundaries and roadmap may not be changed without explicit owner approval. Technical discovery must not silently change them.

Historical JuggleIM experiments, LansetSpBot reviews and earlier architecture proposals remain research evidence only, not mandatory foundations or production dependencies. Historical branches and commits are preserved.

Work on focused branches, never directly on `main`. No merge, deployment or release without explicit owner approval.

## Historical Android/JuggleIM experiment

- [Android/JuggleIM PoC](android/poc/README.md) — isolated research experiment only; it is not the selected production messaging stack. The Android build/unit-test checks passed on the source PR, but the two-client server-backed E2E exchange remains unverified.

## Security research and review skills

- [Trail of Bits review skills](.agents/skills/trail-of-bits/) — vendored skill entrypoints with the upstream CC BY-SA license; helper tooling is not included.
- [Security and quality gate baseline](docs/security/CONTINUOUS_SECURITY_GATES.md) — proposed controls; not yet active CI gates on main.
- [OWASP ASVS 5.0.0 checklist](docs/security/OWASP_ASVS_5.0.0_CHECKLIST.md) — internal tracking checklist, not a compliance certification.
- [Outbox worker capacity findings](docs/research/OUTBOX_WORKER_CAPACITY_FINDINGS_2026-11-27.md) — experimental measurements, not a production SLO.

## Product and persistence research

- [Business Offers, Interest Graph and Mutuality](docs/product/BUSINESS_OFFERS_INTERESTS_MUTUALITY.md) — owner-approved product direction; detailed policy and implementation remain open.
- [PostgreSQL adapter experiment](tests/postgres_adapter/README.md) — Python persistence research only, not the selected production backend.
- [Persistence comparison plan](docs/testing/PERSISTENCE_ADAPTER_COMPARISON_PLAN.md) and [PostgreSQL pool comparison](docs/testing/POSTGRES_POOL_COMPARISON.md) — historical experimental evidence, not production capacity claims.
- [Adapter contract and outbox dispatch contract](docs/testing/ADAPTER_CONFORMANCE_HARNESS.md) — implementation-neutral test contracts.
- [Repository audit snapshot](docs/audit/REPOSITORY_AUDIT_2026-11-27.md) — historical inventory; current README and ADRs take precedence.

## Architecture direction history

- [Greenfield architecture proposal](docs/architecture/GREENFIELD_ARCHITECTURE.md) — historical first-party backend design; its Go proposal is superseded by the current Node.js/TypeScript ADR.
- [Architecture reset addendum](docs/governance/ARCHITECTURE_RESET_ADDENDUM.md) — owner-approved first-party backend direction and JuggleIM research-only boundary.
- [Persistence and outbox adapter comparison](docs/research/PERSISTENCE_ADAPTER_COMPARISON.md) — dated experimental matrix; not a production database decision.
