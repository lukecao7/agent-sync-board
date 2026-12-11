# Agent Sync

免费的多 AI 客户端 Skills、全局协作规则与定时任务同步看板（本机安装脚本透明可读）。

- **单机免登录开箱即用**：无需注册账号、无需密码、无需 GitHub，纯本地运行（`http://127.0.0.1:4392`），离线秒开。
- **主流 AI 工具原生适配**：自动识别本机已安装的 Claude Code、Cursor、Codex、Antigravity、WorkBuddy、OpenClaw、Hermes、OpenCode、Windsurf（Orca 自动复用 Claude Code / Codex / OpenCode 目录；其他工具支持在 `~/.agent-sync/config.json` 自定义扩展）。
- **公司敏感技能自动保护**：基于内网域名、私有 IP、凭据特征与内部声明等通用规则，自动将内部技能设为「仅本机保留」——支持在本机不同 AI 工具间安全对齐，默认彻底禁止上传至 GitHub。
- **渐进式跨电脑同步**：有双机需求时再绑定自己的 GitHub 私有库，无需自己部署 Vercel；也支持手机或未装助手的浏览器直连自己的 GitHub 只读查看（凭据仅存浏览器本地，可选本机口令加密）。

## 快速安装（macOS · 仅需系统自带 Python 3）

直接把下面命令（或网页上的安装 Prompt）交给任意 AI 工具，或在终端执行：

```sh
curl -fsSL https://agentsync.vip/install/install.py | python3 - --base-url https://agentsync.vip
```

安装完成后打开 <http://127.0.0.1:4392> 即可查看本机真实看板。

### 一键彻底卸载

```sh
python3 ~/.agent-sync/bin/uninstall_helper.py
```

卸载只会停止并移除本机助手，完整保留各 AI 工具原有 Skills、规则文件和 `~/.agent-sync/backups/` 备份。

## 开启跨电脑同步（可选）

两台电脑都安装助手后，在自己账号下准备一个私有 GitHub 仓库并执行绑定：

```sh
python3 ~/.agent-sync/bin/agent_sync_helper.py --bind-github <你的GitHub用户名>/agent-sync-data
```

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
