# Jetson continuous security and quality gates

**Status:** proposed security and quality gate baseline; the blocking workflows are not yet enabled on main. Exact-head CI evidence is recorded below; results are commit-scoped.

## Purpose

Run repeatable, evidence-producing checks on every pull request. These checks complement—not replace—unit/integration tests, threat modeling, manual review, and product acceptance. They do not certify Jetson as secure or production-ready.

## Integrated tools and pinned sources

| Tool | Purpose | Integration / version | Evidence boundary |
|---|---|---|---|
| Trail of Bits skills | Security-focused differential review, post-patch validation, spec-to-code compliance, supply-chain risk review | Exact skill files vendored from `trailofbits/skills` commit `149d7b21f4067765b82e67029730b42d228ef4b4`; CC BY-SA 4.0 | Agent workflow support varies by runtime; no independent sub-agent is implied |
| OWASP ASVS | Security verification requirements | Stable ASVS 5.0.0; checklist in this repository | Human/agent evidence checklist, not an automated ASVS certification |
| Semgrep | Static application security analysis | CLI `1.187.0`, registry config `p/security-audit` | Rule coverage depends on language support and configuration |
| Gitleaks | Secret detection in repository history | OCI image pinned by digest: `ghcr.io/gitleaks/gitleaks@sha256:b109bc5f8f76a38196a3e413704fc5b9e3c32360bce4e4b603bd6f45b3721dbb` (linux/amd64) | Finding-free scan does not prove that no secret was ever exposed elsewhere |
| zizmor | GitHub Actions / CI workflow security | `zizmorcore/zizmor-action@53290badfa369cb0bf7ad16342cb62c2fa47ac7b` (action v0.8.0), zizmor CLI `v1.30.1` | Audits workflow configuration, not application code |
| CodeQL | Data-flow and semantic source analysis | `github/codeql-action` pinned to `776237d428f23fefc3d9e0fe1962921cbcd53e17` | Build and language extraction coverage must be checked in each run |
| OpenSSF Scorecard | Repository supply-chain posture | `.github/workflows/scorecard.yml`; action pinned to `df56f2da613afd0cc697279be0dc6885df9bce34`; publication disabled | Runs on pushes to `main` and weekly schedule; no OIDC write permission or external publication |
| Renovate | Dependency update automation | Conservative root `renovate.json`; automerge disabled | No dependency PRs until the owner installs/authorizes the Renovate GitHub App |

The old `semgrep/semgrep-action` repository is archived/deprecated and MUST NOT be used. The native Semgrep CLI is used instead.

## CI triggers and permissions

The continuous security workflow runs on pull requests, pushes to its dedicated governance branch, weekly schedule and manual dispatch. The Scorecard workflow runs on pushes to `main` and weekly schedule. Scorecard's upstream documentation describes push/schedule as supported stable triggers and labels pull-request/workflow-dispatch triggers experimental; the repository uses the supported default-branch and schedule triggers.

Repository permissions are read-only by default. CodeQL receives `security-events: write` only in its dedicated job to publish code-scanning results. The zizmor job does not upload to GitHub Advanced Security and does not request write permissions. Scorecard result publication is disabled, so it does not request `id-token: write`.

All third-party GitHub Actions are pinned to full commit SHAs. Tool versions and container digests are recorded above. Update pins only after reviewing upstream releases, provenance, licenses, permissions and behavior.

## Required review sequence

### Every implementation PR
1. Define acceptance criteria and affected trust boundaries.
2. Run the existing build, unit, integration, contract, concurrency, migration and regression tests applicable to the change.
3. Run Semgrep, Gitleaks, zizmor and CodeQL workflows.
4. Review the diff with Loop Code Review.
5. For security-sensitive or externally visible changes, run Trail of Bits differential review and the applicable ASVS checklist areas.
6. After a security fix, run post-patch validation and regression tests against sibling paths and variants.
7. Compare implementation with approved product requirements and API/data contracts using spec-to-code compliance.
8. Record findings, severity, evidence, owner, disposition and follow-up. Rerun affected checks after fixes.

### Before a release
- Complete the relevant ASVS 5.0.0 checklist and retain evidence.
- Review threat model, authorization matrix, session/device lifecycle, privacy/data retention, cryptographic design, abuse controls and account recovery.
- Review SBOM, dependency advisories, licenses, provenance and reproducibility.
- Run backup/restore, crash/restart, load, soak and end-to-end tests for the release candidate.
- Record unresolved findings and explicitly accept any residual risk. No automated green check alone authorizes release.

## Fail-closed evidence states

Every check must be reported as one of:
- `PASS`: the check ran on the exact commit and produced usable evidence with no blocking findings.
- `FAIL`: the check ran and found a blocking issue or failed its required assertion.
- `NOT RUN`: the check did not execute, was skipped, was unavailable, or could not produce evidence.
- `NOT APPLICABLE`: a documented reason establishes that the check does not apply to the change.

