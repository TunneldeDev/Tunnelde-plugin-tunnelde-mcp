# Tunnelde MCP

Expose explicitly approved SSH sessions, local/remote folders and background tasks to a local MCP client. The plugin ships a dependency-free Streamable HTTP server and a Node stdio bridge. Install the package through Tunnelde's plugin manager; no package installation scripts or npm dependencies are run.

Requires Node.js 22 or newer and a Tunnelde build exposing `tools.invoke`, `tools.cancel`, `tools.revokeClient`, background tasks, plugin secrets and events. Older hosts fail initialization with an upgrade message. The plugin does **not** listen automatically after installation or restart.

## Setup

1. Approve the plugin's requested host permissions and open **MCP Access**.
2. Create a named client. The default mode is **Ask before changes**. Select every saved host it may connect and every existing SSH session it may use, plus any local folders. Empty selections deny access. Local paths must be absolute. Each client also gets a unique endpoint slug (see below). The token is shown once; only its SHA-256 digest is persisted.
3. Copy the displayed client token and configuration snippet immediately: the plaintext token is shown only in that command result. Losing a token requires revoking the client and creating a new one.
4. Explicitly start the listener. The default endpoint is `http://127.0.0.1:47691/mcp`; change the port before starting if needed. Keep Tunnelde running.
5. Configure your MCP client using either direct HTTP or the stdio bridge below. After changing a client's host/session access, reconnect the MCP client. Reopening Tunnelde requires explicitly starting the listener again.

Clients appear in a table with their endpoint, approval mode and scope counts. Choose a client in the selector below the table and click **Load selected client** to edit its access. The view updates the host and session choices every 15 seconds while open, and reloads immediately after a successful management action. A manual refresh control remains available; older Tunnelde builds that do not support automatic view refresh can still be refreshed manually. Local folders are entered one absolute path per line. Each allowed session can have its own remote folder. A successful connection to an approved saved host adds that new session to the client's scope; remote file access still needs an explicitly configured folder for that session. Distinct clients can have different scopes, slugs and modes.

On a Tunnelde host that does not advertise `view.fields` with `multiselect` (see `api.describe`), the view falls back to one Allowed/Denied switch per host and per session. The stored scope is the same; the switches are chunked to respect the host's form limits.

## Endpoint slugs

Every client has a lowercase slug (letters, digits and hyphens, at most 32 characters). Its endpoint is `http://127.0.0.1:<port>/mcp/<slug>`, and the slug is also the `mcpServers` key in the generated configuration snippet:

```json
{
  "mcpServers": {
    "remotemcp": {
      "url": "http://127.0.0.1:47691/mcp/remotemcp",
      "headers": { "Authorization": "Bearer <client-token>" }
    }
  }
}
```

`/mcp` remains a valid base endpoint for every token, so existing configurations keep working. A request to `/mcp/<slug>` is accepted only with a token belonging to that slug; a different slug returns 404. Changing a slug changes the URL, so update the MCP client configuration. The slug is not a credential: the bearer token is still required.

## HTTP client configuration

For MCP clients supporting Streamable HTTP and static authorization headers:

```json
{
  "mcpServers": {
    "tunnelde": {
      "url": "http://127.0.0.1:47691/mcp",
      "headers": { "Authorization": "Bearer <client-token>" }
    }
  }
}
```

Client configuration keys vary by application; use its documented Streamable HTTP transport settings. The service uses manually provisioned local bearer tokens, not OAuth discovery or remote account sign-in. Clients requiring an OAuth flow should use the stdio bridge. Never put the token in the URL, a shared file, or source control.

## Stdio bridge

Point the MCP client at the **installed plugin's** `bridge.mjs`, using a trusted Node.js 22+ executable. Substitute actual absolute paths:

```json
{
  "mcpServers": {
    "tunnelde": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/installed/tunnelde-mcp/bridge.mjs"],
      "env": {
        "TUNNELDE_MCP_URL": "http://127.0.0.1:47691/mcp",
        "TUNNELDE_MCP_TOKEN": "<client-token>"
      }
    }
  }
}
```

The bridge reads UTF-8 JSON-RPC lines from stdin and writes only MCP JSON-RPC lines to stdout; diagnostics go to stderr. It forwards initialization, notifications, cancellation and tool requests over the authenticated local HTTP connection. It never starts a second SSH client or server. It closes its HTTP session when stdin ends. `TUNNELDE_MCP_URL` may be `/mcp` or the client's `/mcp/<slug>` endpoint. A native Tunnelde CLI may replace the Node bridge with the same `TUNNELDE_MCP_URL` and `TUNNELDE_MCP_TOKEN` environment contract, but the Node plugin still requires its approved runtime.

When the native helper is installed, use its actual executable path instead of Node:

