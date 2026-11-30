# Kotlin PoC dependency license review

**Latest evidence:** GitHub Actions run [46400038185](https://github.com/Elusivedamir/jet/actions/runs/46400038185), commit `abccbc2b6fe9bb1cdd41edadb8af36f80953ed22`, artifact `kotlin-message-poc-evidence` (artifact ID `15369483808`). The exact-head SBOM has 41 components; the CycloneDX policy report confirms one review-required component: `jakarta.annotation-api` 2.1.1 with EPL-2.0 / GPL-2.0-with-classpath-exception. All 8 PostgreSQL integration tests and all three hard crash/restart recovery cases passed; the 30-second soak had zero request errors. Trivy reported zero vulnerabilities. The workflow is red only at the conservative license-policy gate; do not treat this as legal approval.

## Current result

On exact-head run `46400038185`, Kotlin compilation, all 8 PostgreSQL integration tests, dependency lock, all three hard crash/restart cases, third-party inventory, CycloneDX SBOM generation and Trivy all passed. The conservative CycloneDX license-policy gate still fails because one required dependency needs legal/product review.

The exact-head artifact from run `46400038185` confirms that the policy check failed after generating a 41-component CycloneDX SBOM (`review_required_count: 1`). Its component-level report identifies `jakarta.annotation-api` 2.1.1 (EPL-2.0 / GPL-2.0-with-classpath-exception) as requiring explicit review. The previous Logback findings have been removed by the Log4j2 migration:

| Component | Version | SBOM license declarations | Decision |
|---|---:|---|---|
| `jakarta.annotation-api` | 2.1.1 | EPL-2.0; GPL-2.0-with-classpath-exception | Review required |

The follow-up POM excludes the default logging starter and adds Spring Boot's Log4j2 starter. This removes `logback-classic`, `logback-core` and `spring-boot-starter-logging`; the resolved graph contains `log4j-api`, `log4j-core`, `log4j-jul`, `log4j-slf4j2-impl` and `spring-boot-starter-log4j2` instead. The first attempt also excluded `jakarta.annotation-api`, but the runtime crash/restart test proved Tomcat requires `jakarta.annotation.PostConstruct` at startup. The API has been restored as an explicit runtime dependency. The latest SBOM reports exactly one review-required component out of 41; the current POM and earlier component-level report identify `jakarta.annotation-api` 2.1.1 as the remaining item. Re-download and inspect the run `46396768905` artifact's JSON report before treating that identity as re-confirmed at component level; all other 40 components are expected to satisfy the current permissive-only policy.

## Engineering follow-up

1. Capture the complete dependency tree and SBOM component metadata for the exact current commit; confirm whether the three artifacts and license expressions remain identical to the earlier report.
2. Trace Logback to the Spring Boot default logging starter. Evaluate a supported alternative logging backend (for example, Spring Boot's Log4j2 starter) only after confirming license metadata, runtime behavior, startup logging and operational support.
3. Trace `jakarta.annotation-api` to its introducing dependency. Determine whether it is required at runtime, compile time or only through optional framework integration. Do not exclude it until compilation, application startup and integration tests prove the exclusion safe.
4. Regenerate the dependency lock, SBOM and license report after any dependency change. Review the complete transitive graph.
5. If any dependency remains, obtain an explicit legal/product decision and document the exact artifact, version, license text, obligations and approved use before adding a narrow policy exception.

## Policy decision

The default allow-list in `poc/shared/license_policy_check.py` intentionally contains a small set of permissive licenses. Copyleft, custom, missing and unrecognized declarations require review. Do not disable the gate, broaden the allow-list, or add blanket exceptions merely to obtain a green build.

This is an automated engineering inventory, not legal advice. Kotlin is **not license-policy green**. The Log4j2 change removes the two Logback components; `jakarta.annotation-api` remains required by embedded Tomcat and needs a documented legal/product decision. Do not waive this gate. Node and Go passing does not waive the Kotlin gate.