Never convert `NOT RUN`, `SKIPPED`, parser/build failure, incomplete language extraction, or unavailable service into `PASS`. A successful workflow is not proof that all code paths are secure. A scan with zero findings is bounded by the tool's coverage and configuration.

## Finding handling

- Do not silently suppress or downgrade findings.
- False-positive dispositions require a reproducible explanation, location, rule ID and reviewer.
- Secrets require immediate credential revocation/rotation and incident handling; deleting a line is not sufficient.
- A vulnerability fix must include a regression test where practical and post-patch variant analysis.
- Do not auto-merge dependency updates or security fixes.
- Do not add tokens, third-party SaaS services, paid plans or broader permissions without owner approval.
- Never paste secrets into chat or commit them to the repository.

## OWASP ASVS checklist usage

Use `docs/security/OWASP_ASVS_5.0.0_CHECKLIST.md` as a Jetson-specific evidence tracker. Select requirements based on the implemented feature and its risk. The checklist is deliberately not a claim that every ASVS requirement applies to every PoC. Record exact ASVS requirement IDs and evidence before marking an item verified.

## External activation boundaries

### Renovate
A conservative root `renovate.json` is committed with dependency dashboard, PR limits, major-update labels and automerge disabled. The GitHub App is not installed or authorized by this change; no Renovate PRs are claimed. Owner installation/authorization is required to activate it.

### OpenSSF Scorecard
Configured in `.github/workflows/scorecard.yml` using a pinned upstream commit. It runs only on pushes to `main` and weekly schedule. Result publication is disabled, so no OIDC write permission or external publication is requested. The first execution is not yet verified.

## Source references

- Trail of Bits skills: https://github.com/trailofbits/skills/tree/149d7b21f4067765b82e67029730b42d228ef4b4
- OWASP ASVS 5.0.0 stable release: https://github.com/OWASP/ASVS/releases/tag/v5.0.0_release
- Semgrep CLI releases: https://github.com/semgrep/semgrep/releases
- Gitleaks: https://github.com/gitleaks/gitleaks
- zizmor action: https://github.com/zizmorcore/zizmor-action/tree/53290badfa369cb0bf7ad16342cb62c2fa47ac7b
- CodeQL action: https://github.com/github/codeql-action/tree/776237d428f23fefc3d9e0fe1962921cbcd53e17
- OpenSSF Scorecard: https://github.com/ossf/scorecard-action
- Renovate: https://github.com/renovatebot/renovate


## First-run findings and remediation tracking

The first workflow execution is recorded in [ZIZMOR_BASELINE_AUDIT_2026-11-27.md](ZIZMOR_BASELINE_AUDIT_2026-11-27.md) and the engineering validation log.

- The first Gitleaks run scanned 817 commits and identified the standard public RFC 6455 example nonce in `deploy/juggleim-poc/scripts/probe-websocket-upgrade.sh` (historical commit `e5389461480650126244c86c939d11de0772f041`, line 20). It is a protocol test fixture, not an authentication credential. `.gitleaks.toml` now allowlists only that exact value at that exact path; no broad path or rule suppression is used. A fresh Gitleaks run is still required to confirm the scoped allowlist.
- Semgrep reported two dynamic-URL findings in test-only HTTP harnesses. The harnesses were changed to use `http.client` after strict validation of HTTP(S) origins; regression tests now reject `file://`, FTP, JavaScript schemes, userinfo, paths, query strings and fragments. The updated Semgrep run is pending.
- CodeQL Go analysis passed. The first Java/Kotlin autobuild failed because the Maven project is nested under `poc/kotlin-server`; the first JavaScript/TypeScript initialization used an unsupported autobuild mode. The workflow now uses Go autobuild, JavaScript/TypeScript `none`, and an explicit Maven build for Java/Kotlin. Rerun evidence is pending.
- The initial full-repository zizmor scan found legacy workflow debt. Those findings were remediated; the full-repository audit is now blocking, alongside the changed-workflow audit.

These are real first-run results and corrections, not PASS claims. The current head must produce fresh evidence before any updated check is marked PASS.


### Confirmed checks on latest inspected head

