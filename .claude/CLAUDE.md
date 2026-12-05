# HeyBuddy 本地补充指令

> 根 CLAUDE.md 是指向上游共享 AGENTS.md 的 symlink，本项目自有规则写在这里，
> 避免污染上游文件、制造合并冲突。

## 提交前 changelog 检查（防漏）

桌面端"关于"弹窗读取内置 changelog（`packages/client/ui-settings-general/src/client/changelog.json`），
打包门禁（`apps/desktop/scripts/desktop-changelog-gate.ts`）要求其最新条目版本必须等于构建版本，
漏补条目会在打包最前置处直接失败（且不留日志目录）。因此每次 git commit 前执行以下检查：

1. **判断是否需要更新**：本次提交包含用户可感知变更（新功能、行为变化、界面修复）
   时，必须在同一提交中同步更新 changelog；纯重构、测试、文档、构建工具链提交不需要，
   不要为凑数写无意义条目。
2. **确定目标条目**：取最高 `v*` tag（`git tag --sort=-creatordate | head -1`），
   计划版本 = HEAD 已有 tag 时用该版本，否则取下一个 patch（如 v1.0.14 存在则计划为 1.0.15）。
   - changelog 最新条目已是计划版本 → 直接在该条目的 `notes.zh` / `notes.en` 追加一条；
   - 否则先跑 `pnpm --dir apps/desktop run changelog:entry <版本号>` 生成条目再填写。
     注意要**带显式版本号**：无参数模式经版本 tag 计划取版本，而该计划要求 tracked 树
     干净——补条目时工作区必然带着未提交的代码改动，无参数模式必然失败。
3. **文案三原则**（2026-09-30 确立）：
   - 只以功能视角描述，严禁出现"上游/合并/dsh/DeepSeek"字样（品牌保留）；
   - 依赖 DSH Platform 后端的功能（新手引导、赠金通知、反馈问卷、欠费/凭据体系、
     账号可用模型跟踪等）不列出——HeyBuddy 走自己网关用不到；
   - zh 与 en 按索引逐条对齐，条数必须一致；date 用 `date` 命令取当天。
4. **随代码同提交携带**（打包要求 tracked 树干净，条目单独留在工作区会导致打包失败）；
   已发布版本的条目不再改动（历史版本条目可事后补全，门禁只校验最新条目）。

@author logic
@date 2026-10-01
