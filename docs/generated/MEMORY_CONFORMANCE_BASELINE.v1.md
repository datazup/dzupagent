# Memory conformance baseline v1

- Result: **passed**
- Source digest: `sha256:30ed68824d8b6ce9dc08efe30305a04b8cf55379f8b0aebc238c2db1e5893d97` (161 files)
- Config digest: `sha256:936c9124f40283f5aef5793e2b3c641c6d28c95aeb26c0e08a84245756be0e4c`
- Profile digest: `sha256:40711f34e61a17b2b9713daa48b38f7c85935058f9898bcfcc9b16dd64f1ca86`
- Result digest: `sha256:e95eb60c972c72009d52feb496a283ebfcad3c3a8785ab5577cd713dde7d58eb`
- Provider-free: **passed**
- Live provider: **not-run**
- Production: **not-enabled**

## Suites

| Suite | Status | Passed | Failed | Expected red | Digest |
| --- | --- | ---: | ---: | ---: | --- |
| memory-record-conformance | passed | 5 | 0 | 0 | `sha256:b66ac177d1e2d817e0a211d208879ad5bc70d4ae67f4eeb97099f4193f9474f4` |
| memory-lifecycle-conformance | passed | 8 | 0 | 0 | `sha256:2d64ab1827726895635dc2ac6ab60e90b92dd1513f711683b02b1f46eb7367f8` |
| memory-store-conformance | passed | 8 | 0 | 0 | `sha256:12ae10561b079e2cdd66b980d89828b1cab30e4f6ccc0e352b2315ecea9bbf50` |
| memory-retrieval-conformance | passed | 9 | 0 | 0 | `sha256:9fe0de407641fd5acb1733b64f9a422af8324e802006108271ba55cabc5e2a7d` |
| memory-compaction-conformance | passed | 8 | 0 | 0 | `sha256:a7fcc9ca60774339894db9dff4031739626ef66f3d72ac729f3db6f3aaded6f9` |
| memory-deletion-conformance | passed | 4 | 0 | 0 | `sha256:62d00c9cd706ecfcb4e8aa14e1111f9416e94b64a134536bcde766d67da9a2e8` |
| memory-worker-conformance | passed | 15 | 0 | 0 | `sha256:e4bf42099ca4cbf94996b84a582233145cb5c04acf4f7581832877e5dae78c3b` |

## Aggregate

- Cases: 57
- Passed: 57
- Failed: 0
- Expected red: 0
- Unexpected pass: 0
- History contract: `lifecycle-history-evaluated-at-query-as-of`
- Fixture policy: `invented-provider-free-only`

The loader conformance gate is supplemental and is qualified by its package test; this deterministic artifact does not claim aggregate, live-provider, deployment, or production evidence.