- PR head: `7739f1160cae76d894ce9175f660a98854509cb4`; workflow run [#46033361622](https://github.com/Elusivedamir/jet/actions/runs/46033361622).
- Gitleaks: **PASS** — scanned 820 commits / approximately 2.55 MB; no leaks found after the path-and-value-specific RFC 6455 fixture allowlist.
- Semgrep: **PASS** — 131 rules across 99 files, zero findings; HTTP harness URL-validation regression tests passed.
- zizmor changed-workflow gate: **PASS** — both new workflow files audited with zero findings.
- Full-repository zizmor audit: the initial legacy findings were remediated. The exact current blocking audit result is recorded in the post-remediation section below.
- On the later exact-head run below, CodeQL Go, JavaScript/TypeScript and Java/Kotlin all completed successfully. Go analyzed 6/7 `.go` files (all six non-test source files; `store_test.go` was not in the extracted set); TypeScript analyzed 3/3 files; Kotlin analyzed 2/2 files. This is static-analysis coverage, not proof of vulnerability-free code.


### Post-remediation verification — PR #46 head bccb1135

- Exact commit: `bccb1135360245b77526e446bc575baea5b5aaa4`.
- Workflow run [#46034027567](https://github.com/Elusivedamir/jet/actions/runs/46034027567), overall conclusion **SUCCESS**.
- Gitleaks: **PASS**, 830 commits scanned; no secret findings after the narrowly scoped RFC 6455 fixture allowlist.
- Semgrep: **PASS**, 131 rules on 100 files; zero findings; URL-validation regression tests passed.
- zizmor changed-workflow audit: **PASS**, zero findings.
- zizmor full-repository audit: **PASS**, no findings to report across all eight workflow files; 15 default-ignored rules were reported separately and are not active findings.
- CodeQL Go: **PASS**, 6/7 Go files extracted (the six non-test source files; the single `store_test.go` file was not part of the extraction).
- CodeQL JavaScript/TypeScript: **PASS**, 3/3 TypeScript files extracted.
- CodeQL Java/Kotlin: **PASS**, 2/2 Kotlin files extracted.
- PostgreSQL image and GitHub Action pins, workflow permissions, checkout credential handling and AI workflow secret environment scoping were remediated before this run.
- No ASVS certification, production readiness or guarantee of zero vulnerabilities is implied. The check results apply only to this commit and these tool configurations.


### Latest blocking security-gate verification — PR #46 head 197f5a1c

- Exact commit: `197f5a1c6270d2e41277077c36d3036a8525a73e`.
- Workflow run [#46034534649](https://github.com/Elusivedamir/jet/actions/runs/46034534649), run 76: **SUCCESS**.
- Gitleaks: **PASS**, 837 commits scanned / approximately 2.56 MB; no leaks.
- Semgrep: **PASS**, 131 rules on 100 files; zero findings; harness URL-validation regression tests passed.
- zizmor changed-workflow audit: **PASS**.
- zizmor full-repository audit: **PASS**, all eight workflow files; no findings to report (15 default-ignored rules).
- CodeQL Go: **PASS**; Go production and test code compiled using `go test ./...` before analysis. This closes the earlier exclusion of `store_test.go` from the autobuild-only extraction.
- CodeQL JavaScript/TypeScript: **PASS**, 3/3 TypeScript files extracted.
- CodeQL Java/Kotlin: **PASS**, Maven build and analysis succeeded; 2/2 Kotlin files extracted in the previous exact-head coverage report.
- The full-repository zizmor job is now blocking; it no longer uses `continue-on-error`.
- No ASVS certification, production readiness or guarantee of zero vulnerabilities is implied.


### Final exact-head verification — PR #46 head 2f2b04d9

- Exact commit: `2f2b04d928dc9419de0ce7a401faf7270a04b5bb`.
- Workflow run [#46034928833](https://github.com/Elusivedamir/jet/actions/runs/46034928833), run 84: **SUCCESS**.
- Gitleaks: **PASS**, 840 commits scanned / approximately 2.57 MB; no leaks.
- Semgrep: **PASS**, 131 rules on 100 files; zero findings; harness URL-validation tests passed.
- zizmor changed-workflow audit: **PASS**; full-repository blocking audit: **PASS**, no findings to report (15 default-ignored rules).
- CodeQL Go: **PASS**, manual build mode with `go test ./...` compilation/test step and successful analysis.
- CodeQL JavaScript/TypeScript: **PASS**.
- CodeQL Java/Kotlin: **PASS**, Maven compile and successful analysis.
- All seven jobs in the continuous security workflow completed successfully. This result is scoped to the exact commit and does not constitute a security certification.


### Latest security revalidation — docs head 9dbec252

- Exact commit: `9dbec25214df3011d2c1bfc48b7da35f6f802e53`.
- Workflow run [#46037451504](https://github.com/Elusivedamir/jet/actions/runs/46037451504): **SUCCESS**, all seven jobs completed.
- Gitleaks PASS; Semgrep PASS (including real HTTP regression tests); CodeQL Go, JavaScript/TypeScript and Java/Kotlin PASS; changed-workflow zizmor PASS; full-repository blocking zizmor PASS.
- The three candidate PoC runs on the same docs head also completed: Go PASS, Node PASS, Kotlin crash/contract/soak and Trivy PASS but overall FAIL at the same three-component conservative license review gate.
