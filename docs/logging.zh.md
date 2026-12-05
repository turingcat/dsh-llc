# 桌面端日志收集

[English](logging.md) | 中文

为桌面应用建立持久化日志收集:最终用户机器上的安装失败与应用使用过程中的报错写入本地 JSONL 文件,error/warn 记录按配置上传到指定端点。在该系统上线之前,NSIS 安装器失败后不留任何痕迹,运行期错误只输出到打包版会丢弃的 Electron 控制台。

## 数据流

```
error sources                      local disk                        upload
┌────────────────────┐   ┌──────────────────────────────┐   ┌──────────────────────┐
│ NSIS installer     │──▶│ %APPDATA%/<app>/logs/        │   │ cursor incremental   │
│ main process       │──▶│   installer-<ts>.log         │──▶│ read of error/warn   │
│ renderer (IPC)     │──▶│   main.jsonl renderer.jsonl  │   │ lines → batched POST │
│ host child         │──▶│   host.jsonl host-stderr…    │   │ → DSH_LOG_UPLOAD_URL │
└────────────────────┘   └──────────────────────────────┘   └──────────────────────┘
```

日志根目录为 `app.getPath('userData')/logs`(安装器用转义后的包名写入同一目录,因此即使装完从未启动应用,失败证据仍在)。每个 source 独占一个 JSONL 文件,天然回避多进程写竞争。所有写入使用 `appendFileSync` 且 `flush: true`,崩溃前的最后一条记录不会丢。

## 记录格式

每行一个 JSON 对象:

```json
{"time":"2026-09-24T11:30:00.000Z","level":"error","source":"main","pid":4212,
 "message":"…","stack":"…","detail":{"phase":"boot"}}
```

- `source` — `main`(Electron 主进程)、`renderer`(经 `dsh-desktop:log-record` IPC 转发,载荷先校验)、`host-<名称>`(cordis `ctx.logger` 的 warn/error,经文件 exporter)、`host-stderr`(子进程 stderr tee,级别按内容启发判定)、`installer`(导入的 NSIS 日志行)、`crash`(`child-process-gone`)、`upload`(上传队列自身诊断)。
- `stack`/`detail` 为可选;`detail` 必须可 JSON 序列化,写入前递归脱敏。

安装器日志是纯文本(NSIS 输出 UTF-16LE),每个事件一行:`[YYYYMMDDHHMMSS] LEVEL 消息`。主进程启动时把从未导入过的安装器日志(按文件名 + 修改时间精确去重)中的 ERROR/WARN 行导入 `upload-pending.jsonl`,因此即使安装器只运行一次,失败信息也会在应用下次启动时补传。

## 保留与脱敏

- 单文件 8 MB 轮转,保留 3 份历史(`main-1.jsonl` 等);启动时目录总量裁剪到 64 MB;`installer-*.log` 保留最近 10 份。
- 消息与 detail 落盘前脱敏:敏感键名(`password`、`token`、`secret`、`authorization`、`apikey` 等)的值替换为 `[REDACTED]`,同时覆盖对象形态与常见 `key=value` / `"key":"value"` 文本形态;超长字符串与堆栈截断(8 KB / 16 KB)。
- 脱敏正则位于 `apps/desktop/src/logging/log-record.ts`;`apps/desktop-host/src/index.ts` 内联了一份(host 是独立包)——修改时两侧必须同步。

## 上传

上传默认开启、可关闭;应用菜单提供「自动上传错误日志」开关,持久化在 `logs/logs-settings.json`。

- 端点:默认不启用上传,仅在构建时配置 `DSH_DESKTOP_LOG_UPLOAD_URL`(http/https,例如 `https://collector.example.com/api/desktop/log/upload`)或运行期设置 `DSH_LOG_UPLOAD_URL` 覆盖时开启。当配置了 `DSH_DESKTOP_LOG_UPLOAD_KEY` 时,每个请求会在 `X-Desktop-Log-Key` 请求头中携带该密钥。
- 只上传 `error` 与 `warn` 记录,每批最多 400 条**或 2MB**(先到为准)`POST`:

```json
{"schemaVersion":1,"kind":"desktop-logs","product":"deepseek-harness-desktop",
 "identity":{"installId":"<uuid>","appVersion":"…","platform":"win32","arch":"x64","locale":"zh-CN"},
 "records":[ …log records… ]}
```

