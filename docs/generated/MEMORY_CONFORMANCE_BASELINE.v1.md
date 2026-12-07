# Memory conformance baseline v1

- Result: **passed**
- Source digest: `sha256:a557a0c49b91ae20d9dc2087d9819a4e087194abb8e665ac861e9a078e55c8d4` (161 files)
- Config digest: `sha256:936c9124f40283f5aef5793e2b3c641c6d28c95aeb26c0e08a84245756be0e4c`
- Profile digest: `sha256:278cbb2f374c4f20ab9c9a874108290f7680e0b42377144309905835006d70d0`
- Result digest: `sha256:1011b744bce59a919c4c8814433ac8d15d99aa43702a63b43bba8da9c640daaa`
- Provider-free: **passed**
- Live provider: **not-run**
- Production: **not-enabled**

## Suites

| Suite | Status | Passed | Failed | Expected red | Digest |
| --- | --- | ---: | ---: | ---: | --- |
| memory-record-conformance | passed | 5 | 0 | 0 | `sha256:9cea758a1563c3ab89f1609a44b9aa9821339fd682df2a6bbb72f62e7a62ec6f` |
| memory-lifecycle-conformance | passed | 8 | 0 | 0 | `sha256:621b71f7d8667e019743d1cecc55eccc566411fa1cf91ac8dc482532252b812f` |
| memory-store-conformance | passed | 8 | 0 | 0 | `sha256:5bc04cc090bab25f4b64da4ebdabdea8004a1ba11b1574d86d1162368fa90e45` |
| memory-retrieval-conformance | passed | 9 | 0 | 0 | `sha256:ba189b82156be7e46ffcc138685ee22d25fd9014fcd02a4b8a1e83c8560831b2` |
| memory-compaction-conformance | passed | 8 | 0 | 0 | `sha256:8e7d90a5cf28310dd37a7c1e9b3b191e0f53734cc684f43cd802b4955a610344` |
| memory-deletion-conformance | passed | 4 | 0 | 0 | `sha256:4107a5d13c8913bd75169e36498b9bf82bbb96fb3651fd168d82b2519453abfe` |
| memory-worker-conformance | passed | 15 | 0 | 0 | `sha256:c7174106ba9146f7f43f0a586486d5c95d8569a8ac9bb48a90654cf610814a46` |

## Aggregate

- Cases: 57
- Passed: 57
- Failed: 0
- Expected red: 0
- Unexpected pass: 0
- History contract: `lifecycle-history-evaluated-at-query-as-of`
- Fixture policy: `invented-provider-free-only`

The loader conformance gate is supplemental and is qualified by its package test; this deterministic artifact does not claim aggregate, live-provider, deployment, or production evidence.
