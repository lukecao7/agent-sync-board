export const DEFAULT_BOARD_ORIGIN = "https://agentsync.vip";

export function resolveRequestOrigin(req) {
  const host = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "").trim();
  if (!host || host.startsWith("localhost") || host.startsWith("127.0.0.1")) {
    return DEFAULT_BOARD_ORIGIN;
  }
  const proto = String(req?.headers?.["x-forwarded-proto"] || "https").split(",")[0].trim();
  return `${proto}://${host}`.replace(/\/$/, "");
}

export function buildPublicPrompts(boardOrigin = DEFAULT_BOARD_ORIGIN, repoName = null) {
  const origin = String(boardOrigin || DEFAULT_BOARD_ORIGIN).replace(/\/$/, "");
  const repoPlaceholder = repoName || "<你的GitHub用户名>/agent-sync-data";
  return {
    install_single: [
      "请帮我安装或覆盖升级 Agent Sync 本机看板（免费使用，纯本地运行，本机脚本透明可读，新用户不需要 GitHub 也不需要设密码）：",
      "",
      `1. 运行官方一键安装 / 升级命令：\`curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}\``,
      "   - 若本机已安装过旧版，会自动停止旧服务、清理旧版脚本与前端缓存并覆盖升级到最新版，同时完整保留原有跨电脑 GitHub 仓库绑定、设备标识与仅本机规则（原本已连远程电脑的重装后自动保持跨端连接）；",
      "   - 仅使用系统自带 Python 3，安装开机自启服务（仅监听 127.0.0.1:4392），不上传任何提示词正文或密钥；",
      "   - 自动发现本机已安装的 AI 工具（Claude Code、Cursor、Codex、Antigravity、WorkBuddy、OpenClaw、Hermes、OpenCode、Windsurf），自动保护含内网地址、凭据或内部依赖的技能为「仅本机保留」，不修改任何现有文件。",
      "2. 完成后用浏览器打开 `http://127.0.0.1:4392`，简短告诉我是否完成旧版覆盖升级、当前模式（单机 / 跨电脑）、已连接的远程电脑，以及检测到的 AI 工具和技能数量。",
    ].join("\n"),
    enable_cross_device: [
      "请帮我为 Agent Sync 开启跨电脑 GitHub 同步（仅使用我自己账号下的私有仓库，无需部署 Vercel）：",
      "",
      "1. 检查 `gh auth status`；若未登录，引导我在浏览器点一次完成 `gh auth login`。",
      "2. 在我自己的 GitHub 账号下创建一个私有仓库（如 `agent-sync-data`，已有则复用），并运行：",
      "   `python3 ~/.agent-sync/bin/agent_sync_helper.py --bind-github <我的GitHub用户名>/agent-sync-data`",
      "3. 绑定完成后刷新 `http://127.0.0.1:4392`，并告诉我第 2 台电脑绑定用的仓库名。",
    ].join("\n"),
    join_second_device: [
      `请把这台电脑接入我的 Agent Sync 跨电脑同步看板（私有仓库 \`${repoPlaceholder}\`）：`,
      "",
      `1. 若本机未安装，先运行：\`curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}\``,
      `2. 确认 \`gh auth status\` 已登录后，执行绑定：\`python3 ~/.agent-sync/bin/agent_sync_helper.py --bind-github ${repoPlaceholder}\``,
      "3. 完成后打开 `http://127.0.0.1:4392`（不会自动覆盖本机已有文件），告诉我检测结果。",
    ].join("\n"),
    uninstall_command: "python3 ~/.agent-sync/bin/uninstall_helper.py",
  };
}

