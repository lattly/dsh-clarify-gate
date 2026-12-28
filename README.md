[README.md](https://github.com/user-attachments/files/36926914/README.md)
# 先问后做 · 95% 确认门控

一个 DSH Host 插件（bundle）。它在宿主层强制实现“先问清细节、达到 95% 信心并获得最终确认后才执行任务”的流程，而不是只靠提示词约束模型。

## 功能

- **每个新任务自动锁定**：宿主拦截所有非只读工具；模型只能调用专用只读工具、`ask_user_question` 和 `clarify_gate`。
- **95% 信心 + 无未决项**：模型用 `clarify_gate(action="assess", ...)` 记录 0–100 的信心、任务理解、已确认细节、假设、未决项和可能副作用。只有 `confidence >= 95` 且 `unknowns` 为空才算通过。
- **最终确认卡片**：模型通过 `clarify_gate(action="request_confirmation", ...)` 发起原生提问卡片，卡片完整展示任务理解、已确认细节、关键假设、可能副作用和信心值。卡片只放要点：`summary` ≤240 字，`confirmed_details`、`assumptions`、`side_effects` 各 1–4 项、每项 ≤80 字，确认内容总长 ≤800 字；超限会明确报错，不会静默截断。用户必须明确选择“开始执行”才解锁；选择“继续澄清”、补充自定义反馈、点击卡片底部“跳过”或关闭卡片都不会解锁。
- **临时控制**：
  - `/clarify off`：仅在当前会话临时关闭门控，后续任务直接执行。
  - `/clarify on`：重新开启门控并锁定当前任务。
  - `/clarify skip`：跳过当前正在进行的任务的门控并解锁；如果当前没有运行中的任务，则为下一条新任务预留一次跳过。该次跳过之后的新任务会重新锁定。
  - `/clarify status`：查看当前门控状态。
  - **注意区分两个“跳过”**：确认卡片底部的“跳过”表示不作答、不解锁；只有 `/clarify skip` 命令才会绕过门控。
- **按名称白名单放行只读工具**：默认仅放行 `read`、`read_image`、`glob`、`grep`、`web_search`、`web_fetch`、`skill`、`todo_write`、`cordis_inspect`、MCP 只读资源查询等配置中列出的工具名。`pwsh`、`bash`、`write`、`edit`、`apply_patch`、`subagent` 以及其他未列入白名单的工具（包括 `deeptutor_kb`、`job_list`、`job_output`、`schedule_list` 或特定 MCP 只读工具）在解锁前都会被拦截；确有需要在解锁前使用时可自行加入 `readonlyTools`。`clarify_gate` 与 `ask_user_question` 始终可用。
- **热安装保护**：插件安装时正在执行的会话保持解锁，避免打断进行中的任务；下一条新任务开始生效。
- **子智能体不重复门控**：父任务解锁后派生的子智能体继承该授权，不会因子智能体无法直接询问用户而死锁。

## 安装

在 DSH 的 **Plugins** 页面选择添加本地插件目录，或由已获授权的会话调用 `plugin_manager` 的 `install_bundle`，目标为本目录：

```text
D:\DSH_workspace\dsh-clarify-gate
```

安装后默认对所有新任务生效。无需额外依赖或构建步骤。

## 配置

`cordis.patch.yml` 中暴露以下配置项：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件加载时是否默认开启门控。 |
| `threshold` | `95` | 通过评估所需的信心阈值（1–100）。最终确认始终是必需的，即使阈值更低。 |
| `readonlyTools` | 见 `cordis.patch.yml` 的列表 | 未解锁前额外放行的专用只读工具名。可加入你自己信任的只读 MCP 工具名。 |

## 工作流程

1. 新任务进入时，宿主把门控状态重置为“评估中”。
2. 模型可先调用只读工具自行核实信息；只问会改变方案、交付物或风险的关键细节。
3. 每轮澄清后，模型调用 `clarify_gate(action="assess", ...)` 记录信心。若信息一开始就已足够，可直接达到 95%。
4. 达到阈值且没有未决项时，模型调用 `clarify_gate(action="request_confirmation", ...)` 展示最终确认卡片。
5. 用户选择“开始执行”后门控解锁，模型开始调用执行类工具；若用户补充了反馈，模型继续澄清并重新评估。
6. 任务完成后，下一条新任务自动重新门控。

## 已知边界

- **信心值由模型自评**：插件强制校验数值、未决项和用户最终确认，不能从外部证明模型的内部主观概率；最终确认卡片就是用户把关环节。
- **PTC 预设**：PTC 只提供 `run_code` 程序入口，而程序代码可以直接使用 Node、文件或网络能力产生副作用，不必调用任何常规工具，因此 `run_code` 默认整体拦截，不能作为绕过门控的通道。请在“标准模式”（原生工具预设）中使用，或发送 `/clarify off` 临时关闭。
- **临时开关不持久化**：`/clarify off`、`/clarify skip` 和门控状态保存在当前进程内；DSH 重启或插件重载后恢复默认开启，并按新任务重新评估。
- **手动改写配置**：若把 `readonlyTools` 配置为包含写入或终端工具，这些工具会在解锁前被放行；请只加入可信的只读工具。
- **最终确认卡片不是 `ask_user_question` 工具调用**：它由 `clarify_gate` 直接通过 DSH 原生 `userQuestions` 服务发起；关闭卡片会取消这次确认并保持锁定，重新请求即可再次显示。
- **英文元数据仅用于插件目录**：当前运行期提示词、提问/确认卡片选项、命令回复为简体中文；英文 `meta.description` 已明确说明这一点。

## 文件

- `index.js`：DSH Host 插件入口（提示词、门控监听、`clarify_gate` 工具、`/clarify` 命令）。
- `gate-core.js`：可独立测试的纯状态机。
- `cordis.patch.yml`：bundle 声明及默认配置。
- `locale/zh.json`、`locale/en.json`：插件管理页面元数据。
- `icon.svg`：原始插件图标。
- `test/gate-core.test.mjs`：状态机单元测试。
