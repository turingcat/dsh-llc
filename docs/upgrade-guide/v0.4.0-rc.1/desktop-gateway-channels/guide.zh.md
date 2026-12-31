---
kind: upgrade-guide
description: "桌面网关更新要求带渠道的响应和逐文件完整性信息。"
---

# 桌面网关按渠道检查更新

[English](guide.md) | 中文

## 变更

使用 `DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN` 的部署原先可以只提供一个未标记渠道的下载列表。新客户端按渠道请求更新和说明，拒绝渠道不符或缺少校验信息的安装包。

## 迁移

1. 先让 `GET /api/desktop/pre-release` 支持 `channel=stable` 或 `channel=test` 和已安装的 `version`。为旧客户端保留无参数请求。
2. 返回 `data.channel`、`data.update_available`、`data.release_notes` 和各安装文件的 `filename`、`size`、`sha256`。让 HTTPS 地址指向 `stable/releases/<version>/` 或 `rc/releases/<version>/`，并提供同名 `.sha256`。
3. 在桌面设置中切换渠道，确认检查请求携带新渠道且只能下载更高版本。
