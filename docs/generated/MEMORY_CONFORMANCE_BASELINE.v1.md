# Memory conformance baseline v1

- Result: **passed**
- Source digest: `sha256:cbaccd63bd1c546d06d08fb360f0b94e790cb2444ec3e7e918f779ce3f469702` (161 files)
- Config digest: `sha256:936c9124f40283f5aef5793e2b3c641c6d28c95aeb26c0e08a84245756be0e4c`
- Profile digest: `sha256:6581bc897928ede8d0c0a0d937867f1c7e04513daf9990f8e18c75234c7ffc6c`
- Result digest: `sha256:84548baa3fc7cfb50701162af964ae1deafb1e5ab9c483d66cc4800adc1057d3`
- Provider-free: **passed**
- Live provider: **not-run**
- Production: **not-enabled**

## Suites

| Suite | Status | Passed | Failed | Expected red | Digest |
| --- | --- | ---: | ---: | ---: | --- |
| memory-record-conformance | passed | 5 | 0 | 0 | `sha256:a4eac4accb1f423f35a04ba6d6ad062a8de209bdda97faf9d6004b85e9130e63` |
| memory-lifecycle-conformance | passed | 8 | 0 | 0 | `sha256:3d6800ce01117f08b8853ef6a30dac5790e2cabcf36d1e0b2b638b009f302ce1` |
| memory-store-conformance | passed | 8 | 0 | 0 | `sha256:30ad4e9c55aff8fd9a3927c58fae415ed8891d85f823dfa694c5b49e43639b65` |
| memory-retrieval-conformance | passed | 9 | 0 | 0 | `sha256:859e0ec71e5601decde290fec75c1444a1736d3dabcaa3d43cf5ab022247e12c` |
| memory-compaction-conformance | passed | 8 | 0 | 0 | `sha256:431462b8b4963c4c47f9342d5661a13f1a9a50a9ace24fdb7222a54193b0bf60` |
| memory-deletion-conformance | passed | 4 | 0 | 0 | `sha256:03a73181df77be2746959116379e026a5d797eb98b129a548365f97708b31010` |
| memory-worker-conformance | passed | 15 | 0 | 0 | `sha256:1514f57666cf2c4aeddf5a5536850cd3c167dfe7a0e640683c09e6c035628e2a` |

## Aggregate

- Cases: 57
- Passed: 57
- Failed: 0
- Expected red: 0
- Unexpected pass: 0
- History contract: `lifecycle-history-evaluated-at-query-as-of`
- Fixture policy: `invented-provider-free-only`

The loader conformance gate is supplemental and is qualified by its package test; this deterministic artifact does not claim aggregate, live-provider, deployment, or production evidence.
