---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-30-fork-marker-metadata

English | [中文](2026-12-30-fork-marker-metadata.zh.md)

## Summary

The inherited session/end-seed marker can carry plugin string metadata at the exact fork cut. This inventory also records the existing wechat message source in the four message-bearing schemas.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-30-fork-marker-metadata
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "58527a7f311720c1619a1ba920a8a80a4d7fc13148dda3cbee0478c01b5c9878"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "687bd7a6ea68206821be90d2713bfb80f5329f0bc5007c3595e868431b6e184d"
    decision: same-version
  - root: "event:session/end-seed"
    previous: "2026-09-11-initial"
    after: "bbc4cc6f62548b8e8cd31a85cbc45993238fa76714020a9b94e700215157382d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "ed6c04ab7ef42bef321761c78e9de1e7eab11bb89e2e7fed67303cf28d50470b"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "b1c418d33c9598e2da73d4454a3b13c5d1e203461019ce26369cbe38d90254eb"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Earlier logs omit forkMetadata and retain their original cuts. Readers that inspect only inherited preserve the JSON payload and derive the same messages and fork boundaries. Plugins interpret their own keys and must account for historical logs without them. The existing wechat variant uses the same user message envelope and source attribution already preserved by readers. No new source is emitted by this change.

<a id="verification"></a>
## Verification

The Session Controller, persisted Session data, core Session data, LLM message and WeChat source Vitest suites passed 114 tests. Coverage includes an inclusive user-message cut, reopening the JSONL child, another cut before its marker, rejection before storage, cancellation, and ordinary messages.

<a id="dev-note"></a>
## Dev Note

None.