```json
{
  "command": "/absolute/path/to/tunnelde-agent",
  "args": ["--mcp-stdio"],
  "env": {
    "TUNNELDE_MCP_URL": "http://127.0.0.1:47691/mcp",
    "TUNNELDE_MCP_TOKEN": "<client-token>"
  }
}
```

On Windows, the executable is `tunnelde-agent.exe`. The native bridge avoids a Node dependency in the MCP client's subprocess; the server plugin inside Tunnelde still uses the approved Node runtime. Both bridges have been checked with the official MCP TypeScript SDK 1.32.2 using real initialization, tool listing and tool execution.

## Approval modes

| Mode                           | Behavior                                                                                                                                                                                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask before changes (`ask`)     | Read tools run within scope. Each command or mutation requires Tunnelde's own confirmation.                                                                                                                                                    |
| Independent review (`approve`) | An independently configured model reviews the exact method, arguments and scope. An explicit valid approval permits execution. Denial, uncertainty, missing credentials, timeout or malformed output returns to Tunnelde's human confirmation. |
| Full within scope (`full`)     | Tools run automatically after host permission and scope checks. Selecting this mode requires an explicit warning confirmation.                                                                                                                 |
| Read only (`readOnly`)         | Only fixed read tools are listed or callable. Shell commands, process creation and mutations are rejected even when a client requests them directly.                                                                                           |

The HTTP client cannot select or override mode, scope or review results. Every execution goes through `tools.invoke`; the HTTP server never calls the underlying SSH/file execution APIs directly. Tunnelde rechecks permissions and resolves paths before execution. Existing host-key confirmation is preserved.

**Scope is not an operating-system sandbox.** File API paths are constrained to approved roots, and tasks require an approved working directory. Executable programs and shell commands can access anything permitted to that local or remote OS user; their arguments are not confined to the working directory. Giving command execution to a session is substantial access. Use read-only mode if commands must never run. Node extensions themselves run with the current OS user's privileges; host grants control exposed API access, not arbitrary Node filesystem/network access.

## Independent reviewer and privacy

Optional reviewer settings accept an OpenAI-compatible base URL, model and API key. The key is stored exclusively through Tunnelde's plugin-isolated OS keyring; it is never rendered again or persisted in ordinary plugin settings. An empty key field retains an existing key. Clearing both URL and model disables review and deletes that key.

Review sends the exact command or file content in the tool arguments, plus the approved scope, to the model service you choose. Configure an appropriate trusted endpoint if this data is sensitive. HTTPS is required except for explicit loopback HTTP model services. Redirects are rejected. Reviews have a 15-second deadline and a 64-KiB response limit. Only a strict JSON boolean and nonempty reason are accepted; failures ask the user. Tool output and model output remain untrusted data.

## Available tools

Tool names use `tunnelde_` followed by the host method with dots replaced by underscores. Each publishes its complete JSON Schema and MCP read-only/destructive annotations:

- Saved host metadata: `hosts.snapshot`.
- SSH: `sessions.list`, `sessions.connect`, `sessions.disconnect`, `sessions.exec`.
- Local files: `files.local.home`, `list`, `readText`, `writeText`, `createFile`, `mkdir`, `rename`, `copy`, `delete`.
- Remote files: `files.sftp.list`, `readText`, `writeText`, `createFile`, `mkdir`, `rename`, `copy`, `delete`.
- Transfers: `files.upload`, `files.download`, `files.transferStatus`, `files.cancelTransfer`.
- Background processes: `tasks.start`, `tasks.list`, `tasks.status`, `tasks.readOutput`, `tasks.cancel`.

Long-running processes return a task ID; poll status and sequenced output instead of holding a request open. A transfer ID means a transfer was started, not completed; poll transfer status. The plugin isolates task IDs and transfer IDs between its clients in addition to the host's plugin/runtime isolation. No settings, clipboard, private-key, password, keyring, generic host-call, raw terminal-input or arbitrary plugin-invocation MCP tool is exposed.

Requested permissions are `network`, `secrets`, `hosts.read`, `sessions.read`, `ssh.exec`, `process.exec`, `fs.read`, `fs.write`, `sftp.read` and `sftp.write`. Secrets are used only for this plugin's independently configured reviewer key. `process.exec` enables explicitly approved local background commands; remote tasks use `ssh.exec`. Permissions can be denied or revoked in Tunnelde, causing the affected tool calls to fail.

## Revocation and stopping

Revoking a client requires confirmation. It immediately blocks its token, closes its sessions, cancels its pending host requests and attempts to cancel its known active tasks and transfers. Changing a client's host, session or local-folder access closes the existing sessions and cancels its running tasks before applying the new scope; renaming a client or changing its slug does not. Remote-folder changes apply to new calls without closing sessions. Stopping the listener cancels active work for all clients. Restricted mode, disabling/revoking the extension or closing Tunnelde terminates the plugin process and its listening socket; the host also cancels runtime-owned work. Completed changes cannot be undone, and remote process termination depends on SSH server signal support. Revoke a leaked client token instead of merely deleting it from an MCP client's settings.

