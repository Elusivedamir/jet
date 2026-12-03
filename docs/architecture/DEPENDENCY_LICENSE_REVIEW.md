# Kotlin PoC dependency license review

**Latest completed license evidence:** GitHub Actions run [47056447946](https://github.com/Elusivedamir/jet/actions/runs/47056447946), commit `6548ea0264b386a85637394ffbf2151dbce277a6`, artifact `kotlin-message-poc-evidence` (artifact ID `15695785087`). The artifact was downloaded and inspected. Its exact-head SBOM contains 41 components and the policy report flags exactly one component: `jakarta.annotation-api` 2.1.1, with declared licenses EPL-2.0 and GPL-2.0-with-classpath-exception. The hard-crash/restart and shared contract harness passed. Trivy reported no vulnerabilities in the scanned targets. The workflow fails only at the conservative license-policy gate.

The current PR head is `ca15b4c5469a262788c497455887f23ab76bb6a6`. It changes only Kotlin cursor validation and its test; no dependency or build configuration changed. The corresponding Kotlin verification run [47057240089](https://github.com/Elusivedamir/jet/actions/runs/47057240089) is in progress. Its SBOM/license result is expected to remain unchanged unless the dependency graph unexpectedly changes.

## Current result

The downloaded artifact `15695785087` contains:
- `component_count: 41`
- `review_required_count: 1`
- `status: REVIEW_REQUIRED`

The sole flagged record is:

| Component | Version | SBOM license declarations | Decision |
|---|---:|---|---|
| `jakarta.annotation-api` | 2.1.1 | EPL-2.0; GPL-2.0-with-classpath-exception | Review required |

The exact-head Maven dependency tree identifies the path as:

`spring-boot-starter-web -> spring-boot-starter -> jakarta.annotation-api:2.1.1`

This is important: the current POM excludes the annotation API from the JDBC and Log4j2 starter paths, but the web starter still brings it transitively. It is not currently an explicit direct dependency. The earlier attempt to remove the API from the resolved runtime graph caused the embedded Tomcat application to fail during startup because Tomcat needs Jakarta annotation classes (including `jakarta.annotation.PostConstruct`). Therefore, do not add another exclusion to `spring-boot-starter-web` unless a supported replacement is supplied and the packaged application is proven to start and pass the full crash/restart suite.

The Logback findings have been removed by excluding Spring Boot's default logging starter and using `spring-boot-starter-log4j2`. The current resolved graph contains Log4j2 components instead of `logback-classic`, `logback-core` and `spring-boot-starter-logging`.

## Engineering follow-up

1. **Completed on run 47056447946:** inspected the 41-component SBOM, component-level policy report, resolved Maven dependency tree, crash/restart evidence and Trivy report.
2. Keep `jakarta.annotation-api` in the runtime graph for now. Its transitive source and runtime necessity are established; removing it without a compatible API replacement is not a safe license-only fix.
3. Obtain a legal/product decision for the exact artifact and the applicable EPL-2.0 or GPL-2.0-with-classpath-exception licensing option. Record the selected license, obligations and approved use before considering a narrow, artifact-specific policy exception.
4. If a replacement or approved exception is proposed, regenerate the Maven dependency lock, SBOM and license report, then rerun compilation, PostgreSQL integration, startup and all hard crash/restart tests.
5. Keep the default license allow-list conservative. Do not disable the gate, add a blanket exception, or describe the Kotlin build as license-policy green without an explicit decision.

## Policy decision

The default allow-list in `poc/shared/license_policy_check.py` intentionally contains a small set of permissive licenses. Copyleft, custom, missing and unrecognized declarations require review. The checker is an engineering control, not legal advice.

Kotlin is **not license-policy green**. The technical evidence confirms that `jakarta.annotation-api` is required in the current embedded-Tomcat runtime graph; the remaining blocker is an explicit legal/product decision, not an unexplained dependency or an untested build failure. Node and Go passing does not waive the Kotlin gate.
