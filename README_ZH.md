<div align="center">

![BlindFill banner](./assets/banner.jpg)

# BlindFill

**面向 AI 编程 Agent 的零接触隐私盲填系统**

[English](https://github.com/Lappio/blindfill) · **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg)](https://nodejs.org/)
[![Protocol: MCP](https://img.shields.io/badge/Protocol-MCP%20%2B%20MCP%20Apps-38BDF8.svg)](https://modelcontextprotocol.io/)
[![Co-Created with Antigravity](https://img.shields.io/badge/Co--Created%20with-Antigravity-6366F1.svg)](https://antigravity.google/)

*让 AI Agent 通过本地安全表单向你索取 API Key、Token、邮箱和隐私配置——明文直接落盘，Agent 全程零接触。*

</div>

---

## 为什么做这个项目？

在与 AI 编程 Agent（**Antigravity**、**Claude Code**、**Codex CLI** 等）协作时，处理 API Key 或个人隐私配置往往两难：

- **直接粘贴到聊天框** → 明文进入模型上下文、对话历史与日志，存在泄露风险。
- **自己手动找 `.env` / JSON / YAML 编辑** → 打断开发心流、容易拼错键名，且 Agent 事后仍可能误用 `read_file(".env")` 或 `cat .env` 读回明文。

**BlindFill** 把 **“Agent 提出字段需求”** 和 **“用户填写密钥明文”** 拆成两条物理隔离通道：

1. Agent 调用 `blindfill_request_form`，**只传字段名、类型、说明和目标文件路径**。
2. 你在带密码掩码的盲填表单中填写（Antigravity 内直接渲染对话内嵌卡片 / 侧边栏面板；Claude Code、Codex 与终端自动弹出一次性 `127.0.0.1` 本地网页）。
3. 明文直接安全落盘（`0600` 权限、自动加入 `.gitignore`），可选同步到 macOS 钥匙串；Agent 只收到脱敏后的“哪些键名已保存”确认。

---

## 架构总览

```mermaid
flowchart TB
  subgraph Agents["任意 AI Agent 客户端"]
    AGY["Antigravity\n(MCP App 内嵌表单 / 侧边栏)"]
    OTHER["Claude Code / Codex CLI /\n其他 MCP 客户端"]
  end

  subgraph Core["BlindFill 本地核心 (Node.js + TypeScript)"]
    MCP["MCP Server\n(模型可见工具 + App 私有工具)"]
    WEB["一次性本地 Web 桥接\n127.0.0.1:随机端口 + 256-bit Token"]
    WRITER["多格式原子落盘引擎\n.env / JSON / YAML / 模板\n0600 权限 + 自动 .gitignore"]
    KC["macOS Keychain 复用层\n(com.blindfill.secrets)"]
    GUARD["PreToolUse 守卫 Hook\n平衡模式 / 轻量模式切换"]
    CFG["~/.config/blindfill/config.json"]
  end

  AGY -->|"1. request_form（仅字段定义）"| MCP
  MCP -->|"2a. 渲染沙箱 iframe 表单"| UI1["MCP App 盲填表单"]
  UI1 -->|"3a. app_submit_form\n(visibility: app，绕过模型)"| MCP
  UI1 -.->|"4a. 仅回传已保存的键名"| AGY

  OTHER -->|"1. request_form（仅字段定义）"| MCP
  MCP -->|"2b. 自动弹出一次性本地表单"| WEB
  WEB -->|"3b. POST /api/submit (CSRF Token)"| WRITER
  WEB -.->|"4b. 立即关闭端口并返回键名"| OTHER

  MCP --> WRITER
  WRITER --> KC
  WRITER --> CFG
  GUARD --> CFG
```

### 安全边界设计

| 防线 | 机制说明 |
| :--- | :--- |
| **输入物理隔离** | Antigravity 走 MCP App `visibility: ["app"]` 私有工具（模型不可见、不进入上下文）；跨 Agent Web 模式仅监听 `127.0.0.1` 随机端口 + 256-bit 随机 Token，严格校验 `Host`/`Origin`，提交或取消瞬间关闭端口。 |
| **安全落盘与不回显** | 临时文件原子写入 + `0600` 权限 + 自动幂等追加 `.gitignore`。已有值仅显示“已配置（留空保留原值）”，**绝不向前端或模型回显旧明文**。 |
| **平衡 / 轻量模式切换** | **平衡模式（默认）** 通过 `PreToolUse` Hook 拦截读取 `.env` / 受保护文件及 `cat .env`、`printenv`、`env` 等泄露命令，同时正常放行 `*.example` 模板与 `npm test` / `pytest` 等开发命令；**轻量模式** 关闭读取拦截。 |
| **防越权降级** | 模型无权调用模式切换，且 Guard Hook 保护 `~/.config/blindfill/config.json` 与 `blindfill mode lightweight` 命令，仅允许用户通过 UI 开关或个人终端切换。 |

---

## 核心能力与工具

### 泛用隐私表单 & 4 种落盘格式
- **7 种字段类型**：`secret`（密码掩码+显示切换）、`text`、`email`、`url`、`textarea`（多行私钥/PEM/隐私备注）、`select`、`boolean`。
- **4 种写入格式**：
  - `dotenv`（`.env` / `.env.local`）：原地保留原有注释、顺序和未改动字段，自动安全转义。
  - `json`：按点号路径（如 `smtp.password`、`user.email`）深度合并写入。
  - `yaml`：基于 `yaml` `parseDocument` 保留注释合并更新。
  - `template`：读取安全模板（如 `config.example.yaml`），盲填替换 `{{KEY}}` 占位符后生成真实配置。
- **macOS 钥匙串跨项目一键复用**：填表时勾选“存入钥匙串复用”后，新项目点击 **从钥匙串复用** 即可由本地后端直读落盘，连浏览器都不经过明文。

### 暴露的 MCP 工具

| 工具名 | 可见性 | 用途 |
| :--- | :--- | :--- |
| `blindfill_request_form` | `model`、`app` | Agent 请求用户盲填指定字段到目标文件。 |
| `blindfill_open_vault` | `model`、`app` | 在 Antigravity 侧边栏 `+` 菜单或左侧栏打开 BlindFill 管理面板。 |
| `blindfill_check_keys` | `model` | 只读检查目标文件中哪些键为 `set` / `missing`（零明文）。 |
| `blindfill_get_status` | `model` | 查看当前保护模式（`balanced` / `lightweight`）和受保护文件路径。 |
| `app_submit_form` | 仅 `app` | 从隔离 UI 直接提交表单落盘/存钥匙串（对大模型隐藏）。 |
| `app_set_mode` | 仅 `app` | 从 UI 顶部栏即时切换平衡/轻量模式。 |
| `app_vault_ops` | 仅 `app` | 侧边栏管理键名状态、删除 Keychain 复用项与受保护文件列表。 |

---

## 快速开始

### 方式一：直接发给你的 AI Agent（推荐）

把下面这段提示词直接复制发给 **Antigravity**、**Claude Code** 或 **Codex**，即可自动完成克隆、构建、测试与接入：

```text
请帮我从 https://github.com/Lappio/blindfill 安装并接入 BlindFill：
1. 将仓库克隆到 ~/Projects/blindfill（如已存在则拉取更新），执行 `npm install && npm run build && npm test` 确认全部测试通过；
2. 先执行 `node dist/cli.mjs setup all --dry-run`，把即将接入或修改的本地 Agent 配置（Antigravity / Claude Code / Codex）列出来给我确认；
3. 等我确认需要接入哪些 Agent 后，再执行对应的 `node dist/cli.mjs setup <target>`（会自动备份原有配置），最后运行 `blindfill status` 验证安装结果。
```

### 方式二：手动安装

#### 环境要求
- **Node.js 20+**（已在 Node 24 验证通过）
- **macOS**（Keychain 复用依赖 `/usr/bin/security`；其余 `.env`/JSON/YAML/模板落盘与本地 Web 桥接兼容常见 POSIX 环境）

#### 克隆、构建与测试

```bash
git clone https://github.com/Lappio/blindfill.git
cd blindfill
npm install
npm run build
npm test
```

#### 一键接入多 Agent

先预览合并计划（`--dry-run`），确认后一键安装：

```bash
node dist/cli.mjs setup all --dry-run
node dist/cli.mjs setup all
```

`setup all` 在修改任何现有配置文件前都会自动生成 `.bak.blindfill-*` 备份，并自动把 `blindfill` 命令软链至 `~/.local/bin/blindfill`。

---

## 客户端接入一览

| 客户端 | 安装命令 | 写入内容 |
| :--- | :--- | :--- |
| **Antigravity** | `blindfill setup antigravity` | 在 `~/.gemini/config/plugins/blindfill/` 安装完整插件（`plugin.json`、`mcp_config.json`（`--mode=mcp-app`）、`hooks.json`、`rules/AGENTS.md`、`skills/blindfill/SKILL.md`） |
| **Claude Code** | `blindfill setup claude-code` | 合并 `mcpServers.blindfill`（`--mode=web`）至 `~/.claude.json`，挂载 `PreToolUse` Hook 至 `~/.claude/settings.json`，追加规则块至 `~/.claude/CLAUDE.md` |
| **Codex CLI** | `blindfill setup codex` | 合并 `[mcp_servers.blindfill]`（`--mode=web`）至 `~/.codex/config.toml`，追加规则块至 `~/.codex/AGENTS.md` |

### 独立 CLI 用法

```bash
# 脱离任何 Agent，直接从终端弹出一次性盲填表单
blindfill fill --target .env --fields OPENAI_API_KEY,DATABASE_URL --title "项目密钥配置"

# 随时切换保护模式
blindfill mode balanced
blindfill mode lightweight

# 查看当前模式、钥匙串键名（无明文）及三端接入状态
blindfill status
```

---

## 常见问题

- **Agent 提示被禁止读取 `.env`**：说明 **平衡模式** 正在保护你的密钥。Agent 可调用 `blindfill_check_keys` 查看键是否已就绪；若确实需要放行，可在表单右上角或终端执行 `blindfill mode lightweight` 切换。
- **修改代码后 Antigravity 内嵌表单未刷新**：执行 `npm run build` 后，在 Antigravity 的 **MCP Servers** 设置中重启 `blindfill_blindfill` 服务即可。
- **Web 模式未自动拉起浏览器**：复制终端或返回信息中的 `http://127.0.0.1:<port>/fill/<token>` 手动打开即可，提交或取消后临时端口会自动关闭（默认超时 300 秒）。

---

## 开发测试与目录结构

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run build       # 构建 MCP Server、CLI、Guard Hook 与单文件 CSP 安全 HTML UI
npm test            # 运行全部 18 项隔离单元测试与集成测试
```

```text
blindfill/
├── assets/banner.jpg       # 仓库 16:9 宣传 Banner
├── scripts/build.mjs       # esbuild 构建脚本（含单文件内联 HTML UI）
├── src/
│   ├── core/               # Schema、配置管理、macOS Keychain 封装、多格式原子落盘引擎
│   ├── server/             # MCP Server（mcp-app / web / auto）与一次性本地 Web 桥接
│   ├── ui/                 # 双运行时盲填表单与 Vault 管理界面（MCP App + Web 共用）
│   ├── hook/               # 跨 Agent PreToolUse 守卫 Hook（兼容 Antigravity 与 Claude Code）
│   └── cli/                # blindfill 命令行与多 Agent 一键安装器
└── tests/                  # 基于 node:test 的隔离测试套件（writer / web-bridge / guard-hook / mcp-server）
```

---

## 共创与致谢

本项目由 **Lappio** 与 **Antigravity** 共同构建。

## 开源协议

基于 [MIT License](./LICENSE) 开源。
