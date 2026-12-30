---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-30-fork-marker-metadata

[English](2026-12-30-fork-marker-metadata.md) | 中文

## 概述

继承标记 session/end-seed 可在精确分叉切点携带插件写入的字符串元数据。清单同步登记四个消息相关结构中已有的 wechat 来源。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

旧日志缺少 forkMetadata，原有切点继续有效。只读取 inherited 的旧版读取器会保留 JSON 载荷，派生的消息和分叉边界一致。插件解释其自有键，并处理缺少该键的历史日志。已有的 wechat 变体沿用读取器原本保留的用户消息信封和来源标注。本次改动不产生新消息来源。

<a id="verification"></a>
## 验证

Session Controller、持久化 Session 数据、核心 Session 数据、LLM 消息和微信来源的 Vitest 套件共 114 项通过，覆盖包含用户消息的切点、重新打开 JSONL 子会话、在标记前再次分叉、写入前拒绝、取消和普通消息。

<a id="dev-note"></a>
## 开发备注

无。