export function buildDemoBoard(boardOrigin = DEFAULT_BOARD_ORIGIN) {
  const now = "2026-12-10T10:30:00+08:00";
  const primaryClients = [
    { id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" },
    { id: "cursor", name: "Cursor", installed: true, rules_status: "drifted" },
    { id: "codex", name: "Codex", installed: true, rules_status: "synced" },
    { id: "antigravity", name: "Antigravity", installed: true, rules_status: "synced" },
  ];
  const secondaryClients = [
    { id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" },
    { id: "cursor", name: "Cursor", installed: true, rules_status: "synced" },
    { id: "codex", name: "Codex", installed: true, rules_status: "drifted" },
  ];

  const rulesDigest = [
    {
      topic: "表达与语言",
      items: [
        "默认使用简体中文回答，先给结论再给必要依据，删掉不推进内容的客套话。",
        "用普通语言解释技术方案，涉及取舍时明确列出成本与边界。",
      ],
    },
    {
      topic: "协作与授权",
      items: [
        "常规且可逆的改动自行推进；涉及外部发布、删除数据或产生费用的操作先给预览再确认。",
      ],
    },
    {
      topic: "工程与交付",
      items: [
        "优先采用最简根因修复，不在错误逻辑上打补丁；提交前运行对应测试并验证真实产物。",
      ],
    },
  ];

  const homeDevice = {
    schema_version: "2.0",
    device: {
      id: "demo-macbook-pro",
      display_name: "Personal Mac",
      short_label: "Personal Mac",
      platform: "macOS · arm64",
    },
    timestamps: { scanned_at: now, last_local_rules_align_at: "2026-12-10T09:15:00+08:00" },
    repo: { enabled: false, name: "example/agent-sync-data" },
    rules: {
      canonical_source: { sha256_short: "demo9a8b7c6d", mtime: "2026-12-10T09:15:00+08:00", in_git_repo: true },
      all_installed_targets_synced: false,
      digest: rulesDigest,
    },
    clients: primaryClients,
    skills: [
      {
        name: "ui-design-system",
        description: "网页与数据看板的统一配色、字号与交互排版规范",
        category: "visual",
        category_label: "视觉与设计",
        scope: "shared",
        content_sha_short: "a1b2c3d4e5",
        mtime: "2026-12-10T09:20:00+08:00",
        github_synced: true,
        mounts: { claude_code: "symlink_ok", cursor: "symlink_ok", codex: "symlink_ok", antigravity: "symlink_ok" },
      },
      {
        name: "plain-writing",
        description: "中文方案与文档的去套话、说人话润色规范",
        category: "writing",
        category_label: "表达与文档",
        scope: "shared",
        content_sha_short: "f6e5d4c3b2",
        mtime: "2026-12-09T21:40:00+08:00",
        github_synced: true,
        mounts: { claude_code: "symlink_ok", cursor: "outdated", codex: "symlink_ok", antigravity: "symlink_ok" },
        mount_versions: { cursor: { sha: "old1111111", mtime: "2026-12-04T14:00:00+08:00" } },
      },
      {
        name: "code-review-checklist",
        description: "代码提交前的边界条件、安全与性能自检清单",
        category: "engineering",
        category_label: "研发与工程",
        scope: "shared",
        content_sha_short: "c9d8e7f6a5",
        mtime: "2026-12-09T18:10:00+08:00",
        github_synced: true,
        mounts: { claude_code: "symlink_ok", cursor: "symlink_ok", codex: "symlink_ok", antigravity: "missing" },
      },
      {
        name: "git-release-flow",
        description: "一键跑单测、核对变更并生成规范化 Release Notes",
        category: "workflow",
        category_label: "工作流与效率",
        scope: "shared",
        content_sha_short: "b7a6958473",
        mtime: "2026-12-10T10:05:00+08:00",
        github_synced: false,
        mounts: { claude_code: "symlink_ok", cursor: "symlink_ok", codex: "symlink_ok", antigravity: "symlink_ok" },
      },
      {
        name: "internal-deploy-helper",
        description: "内网发布流水线与灰度环境检查助手",
        category: "local_only",
        category_label: "仅本机保留",
        scope: "local_only",
        sensitivity: {
          local_only: true,
          auto_detected: true,
          reasons: ["internal_network", "internal_policy"],
          reason_summary: "包含企业内网域名或私有 IP 地址；内容声明仅限内部使用",
        },
        content_sha_short: "e1e2e3e4e5",
        mtime: "2026-12-08T16:30:00+08:00",
        github_synced: false,
        mounts: { claude_code: "symlink_ok", cursor: "symlink_ok", codex: "missing", antigravity: "symlink_ok" },
      },
    ],
    automations: [
      {
        id: "demo-daily-dep-audit",
        agent: "codex",
        agent_label: "Codex",
        short_name: "每日依赖安全巡检",
        short_desc: "每天早上自动检查常用仓库依赖是否存在高危漏洞并生成简报",
        status: "ACTIVE",
        one_time: false,
        schedule_human: "工作日 09:00",
        last_run_at: "2026-12-10T09:00:12+08:00",
        syncs_github: false,
      },
      {
        id: "demo-weekly-cache-clean",
        agent: "codex",
        agent_label: "Codex",
        short_name: "每周本机缓存清理",
        short_desc: "每周日只读盘点大于 1 GB 的可重建构建缓存并给出清理建议",
        status: "ACTIVE",
        one_time: false,
        schedule_human: "每周日 20:00",
        last_run_at: "2026-12-06T20:00:05+08:00",
        syncs_github: false,
      },
      {
        id: "com.agentsync.helper",
        agent: "macos",
        agent_label: "macOS 后台",
        short_name: "Agent Sync 本机助手",
        short_desc: "常驻提供本地看板界面并实时检测各 AI 工具配置状态",
        status: "ACTIVE",
        one_time: false,
        schedule_human: "开机自启 / 实时响应",
        last_run_at: now,
        syncs_github: false,
      },
    ],
  };

  const workDevice = {
    schema_version: "2.0",
    device: {
      id: "demo-work-mac",
      display_name: "Work Mac",
      short_label: "Work Mac",
      platform: "macOS · arm64",
    },
    timestamps: { scanned_at: "2026-12-10T09:45:00+08:00" },
    repo: { enabled: true, name: "example/agent-sync-data" },
    rules: {
      canonical_source: { sha256_short: "demo9a8b7c6d", mtime: "2026-12-10T09:15:00+08:00", in_git_repo: true },
      all_installed_targets_synced: false,
      digest: rulesDigest,
    },
    clients: secondaryClients,
    skills: [
      {
        name: "ui-design-system",
        content_sha_short: "a1b2c3d4e5",
        mtime: "2026-12-10T09:20:00+08:00",
        github_synced: true,
        mounts: { claude_code: "symlink_ok", cursor: "symlink_ok", codex: "symlink_ok" },
      },
      {
        name: "plain-writing",
        content_sha_short: "f6e5d4c3b2",
        mtime: "2026-12-09T21:40:00+08:00",
        github_synced: true,
        mounts: { claude_code: "symlink_ok", cursor: "symlink_ok", codex: "symlink_ok" },
      },
      {
        name: "code-review-checklist",
        content_sha_short: "old0000111",
        mtime: "2026-12-02T11:00:00+08:00",
        github_synced: true,
        mounts: { claude_code: "symlink_ok", cursor: "symlink_ok", codex: "symlink_ok" },
      },
    ],
    automations: [
      {
        id: "demo-work-standup",
        agent: "codex",
        agent_label: "Codex",
        short_name: "每日代码变更日报",
        short_desc: "每天下班前汇总当天 Git 提交记录生成简明工作日志",
        status: "ACTIVE",
        one_time: false,
        schedule_human: "工作日 18:30",
        last_run_at: "2026-12-09T18:30:04+08:00",
        syncs_github: false,
      },
    ],
  };

  const unifiedSkills = homeDevice.skills.map((s) => {
    const workMatch = workDevice.skills.find((ws) => ws.name === s.name);
    const byDevice = {
      [homeDevice.device.id]: {
        installed: true,
        content_sha_short: s.content_sha_short,
        mtime: s.mtime,
        github_synced: s.github_synced,
        mounts: s.mounts,
        mount_versions: s.mount_versions || {},
      },
    };
    if (workMatch) {
      byDevice[workDevice.device.id] = {
        installed: true,
        content_sha_short: workMatch.content_sha_short,
        mtime: workMatch.mtime,
        github_synced: workMatch.github_synced,
        mounts: workMatch.mounts,
      };
    }
    return {
      ...s,
      canonical_sha_short: s.content_sha_short,
      canonical_at: s.mtime,
      canonical_source: s.github_synced ? "origin/main" : "device_ahead",
      local: s,
      by_device: byDevice,
    };
  });

  const details = {
    "skill:ui-design-system": {
      title: "ui-design-system",
      subtitle: "网页与数据看板的统一配色、字号与交互排版规范",
      updated_at: "2026-12-10T09:20:00+08:00",
      markdown: "### 使用场景\n\n在构建网页界面、数据看板与组件库时自动套用统一的设计 Token 与留白比例。\n\n- 保持主色克制，以层级和对比突出关键信息\n- 表格数字使用等宽数字对齐（tabular-nums）\n- 支持窄屏与桌面端自适应",
      files: ["SKILL.md", "references/tokens.md"],
      file_count: 2,
      scope: "shared",
    },
    "skill:plain-writing": {
      title: "plain-writing",
      subtitle: "中文方案与文档的去套话、说人话润色规范",
      updated_at: "2026-12-09T21:40:00+08:00",
      markdown: "### 表达原则\n\n- 先给结论，再给必要依据\n- 每句话带来新事实、新原因或行动项\n- 用日常中文替代不必要的技术黑话",
      files: ["SKILL.md"],
      file_count: 1,
      scope: "shared",
    },
    "skill:code-review-checklist": {
      title: "code-review-checklist",
      subtitle: "代码提交前的边界条件、安全与性能自检清单",
      updated_at: "2026-12-09T18:10:00+08:00",
      markdown: "### 审查清单\n\n- 检查空值、并发与异常兜底逻辑\n- 确认无硬编码密钥与敏感路径泄露\n- 验证单元测试覆盖核心分支",
      files: ["SKILL.md"],
      file_count: 1,
      scope: "shared",
    },
    "skill:git-release-flow": {
      title: "git-release-flow",
      subtitle: "一键跑单测、核对变更并生成规范化 Release Notes",
      updated_at: "2026-12-10T10:05:00+08:00",
      markdown: "### 发布流程\n\n- 自动运行本地测试套件并确认全部通过\n- 整理本次提交的用户可见改动\n- 检查临时文件与构建产物是否清理干净",
      files: ["SKILL.md"],
      file_count: 1,
      scope: "shared",
    },
    "skill:internal-deploy-helper": {
      title: "internal-deploy-helper",
      subtitle: "内网发布流水线与灰度环境检查助手",
      updated_at: "2026-12-08T16:30:00+08:00",
      markdown: "### 示例说明：自动隐私隔离\n\n这是一个示例内部技能。当 Agent Sync 扫描到某项技能包含企业内网域名、私有 IP、凭据特征或「仅限内部使用」声明时，会自动将其标记为 **仅本机保留**：\n\n- 仍可在同一台工作电脑的不同 AI 工具之间安全对齐\n- 默认彻底禁止上传至 GitHub 私有库或远程状态账本\n- 随时可在详情顶部手动切换同步策略",
      files: ["SKILL.md"],
      file_count: 1,
      scope: "local_only",
      sensitivity: homeDevice.skills[4].sensitivity,
    },
    "rule:global-rules": {
      title: "全局协作规则（示例）",
      subtitle: "中立真源：~/.agent-sync/store/rules.md（同步时自动保留各工具独有内容）",
      updated_at: "2026-12-10T09:15:00+08:00",
      markdown: "# 协作规范\n\n- 默认使用简体中文回答，先给结论再给必要依据，删掉不推进内容的客套话。\n- 用普通语言解释技术方案，涉及取舍时明确列出成本与边界。\n- 常规且可逆的改动自行推进；涉及外部发布、删除数据或产生费用的操作先给预览再确认。\n- 优先采用最简根因修复，不在错误逻辑上打补丁；提交前运行对应测试并验证真实产物。",
      files: ["~/.agent-sync/store/rules.md"],
      file_count: 1,
    },
    "task:demo-daily-dep-audit": {
      title: "每日依赖安全巡检",
      subtitle: "Codex · 工作日 09:00",
      updated_at: "2026-12-10T09:00:12+08:00",
      markdown: "### 任务概览\n\n每天早上自动检查常用仓库依赖是否存在高危漏洞并生成简报。\n\n- 状态：运行中\n- 隐私说明：看板只展示脱敏元信息，不读取或上传完整提示词。",
      files: [],
      file_count: 0,
    },
    "task:demo-weekly-cache-clean": {
      title: "每周本机缓存清理",
      subtitle: "Codex · 每周日 20:00",
      updated_at: "2026-12-06T20:00:05+08:00",
      markdown: "### 任务概览\n\n每周日只读盘点大于 1 GB 的可重建构建缓存并给出清理建议。\n\n- 状态：运行中",
      files: [],
      file_count: 0,
    },
    "task:com.agentsync.helper": {
      title: "Agent Sync 本机助手",
      subtitle: "macOS 后台 · 开机自启 / 实时响应",
      updated_at: now,
      markdown: "### 任务概览\n\n常驻在 `127.0.0.1:4392` 提供离线看板界面并实时检测各 AI 工具配置状态。",
      files: [],
      file_count: 0,
    },
    "task:demo-work-standup": {
      title: "每日代码变更日报",
      subtitle: "Codex · 工作日 18:30",
      updated_at: "2026-12-09T18:30:04+08:00",
      markdown: "### 任务概览\n\n每天下班前汇总当天 Git 提交记录生成简明工作日志。",
      files: [],
      file_count: 0,
    },
  };

  const state = {
    generated_at: now,
    runtime_mode: "demo",
    data_source: "public_demo",
    is_demo: true,
    cross_device_enabled: false,
    github_enabled: false,
    board_origin: boardOrigin,
    repo: { enabled: false, name: "example/agent-sync-data" },
    local_device: homeDevice,
    devices: [homeDevice, workDevice],
    cross_device_diff: {
      rules_baseline: {
        canonical_sha_short: "demo9a8b7c6d",
        canonical_at: "2026-12-10T09:15:00+08:00",
        canonical_source: "origin/main",
        in_origin_main: true,
      },
      unified_skills: unifiedSkills,
    },
    prompts: buildPublicPrompts(boardOrigin),
  };

  return { state, details };
}
