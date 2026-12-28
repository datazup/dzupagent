# Memory conformance baseline v1

- Result: **passed**
- Source digest: `sha256:f2ecb58be586ebe9debbf76939aea89b2f8c2186f64de0c2631dba727c07a0f1` (161 files)
- Config digest: `sha256:936c9124f40283f5aef5793e2b3c641c6d28c95aeb26c0e08a84245756be0e4c`
- Profile digest: `sha256:b2825a8eb3f29ac7f682bce5c51ddb7654ea014c8c649ab66f846398c6697bb3`
- Result digest: `sha256:f95224b3e8f253d9f2a530d3f553b3e650c0f487a3276d4cd747aeae65b56d29`
- Provider-free: **passed**
- Live provider: **not-run**
- Production: **not-enabled**

## Suites

| Suite | Status | Passed | Failed | Expected red | Digest |
| --- | --- | ---: | ---: | ---: | --- |
| memory-record-conformance | passed | 5 | 0 | 0 | `sha256:7ebcbd398d2a7324952f72edf7368a4a07d5db0b81938497c23213ec88e342c8` |
| memory-lifecycle-conformance | passed | 8 | 0 | 0 | `sha256:84d2ae72aff34d200f437f6b4909546aa0a81aa68626a54f54bbe28dce74409e` |
| memory-store-conformance | passed | 8 | 0 | 0 | `sha256:38cefc61a8c11a288ad1f27994c97f5f9ac4339eda58c7a8a300f332e29f8352` |
| memory-retrieval-conformance | passed | 9 | 0 | 0 | `sha256:bc826d2ac0996f5e996340775d3880a736dc70bb2521dc963ac42b98250d0f18` |
| memory-compaction-conformance | passed | 8 | 0 | 0 | `sha256:4691b2b2633cdfd4e566e6f157732497a19387fb94d91dff891cf655335f05ad` |
| memory-deletion-conformance | passed | 4 | 0 | 0 | `sha256:c32b8a34c50c61c833d46533762571a878de5ce7995ff234896774bd8ed691f1` |
| memory-worker-conformance | passed | 15 | 0 | 0 | `sha256:31646b819f219a360e9b660b7c355a8aa960310762c76bf6b20e44b986c14251` |

## Aggregate

- Cases: 57
- Passed: 57
- Failed: 0
- Expected red: 0
- Unexpected pass: 0
- History contract: `lifecycle-history-evaluated-at-query-as-of`
- Fixture policy: `invented-provider-free-only`

The loader conformance gate is supplemental and is qualified by its package test; this deterministic artifact does not claim aggregate, live-provider, deployment, or production evidence.
