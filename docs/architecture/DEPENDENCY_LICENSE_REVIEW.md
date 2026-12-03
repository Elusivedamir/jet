# Kotlin PoC dependency license review

**Latest completed license evidence:** GitHub Actions run [47087705341](https://github.com/Elusivedamir/jet/actions/runs/47087705341), commit `dfc6853615f1d09d86844b70eb90ac16020c74ed`, artifact `kotlin-message-poc-evidence` (artifact ID `15709177415`). The artifact was downloaded and inspected. Its exact-head SBOM contains 41 components and the policy report flags exactly one component: `jakarta.annotation-api` 2.1.1, with declared licenses EPL-2.0 and GPL-2.0-with-classpath-exception. The hard-crash/restart suite (three recovery cases), shared API contract and benchmark all passed. Trivy's filesystem report contains no vulnerability findings; the only failed workflow step is the conservative license-policy gate.

The latest aligned Node/Go/Kotlin run is documented in [POLYGLOT_MESSAGE_POC_COMPARISON.md](./POLYGLOT_MESSAGE_POC_COMPARISON.md). Kotlin is technically green for compilation, PostgreSQL integration and crash/restart behavior, but it is **not license-policy green** until legal/product review decides how to handle the exact transitive dependency.

## Current result

The latest downloaded artifact `15709177415` contains:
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
