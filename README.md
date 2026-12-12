# Agent Sync

免费的多 AI 客户端 Skills、全局协作规则与定时任务同步看板（本机安装脚本透明可读）。

- **单机免登录开箱即用**：无需注册账号、无需密码、无需 GitHub，纯本地运行（`http://127.0.0.1:4392`），离线秒开。
- **主流 AI 工具原生适配**：自动识别本机已安装的 Claude Code、Cursor、Codex、Antigravity、WorkBuddy、OpenClaw、Hermes、OpenCode、Windsurf（Orca 自动复用 Claude Code / Codex / OpenCode 目录；其他工具支持在 `~/.agent-sync/config.json` 自定义扩展）。
- **公司敏感技能自动保护**：基于内网域名、私有 IP、凭据特征与内部声明等通用规则，自动将内部技能设为「仅本机保留」——支持在本机不同 AI 工具间安全对齐，默认彻底禁止上传至 GitHub。
- **渐进式跨电脑同步**：有双机需求时再绑定自己的 GitHub 私有库，无需自己部署 Vercel；也支持手机或未装助手的浏览器直连自己的 GitHub 只读查看（凭据仅存浏览器本地，可选本机口令加密）。

## 快速安装（macOS 和 Python 3）

直接把下面命令（或网页上的安装 Prompt）交给任意 AI 工具，或在终端执行：

```sh
curl -fsSL https://agentsync.vip/install/install.py | python3 - --base-url https://agentsync.vip
```

[首页](https://agentsync.vip/)会检查本机助手。检测成功后进入[我的看板](https://agentsync.vip/board)，未检测到或浏览器未授权时进入[新手页](https://agentsync.vip/start)。直接打开新手页只展示安装入口和示例数据。已安装的用户可以点击「我的看板」重新连接，或直接打开 <http://127.0.0.1:4392/>。

看板检测到本机助手有新版时会显示当前版本和目标版本。点击「复制升级指令词」，把内容发给这台 Mac 上能运行终端命令的 Agent。升级完成后刷新看板，提示会自动消失。

若 macOS 拒绝 AI 工具管理开机启动项，请在系统「终端」执行上面的安装命令。安装器会检查运行版本、设备编号、页面资源和看板数据。返回 `ok` 与 `health_ok` 均为 `true` 才表示已启动。

### 扫描和版本差异

「扫描」显示上次读取本机数据的时间。网页静置时不轮询，切回窗口、浏览器标签页或看板栏目时，最近 60 秒内的结果会直接复用。点击刷新按钮可立即重扫。

从 2.3.0 起，助手在本机比对公共规则和同名技能的文件内容。发现不同版本时，先保留各份文件，批量上传也会跳过冲突项。点击「查看整合建议」或技能旁的「有差异」，可复制只含本机路径和操作要求的指令词，交给自己选择的 Agent。指令词要求它先给出一份方案，等你同意后再改。Agent Sync 不会自动调用模型。所选 Agent 可能使用云端模型，处理敏感文件前请确认其数据使用方式。

### 卸载助手

```sh
python3 ~/.agent-sync/bin/uninstall_helper.py
```

卸载只会停止并移除本机助手，完整保留各 AI 工具原有 Skills、规则文件和 `~/.agent-sync/backups/` 备份。

## 开启跨电脑同步（可选）

单机使用无需 GitHub。每台参与同步的 Mac 都需要 Git、GitHub CLI 和同一个 GitHub 账号。首次连接时在浏览器授权即可，聊天中无需提供密码或令牌。

1. 在第一台 Mac 的个人看板点击「添加电脑」，把提示词交给本机 AI。助手运行 `python3 ~/.agent-sync/bin/agent_sync_helper.py --connect-github`，识别账号并创建或复用私有仓库 `agent-sync-data`。
2. 连接成功后再点「添加电脑」。把新提示词发给另一台 Mac 的 AI。它会按需安装或升级助手，执行 `--join-github` 并带上第一台电脑的仓库名。只有核实本机写入并读到其他设备的记录后，才报告接入成功。
3. 在设备菜单中选择「修改本机名称」。默认跟随 Mac 电脑名，可随时改名或恢复默认。每台电脑在自己的看板上修改，设备编号保持不变。

设备名、工具、任务概况及可共享技能的名称、说明和版本等状态会自动写入 GitHub 私有仓库。技能文件和全局规则由用户预览确认后上传或拉取。定时任务只展示状态。「仅本机」技能不进入设备记录。需要在未安装助手的浏览器查看状态时，可在连接页选择「远程只读查看」。

### 删除和恢复已同步的技能

- 在技能详情中确认「删除并同步到 GitHub」，助手移走本机副本并在私有仓库记录删除前的版本。其他电脑会保留文件，直到在「查看待处理」中手动确认「同步删除」。未上传的本地修改会阻止删除。
- 在「已删除的技能」中选择「恢复」，助手从删除前的 Git 版本恢复本机和 GitHub。其他电脑按需拉取。没有固定的保留天数，能否恢复取决于 GitHub 历史是否仍然可读。
- 2.2 版也会检查由助手实际上传或拉取的共享技能目录。仅当管理目录可读、该技能目录已消失、本机仍有指向原目录的失效链接、远程版本未变化，并且两次扫描相隔至少 30 秒时，才自动同步外部删除。默认后台每 5 分钟检查一次。取消单个工具的链接或卸载工具不会触发删除。

## 站长部署与站内反馈配置（Vercel）

```sh
python3 build_cloud_bundle.py
cd cloud && npx --yes vercel deploy --prod --yes
```

公开版默认**无需配置口令环境变量**（免登录直接展示交互式示例看板）。如需启用站内免登录反馈弹窗推送，在 Vercel 环境变量配置以下任一或全部通道：

- **飞书机器人推送**：`FEISHU_WEBHOOK_URL`（可选配签名密钥 `FEISHU_WEBHOOK_SECRET`）
- **GitHub Issue 自动建单**：`FEEDBACK_GITHUB_REPO`（如 `owner/repo`）+ `FEEDBACK_GITHUB_TOKEN`（公开仓库默认隐藏用户联系方式，若为私有反馈库可设 `FEEDBACK_GITHUB_PRIVATE=1`）
- **自定义域名白名单**：`FEEDBACK_ALLOWED_ORIGINS`（逗号分隔，方便本机页面跨域提交反馈）

## 自动化测试

```sh
python3 -m unittest discover -s . -p "test_*.py" -v
cd cloud && npm test
```