- 语义为 at-least-once。`upload-cursor.json` 按文件记录字节偏移,仅在服务端返回 2xx 后推进;失败则下一周期(5 分钟)重试。文件因轮转变短时从头重读——可能重复,不会丢失。
- `install-id.txt` 保存随机安装 ID(仅当日录被删除才重新生成);它标识一次安装,不标识任何人。

## 配置项

| 变量 | 作用域 | 效果 |
|---|---|---|
| `DSH_LOG_UPLOAD_URL` | 主进程 | 上传端点覆盖;打包配置与环境变量均未提供时不启用上传。 |
| `DSH_LOG_LEVEL` | 主进程 | 主进程落盘级别:`error`/`warn`/`info`(默认)/`debug`。 |
| `DSH_DESKTOP_LOG_FILE` | host 子进程(注入) | host JSONL 路径;由主进程自动注入。 |
| `DSH_DESKTOP_LOG_LEVEL` | host 子进程(注入) | host exporter 级别;主进程注入 `warn`。 |

## 用户入口

应用菜单 →「打开日志目录」直接打开日志文件夹;「导出诊断信息…」经系统保存对话框导出单文件诊断包(环境摘要 + 各日志文件尾部)。致命错误弹窗文案已指向日志文件而非 Electron 控制台。

## 安装器日志即时直传(Windows)

安装器在**失败分支**(拒绝安装、preflight 失败、解压失败、`.onInstFailed`、finish 页启动失败等九处)会调用系统自带 `curl.exe` 把整份 `installer-*.log`(原文,实测为无 BOM 的单字节文本,UTF-8 兼容)直传服务端 `POST /api/desktop/log/upload-raw`(同一共享密钥鉴权,服务端按行格式解析入同一张表;上传失败静默,绝不影响安装流程;curl 带 `--ssl-no-revoke`——schannel 吊销检查不可达时会同步阻塞约一分钟且 `--max-time` 无法中断)。**安装成功完成后**(`.onInstSuccess` 回调,交互、静默 `/S` 与自动更新安装均触发,发生在安装窗口关闭前)同样直传一次,日志含 `installation succeeded` 与 `success upload result` 终态行,无需用户启动应用;应用首启导入只取 ERROR/WARN 行,成功安装的 INFO 行不会产生第二份结构化记录。注意:new-api 侧 `/upload-raw` 需允许 INFO 行入库,否则纯 INFO 的成功载荷会被服务端以 400 `no uploadable desktop log lines` 拒绝。安装器使用独立的 `logs/installer-install-id.txt` 标识(NSIS 与 Electron 文件编码不同,不共用应用端 install-id.txt;服务端可经 IP/时间/文件名关联)。上传身份以 query 参数携带,与应用端错误日志的 identity 对齐:`install_id`、`app_version`(取 electron-builder 传给 makensis 的 `VERSION` define;此修复前误读从未定义的 `PRODUCT_VERSION`,导致 app_version 恒为空串)、`platform=win32`、`arch=x64`(硬编码;当前仅出 x64 包)、`locale`(`GetUserDefaultLocaleName` 返回的 BCP-47 名,失败时空串)与 `pid`(安装器进程号;服务端对缺失/非法值按 0 入库)。因此即使安装失败后用户永远不启动应用,失败日志也已到达服务端;finish 页启动失败后重试成功的极端场景下,同一 install_id 会先后收到失败与成功两份 raw 上传,均为真实事件。

## 隐私要点

上传内容限于脱敏后的 error/warn 记录与粗粒度身份(安装 ID、版本、平台)。不含会话内容、不含凭证、不含用户操作 URL。菜单开关关闭后立即停止全部上传;游标停止推进,本地文件不受影响。

## 代码索引

- `apps/desktop/src/logging/` — 记录与脱敏(`log-record.ts`)、文件与轮转(`log-file.ts`)、logger 与全局兜底(`desktop-logger.ts`)、上传队列(`log-upload.ts`)、安装器导入(`installer-log.ts`)、诊断导出(`diagnostics-export.ts`)、IPC 载荷校验(`renderer-log-input.ts`)。
- `apps/desktop/src/main.ts` — 尽早初始化、`reportFatal` 接线、菜单项、host 环境注入、IPC handler。
- `apps/desktop-host/src/index.ts` — `uncaughtException` fail-loud 落盘与 cordis 文件 exporter。
- `apps/desktop/installer/installer-log.nsh` — NSIS 日志宏;埋点位于 `scripts/installer.nsh`、`installer/lifecycle.nsh`、`installer/pages.nsh`。
- 测试:`apps/desktop/tests/logging.spec.ts`、`apps/desktop/tests/log-upload.spec.ts`。