## Transport and limits

- Implements MCP versions `2025-11-25`, `2025-06-18` and `2025-03-26` using JSON-response Streamable HTTP. The endpoint returns 405 to GET because it does not offer a standalone SSE stream. The deprecated pre-2025 HTTP+SSE transport is not implemented.
- Loopback IPv4 binding only, with exact Host and Origin checks, a distinct bearer token per client, secure session UUIDs, token-to-session binding and protocol-version validation. The accepted path is `/mcp` or `/mcp/<client-slug>`, with an optional trailing slash; a slug that does not match the token's client returns 404. Non-browser local clients may omit Origin; supplied Origins must be the server's own loopback origin. Cross-origin browser clients and proxy forwarding are deliberately unsupported.
- Accepted notifications receive HTTP 202 without a response body. MCP initialization must complete before tools are used. DELETE closes the client's session. Session IDs expire after 30 minutes of inactivity and are never used as authentication credentials.
- At most 32 configured clients, 64 sessions overall, 8 sessions per client, 16 pending tool calls overall, 4 per client and 256 tracked tasks/transfers of each kind per listener. Requests are at most 256 KiB and results are limited to 900 KiB before encoding. Host services have their own stricter limits. Shrink or split large requests; do not retry a mutation merely because a response was lost.
- `notifications/cancelled` is routed only to the originating session's active request. Network disconnection alone is not interpreted as cancellation. Explicitly cancel or revoke if work must stop.
- No SSE notifications, server-initiated sampling, roots negotiation, resource subscriptions, prompts, OAuth or external network listening is advertised.

Protocol references: [MCP transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), [tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools), and [lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle).

## Development verification

```sh
npm ci --ignore-scripts
npm run verify
```

Tests start real loopback HTTP sockets and a real stdio bridge subprocess. They cover negotiation, authentication, Host/Origin rejection, session binding/expiry, malformed input, fixed tool schemas, caller-approval spoofing, read-only denial, review fallback, cancellation, revocation confirmation, per-client slugs and task/transfer isolation, multiselect scope preservation, socket shutdown and key handling. The bundled `lib/tunnelde-plugin.mjs` is a self-contained copy of the SDK stdio client, included because installed plugins do not resolve dependencies.

## 中文说明

此插件为本地 MCP 客户端提供受限的 SSH、文件与后台任务访问。安装后不会自动监听：请在 **MCP 访问** 页面创建客户端，选择审批模式、允许的主机和会话（多选）、本地目录（每行一个绝对路径）以及每个会话的远程目录，保存仅显示一次的密钥，再手动开启监听。客户端会以表格显示；在表格下选择客户端并点击“载入所选客户端”后即可编辑。页面打开时每 15 秒自动更新主机、会话和监听状态，管理操作成功后立即刷新。旧版 Tunnelde 若不支持自动视图刷新，仍可使用手动刷新控件。默认采用“更改前询问”；“只读”模式禁止任何命令和写入。“独立 AI 审核”只使用您单独配置的审核模型，不接受请求客户端自报的批准；未明确批准时转回应用内确认。

每个客户端有独立的 slug，端点地址为 `http://127.0.0.1:<端口>/mcp/<slug>`，slug 同时作为生成配置片段里的 `mcpServers` 名称；`/mcp` 仍可作为通用地址使用。修改 slug 后需要同步更新 MCP 客户端配置。slug 不是凭据，仍然需要 Bearer 密钥。若 Tunnelde 版本不支持 `multiselect` 字段，页面会回退为逐主机/逐会话的“允许/禁止”开关，存储的范围保持一致。

HTTP 客户端需要配置 Authorization Bearer 头；不支持静态头或需要 stdio 的客户端，可使用随插件提供的 `bridge.mjs`，通过 `TUNNELDE_MCP_URL` 和 `TUNNELDE_MCP_TOKEN` 环境变量连接。独立审核器密钥存储在系统密钥库；审核会将完整工具参数发送至您选择的服务。客户端密钥只保存哈希，不会在页面重新显示。

文件 API 的路径受所选根目录约束，但执行的程序和 SSH 命令仍拥有对应操作系统用户的权限，工作目录不是系统沙箱。禁止执行命令时请使用只读模式。撤销客户端需要确认，确认后会立即阻止其密钥、关闭会话并取消活动工作；修改主机/会话/本地目录范围会关闭会话并取消正在运行的任务，改名或改 slug 不会。已完成的更改不可回滚。受限模式、停用插件及关闭应用会停止插件监听。应用重启后需重新开启监听。

## Independent development

`npm ci --ignore-scripts` → `npm run build` → `npm run verify` → `npm run package`. Push a matching `vX.Y.Z` tag to publish this plugin independently. The Hub distributes the release URL and SHA-256; it does not build this package.
