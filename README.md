# Agent Sync Board

跨电脑（Home Mac / Work Mac）与多 AI 客户端（Codex / Antigravity / WorkBuddy / Claude Code / Cursor）的共享 Skills、全局规则与定时任务看板，同时支持本机只读运行与 Vercel 云端只读实时同步。

## 克隆位置（建议双机统一）

```sh
gh repo clone lukecao7/agent-sync-board ~/.local/share/agent-sync-board
```

## 本机启动

零外部依赖，仅需系统自带 Python 3.11+：

```sh
cd ~/.local/share/agent-sync-board
python3 start.py
```

打开 <http://127.0.0.1:4391> 查看本机与 `sync-ledger` 跨电脑状态。

## 上报本机脱敏状态至 `sync-ledger`

```sh
python3 publish_ledger.py
```

## 云端部署（Vercel）

```sh
python3 build_cloud_bundle.py
cd cloud && npx --yes vercel deploy --prod --yes
```

在 Vercel 项目环境变量配置 `BOARD_PASSCODE`（访问口令）和 `GITHUB_READ_TOKEN`（仅限 `lukecao7/codex-workbuddy-skills` 的只读 Fine-Grained Token）即可启用口令保护与 GitHub 实时同步。

## 自动化测试

```sh
python3 -m unittest discover -s . -p "test_*.py" -v
cd cloud && npm test
```
