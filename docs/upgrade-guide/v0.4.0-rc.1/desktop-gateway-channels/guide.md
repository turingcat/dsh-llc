---
kind: upgrade-guide
description: "Desktop gateway updates require a channel-specific response and per-file integrity metadata."
---

# Desktop gateway checks select a release channel

English | [中文](guide.zh.md)

## Change

Deployments using `DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN` could serve one unlabelled download list. New clients request channel-specific updates and notes and reject installers with mismatched channels or missing integrity data.

## Migration

1. First support `channel=stable` or `channel=test` and the installed `version` on `GET /api/desktop/pre-release`. Keep requests without parameters available for older clients.
2. Return `data.channel`, `data.update_available`, `data.release_notes` and each installer's `filename`, `size` and `sha256`. Point HTTPS URLs to `stable/releases/<version>/` or `rc/releases/<version>/` and serve sibling `.sha256` files.
3. Switch channels in desktop settings. Confirm that the request carries the new channel and only newer versions are offered.
