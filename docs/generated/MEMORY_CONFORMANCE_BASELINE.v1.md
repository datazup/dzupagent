# Memory conformance baseline v1

- Result: **passed**
- Source digest: `sha256:97336019608937b01d181d6b58c590efcc393476eb515508bb85a87ea8a3cebe` (161 files)
- Config digest: `sha256:936c9124f40283f5aef5793e2b3c641c6d28c95aeb26c0e08a84245756be0e4c`
- Profile digest: `sha256:22b2b1f679f7299b63b4c1097fd9d38a56e67d22d2b89d76aa980c1ca1030d42`
- Result digest: `sha256:f2acc97b2636c483aadcd9a8ee503dc6ab3405c9c09582dd7b57779870c4b997`
- Provider-free: **passed**
- Live provider: **not-run**
- Production: **not-enabled**

## Suites

| Suite | Status | Passed | Failed | Expected red | Digest |
| --- | --- | ---: | ---: | ---: | --- |
| memory-record-conformance | passed | 5 | 0 | 0 | `sha256:babeb9c2fad54f3a6caa46a2884cdbec9e2e92e3ff3f20dc86631db3c60fd357` |
| memory-lifecycle-conformance | passed | 8 | 0 | 0 | `sha256:4fd7143ad4ed7ac183f0187018daa0493653055d9463403e42d077e3b4f9bfe3` |
| memory-store-conformance | passed | 8 | 0 | 0 | `sha256:b6e769427a24ed0b56872f442315e29f502a8e686f069be298390796376ea58d` |
| memory-retrieval-conformance | passed | 9 | 0 | 0 | `sha256:600a17eb9fbf865bc0587e1f0f6d651b60f5abefdbc9db91f0361ae68623fc47` |
| memory-compaction-conformance | passed | 8 | 0 | 0 | `sha256:3d038678cf47120dc5d1d6acdb55a1f317c55ca6aa4e3488a0d8375930c254c0` |
| memory-deletion-conformance | passed | 4 | 0 | 0 | `sha256:d950390077eddd51fc478c9b91071bcf1161b8ada70ef6bebbec9810a81a0639` |
| memory-worker-conformance | passed | 15 | 0 | 0 | `sha256:5a6df133990708aa900b5235f96b1bee9ab941d22f6f61044657c58ddb09953b` |

## Aggregate

- Cases: 57
- Passed: 57
- Failed: 0
- Expected red: 0
- Unexpected pass: 0
- History contract: `lifecycle-history-evaluated-at-query-as-of`
- Fixture policy: `invented-provider-free-only`

The loader conformance gate is supplemental and is qualified by its package test; this deterministic artifact does not claim aggregate, live-provider, deployment, or production evidence.
