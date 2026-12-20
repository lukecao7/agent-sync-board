# Agent Sync

免费开源（MIT）的本地 AI 客户端 Skills、全局协作规则与定时任务同步看板。无需克隆仓库，直接打开 [agentsync.vip](https://agentsync.vip/) 即可使用，本机安装脚本透明可读。

- **免装客户端 · 原生全中文 · 跨平台通用**：无需下载未签名客户端（避免 Mac「应用已损坏」提示），原生全中文界面，支持 macOS 与 Windows（免管理员权限），纯本地运行（`http://127.0.0.1:4392`），离线秒开。
- **15 款主流 AI 工具原生适配**：自动识别本机已安装的 Antigravity、Codex、WorkBuddy、Claude Code、Cursor、Trae（国际版/国内版）、豆包工作、OpenCode、Qoder（含 QoderWork）、通义灵码、Qwen Code、CoPaw、OpenClaw、Hermes、Windsurf（Orca 自动复用 Claude Code / Codex / OpenCode 目录；其他工具支持在 `~/.agent-sync/config.json` 自定义扩展）。
- **隐藏目录一览 + 按本机使用率推荐清理**：把散落在各工具隐藏目录里的 Skills 汇入一张看板，自动在本地统计各工具近 30 天真实调用频次（仅计次数，绝不上传聊天内容），一眼标出长期闲置的 Skills；支持一键勾选建议清理项并生成指令词，交给你的 Agent 先备份再彻底移除残留副本。
- **公司敏感技能自动保护**：基于内网域名、私有 IP、凭据特征与内部声明等通用规则，自动将内部技能设为「仅本机保留」——支持在本机不同 AI 工具间安全对齐，默认彻底禁止写入云盘同步目录或上传至 GitHub。
- **渐进式跨电脑同步（双通道任选）**：
  - **iCloud 云盘 / 同步文件夹模式（免翻墙）**：直接复用 Mac 自带 iCloud 云盘，或坚果云、OneDrive 等本地双向同步文件夹，无需注册 GitHub、零第三方服务器。
  - **GitHub 私有库模式**：绑定自己的 GitHub 私有仓库，带完整 Git 历史，也支持手机或未装助手的浏览器直连只读查看（凭据仅存浏览器本地，可选本机口令加密）。

## 快速安装（macOS 与 Windows 预览版，需 Python 3）

直接把下面命令（或网页上的安装 Prompt）交给任意 AI 工具，或在终端 / PowerShell 执行：

**macOS：**

```sh
curl -fsSL https://agentsync.vip/install/install.py | python3 - --base-url https://agentsync.vip
```

**Windows（预览版 · 免管理员权限）：**

```powershell
irm https://agentsync.vip/install/install.py | python - --base-url https://agentsync.vip
```

> Windows 预览版会自动使用免管理员权限的 NTFS 目录联接（Junction），并写入当前用户的 Startup 启动脚本实现无黑窗后台自启；如遇路径或同步问题欢迎在网页右上角「反馈」或 GitHub Issues 留言。

首次访问[首页](https://agentsync.vip/)会直接展示说明和示例看板，不主动弹出本地网络权限提示；已连接过本机助手的浏览器访问首页或点击右上角「我的看板」时自动进入[我的看板](https://agentsync.vip/board)，也可随时直接打开 <http://127.0.0.1:4392/>。

看板检测到本机助手有新版时会显示当前版本和目标版本。点击「复制升级指令词」，把内容发给这台 Mac 上能运行终端命令的 Agent。升级完成后刷新看板，提示会自动消失。

若 macOS 拒绝 AI 工具管理开机启动项，请在系统「终端」执行上面的安装命令。安装器会检查运行版本、设备编号、页面资源和看板数据。返回 `ok` 与 `health_ok` 均为 `true` 才表示已启动。

### 扫描和版本差异

「扫描」显示上次读取本机数据的时间。网页静置时不轮询，切回窗口、浏览器标签页或看板栏目时，最近 60 秒内的结果会直接复用。点击刷新按钮可立即重扫。

首次使用安装指令词时，Agent 会在原对话中核对本机各工具的 Skills 和全局规则。只缺少的项目可以一起补齐。出现不同版本时，先保留文件，由 Agent 给一份方案，说明会合并哪些内容、保留哪些差异。你可以确认、调整或跳过。日常升级只验证安装。看板展示状态，批量上传会跳过本机有冲突的项目。

助手按目录名匹配技能，比较参与同步的文件路径与内容，包含说明、脚本和资源。规则优先比对同步标记内的公共正文，兼容外层标题和部分工具专属段落。助手能发现差异，判断哪条约定适合你需要结合使用场景。Agent Sync 不会自动调用模型。你选择的 Agent 可能使用云端模型，处理敏感文件前请确认其数据使用方式。

如果使用终端安装、暂时跳过或日后发现新差异，随时可以把下面这段话发给自己的 Agent（助手 2.4.0 起支持）。

> 请运行 `python3 ~/.agent-sync/bin/agent_sync_helper.py --review-setup`，只读核对 Skills 和全局规则。保留专属设置和仅本机内容。给我一份建议，列明需要我决定的冲突，等我确认后再备份和修改。上传需要单独确认。

### 卸载助手

```sh
python3 ~/.agent-sync/bin/uninstall_helper.py
```

卸载只会停止并移除本机助手，完整保留各 AI 工具原有 Skills、规则文件和 `~/.agent-sync/backups/` 备份。

## 开启跨电脑同步（可选）

单机使用无需 GitHub 或云盘。需要跨电脑同步时，可在右上角设备菜单点击「开启跨电脑同步」，任选以下两种方式之一：

### 方式一：iCloud 云盘 / 同步文件夹（免翻墙 · 推荐国内用户）

无需翻墙、无需注册 GitHub、无需命令行：

1. 在看板右上角设备菜单点击「iCloud / 同步文件夹（免翻墙）」，点击一键开启 **iCloud 云盘**（或填入坚果云 / OneDrive 等本地双向同步目录）。
2. 在另一台电脑安装并打开 Agent Sync，选择同一个云盘同步目录即可自动互通（两台电脑若登录不同 Apple ID，建议两边都选坚果云或 OneDrive）。
3. 命令行同样支持：`python3 ~/.agent-sync/bin/agent_sync_helper.py --connect-folder`（默认自动检测 iCloud / OneDrive，或传入自定义目录路径）与 `--disconnect-sync`。

仅用户显式确认同步的共享技能与全局规则会写入同步文件夹；「仅本机」与公司内网敏感技能始终留在 `~/.agent-sync/store`，不会进入云盘目录。删除共享技能时会在同步目录的 `.agent-sync/trash/` 保留回收备份，支持一键恢复。

### 方式二：GitHub 私有仓库

每台参与同步的电脑都需要 Git、GitHub CLI 和同一个 GitHub 账号。首次连接时在浏览器授权即可，聊天中无需提供密码或令牌。

1. 在右上角设备菜单点击「添加电脑」，把指令词交给本机 Agent。助手运行 `python3 ~/.agent-sync/bin/agent_sync_helper.py --connect-github`，识别账号并创建或复用私有仓库 `agent-sync-data`。在原对话中确认愿意分享到私有仓库的技能和规则。
2. 连接成功后再点「添加电脑」。把新指令词发给另一台 Mac 的 Agent。它会按需安装或升级助手，执行 `--join-github` 并带上第一台电脑的仓库名。验证设备连接后，先比较仓库文件和新电脑上的版本，再由你确认要补齐和合并的项目。只有设备记录、还没上传文件的项目，需先从来源电脑分享。
3. 在设备菜单点击任意设备左侧的编辑图标即可修改名称，设备编号保持不变。本机默认跟随 Mac 电脑名，可随时改名或恢复默认；连接 GitHub 后，也可直接重命名其他已连接设备并保存到 GitHub 同步仓库。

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
