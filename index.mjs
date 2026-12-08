import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPlugin } from "./lib/tunnelde-plugin.mjs";
import { createMcpServer, createToken, tokenHash } from "./server.mjs";
import { reviewAction } from "./reviewer.mjs";

const PLUGIN_VERSION = "1.2.0";
const MODES = ["ask", "approve", "full", "readOnly"];
const STATE_KEY = "mcp.state.v1";
const REVIEW_KEY = "mcp.reviewer.apiKey";
const STATE_VERSION = 2;
const MAX_CLIENTS = 32;
const MAX_SCOPE = 64;
/** URL path segment used by one client. Kept deliberately narrow. */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const blank = () => ({
  version: STATE_VERSION,
  port: 47691,
  clients: [],
  reviewer: { baseURL: "", model: "" },
});
const text = (value, max = 500) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";
const lines = (value) =>
  (typeof value === "string" ? value : "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
function parseList(value) {
  if (value === undefined || value === null || value === "") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string")
      ? parsed
      : null;
  } catch {
    return null;
  }
}
function slugify(name) {
  const base = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return base || "client";
}
function uniqueSlug(clients, name, ignoreId) {
  const base = slugify(name);
  const taken = new Set(
    clients.filter((client) => client.id !== ignoreId).map((client) => client.slug),
  );
  let candidate = base;
  let index = 2;
  while (taken.has(candidate))
    candidate = `${base.slice(0, 27).replace(/-+$/g, "")}-${index++}`;
  return candidate;
}
function validScope(scope) {
  return (
    scope &&
    typeof scope === "object" &&
    ["sessionIds", "hostIds", "localRoots"].every(
      (key) =>
        Array.isArray(scope[key]) &&
        scope[key].length <= MAX_SCOPE &&
        scope[key].every(
          (value) => typeof value === "string" && value.length > 0 && value.length <= 32768,
        ),
    ) &&
    Array.isArray(scope.remoteRoots) &&
    scope.remoteRoots.length <= MAX_SCOPE &&
    scope.remoteRoots.every(
      (root) =>
        typeof root?.sessionId === "string" &&
        typeof root?.path === "string" &&
        root.path.startsWith("/") &&
        !root.path.split("/").includes(".."),
    )
  );
}
/** v1 stored no slug. Derive deterministic, unique slugs once and persist them. */
function migrateState(value) {
  const next = structuredClone(value);
  next.version = STATE_VERSION;
  const used = new Set();
  for (const client of next.clients) {
    const base =
      typeof client.slug === "string" && SLUG_PATTERN.test(client.slug)
        ? client.slug
        : slugify(client.name || "client");
    let candidate = base;
    let index = 2;
    while (used.has(candidate))
      candidate = `${base.slice(0, 27).replace(/-+$/g, "")}-${index++}`;
    used.add(candidate);
    client.slug = candidate;
  }
  return next;
}
function validateState(value) {
  if (
    !value ||
    typeof value !== "object" ||
    ![1, STATE_VERSION].includes(value.version) ||
    !Number.isInteger(value.port) ||
    value.port < 1024 ||
    value.port > 65535 ||
    !Array.isArray(value.clients) ||
    value.clients.length > MAX_CLIENTS ||
    !value.reviewer ||
    typeof value.reviewer.baseURL !== "string" ||
    typeof value.reviewer.model !== "string"
  )
    throw new Error("Stored MCP settings are invalid. Reset settings from the plugin view.");
  const migrated = value.version !== STATE_VERSION;
  const state = migrated ? migrateState(value) : value;
  const ids = new Set();
  const slugs = new Set();
  for (const client of state.clients) {
    if (
      !client ||
      typeof client.id !== "string" ||
      ids.has(client.id) ||
      typeof client.name !== "string" ||
      !client.name.trim() ||
      typeof client.slug !== "string" ||
      !SLUG_PATTERN.test(client.slug) ||
      slugs.has(client.slug) ||
      !MODES.includes(client.mode) ||
      !/^[a-f0-9]{64}$/.test(client.tokenHash) ||
      !validScope(client.scope)
    )
      throw new Error(
        "Stored MCP client settings are invalid. Reset settings from the plugin view.",
      );
    ids.add(client.id);
    slugs.add(client.slug);
  }
  return { state, migrated };
}
function sameScope(left, right) {
  const normalize = (scope) =>
    JSON.stringify({
      sessionIds: [...scope.sessionIds].sort(),
      hostIds: [...scope.hostIds].sort(),
      localRoots: [...scope.localRoots].sort(),
      remoteRoots: [...scope.remoteRoots]
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId) || a.path.localeCompare(b.path))
        .map((root) => [root.sessionId, root.path]),
    });
  return normalize(left) === normalize(right);
}
function sameAccess(left, right) {
  const normalize = (scope) =>
    JSON.stringify({
      sessionIds: [...scope.sessionIds].sort(),
      hostIds: [...scope.hostIds].sort(),
      localRoots: [...scope.localRoots].sort(),
    });
  return normalize(left) === normalize(right);
}
export function createController(host) {
  let state = blank();
  let server = null;
  let loadError = null;
  let supportsMulti = false;
  let selectedClientId = null;
  let queue = Promise.resolve();
  const serial = (action) => {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  };
  const persist = async (next) => {
    await host.call("storage.set", { key: STATE_KEY, value: next });
    state = next;
  };
  const publish = () =>
    host
      .call("events.publish", {
        event: "mcp.status",
        payload: {
          running: !!server?.url,
          url: server?.url ?? null,
          clients: state.clients.length,
        },
      })
      .catch(() => {});
  async function initialize() {
    const description = await host.call("api.describe");
    for (const name of [
      "tools.invoke",
      "tools.cancel",
      "tools.revokeClient",
      "secrets.get",
      "secrets.set",
    ]) {
      if (!description?.methods?.some((method) => method.name === name))
        throw new Error(
          "This plugin requires a Tunnelde version with the scoped tools and secrets host APIs.",
        );
    }
    supportsMulti =
      Array.isArray(description?.view?.fields) &&
      description.view.fields.includes("multiselect");
    const saved = await host.call("storage.get", { key: STATE_KEY });
    if (saved !== null && saved !== undefined) {
      try {
        const result = validateState(saved);
        state = result.state;
        if (result.migrated) {
          try {
            await persist(state);
          } catch {
            // Slugs are deterministic, so an unwritable migration is retried next start.
          }
        }
      } catch (error) {
        loadError = error.message;
      }
    }
    return { ok: true, listening: false };
  }
  async function stop() {
    const active = server;
    server = null;
    if (active) await active.stop();
    await publish();
  }
  async function catalogs() {
    try {
      const [sessions, snapshot] = await Promise.all([
        host.call("sessions.list"),
        host.call("hosts.snapshot"),
      ]);
      return {
        sessions: Array.isArray(sessions) ? sessions : [],
        hosts: Array.isArray(snapshot?.hosts) ? snapshot.hosts : [],
      };
    } catch {
      throw new Error(
        "Could not read active SSH sessions and saved hosts. Refresh the view and try again.",
      );
    }
  }
  /**
   * Merges the submitted form into the stored scope. Multiselect fields replace
   * their dimension; toggle/legacy fields only change the entries they mention,
   * so partial forms (one host chunk, a rename) never drop unrelated access.
   */
  function nextScope(input, previous, hosts, sessions) {
    const hostIds = new Set(previous.hostIds);
    const sessionIds = new Set(previous.sessionIds);
    const hostSet = new Set(hosts.map((item) => item.id));
    const sessionSet = new Set(sessions.map((item) => item.id));
    if (Object.hasOwn(input, "hosts")) {
      const selected = parseList(input.hosts);
      if (selected === null)
        throw new Error("Invalid host selection. Refresh the view and try again.");
      hostIds.clear();
      for (const id of selected) if (hostSet.has(id)) hostIds.add(id);
    } else {
      for (const [key, value] of Object.entries(input)) {
        if (!key.startsWith("host:")) continue;
        const id = key.slice("host:".length);
        if (!hostSet.has(id)) continue;
        if (value === id) hostIds.add(id);
        else hostIds.delete(id);
      }
      const legacy = text(input.hostId, 128);
      if (legacy && hostSet.has(legacy)) hostIds.add(legacy);
    }
    if (Object.hasOwn(input, "sessions")) {
      const selected = parseList(input.sessions);
      if (selected === null)
        throw new Error("Invalid session selection. Refresh the view and try again.");
      sessionIds.clear();
      for (const id of selected) if (sessionSet.has(id)) sessionIds.add(id);
    } else {
      for (const [key, value] of Object.entries(input)) {
        if (!key.startsWith("session:")) continue;
        const id = key.slice("session:".length);
        if (!sessionSet.has(id)) continue;
        if (value === id) sessionIds.add(id);
        else sessionIds.delete(id);
      }
      const legacy = text(input.sessionId, 128);
      if (legacy && sessionSet.has(legacy)) sessionIds.add(legacy);
    }
    const localRoots = [];
    if (Object.hasOwn(input, "localRoots")) {
      for (const root of lines(input.localRoots)) {
        if (!isAbsolute(root)) throw new Error(`The local folder must be absolute: ${root}`);
        if (!localRoots.includes(root)) localRoots.push(root);
      }
    } else {
      localRoots.push(...previous.localRoots);
      const legacy = text(input.localRoot, 32768);
      if (legacy) {
        if (!isAbsolute(legacy)) throw new Error("The local root must be an absolute folder path.");
        if (!localRoots.includes(legacy)) localRoots.push(legacy);
      }
    }
    const remoteRoots = previous.remoteRoots.filter((root) => sessionIds.has(root.sessionId));
    const setRemote = (sessionId, path) => {
      if (!sessionIds.has(sessionId)) return;
      const index = remoteRoots.findIndex((root) => root.sessionId === sessionId);
      if (!path) {
        if (index >= 0) remoteRoots.splice(index, 1);
        return;
      }
      if (!path.startsWith("/") || path.split("/").includes(".."))
        throw new Error("The remote folder must be an absolute path without '..'.");
      if (index >= 0) remoteRoots[index] = { sessionId, path };
      else remoteRoots.push({ sessionId, path });
    };
    for (const [key, value] of Object.entries(input)) {
      if (!key.startsWith("remote:")) continue;
      setRemote(key.slice("remote:".length), text(value, 32768));
    }
    const legacySession = text(input.sessionId, 128);
    const legacyRemote = text(input.remoteRoot, 32768);
    if (legacyRemote) {
      if (!legacySession || !sessionIds.has(legacySession))
        throw new Error("Choose an allowed session before setting a remote folder.");
      setRemote(legacySession, legacyRemote);
    }
    if (
      hostIds.size > MAX_SCOPE ||
      sessionIds.size > MAX_SCOPE ||
      localRoots.length > MAX_SCOPE ||
      remoteRoots.length > MAX_SCOPE
    )
      throw new Error(`At most ${MAX_SCOPE} entries are supported in each scope category.`);
    return {
      sessionIds: [...sessionIds],
      hostIds: [...hostIds],
      localRoots,
      remoteRoots,
    };
  }
  async function run(command, input = {}) {
    return serial(async () => {
      const zh = String(input._locale ?? "").startsWith("zh");
      const done = (en, cn = en) => ({ text: zh ? cn : en });
      if (command === "reset") {
        if (
          !(await host.call("ui.confirm", {
            message: zh
              ? "停止 MCP 并撤销所有客户端？此操作无法撤销。"
              : "Stop MCP and revoke every client? This cannot be undone.",
          }))
        )
          return done("Cancelled.", "已取消。");
        await stop();
        await persist(blank());
        selectedClientId = null;
        await host.call("secrets.delete", { key: REVIEW_KEY });
        loadError = null;
        return done(
          "MCP settings reset. All old client tokens are invalid.",
          "MCP 设置已重置，旧客户端密钥均已失效。",
        );
      }
      if (loadError) throw new Error(loadError);
      if (command === "start") {
        const raw = String(input.port ?? state.port).trim();
        const port = Number(raw);
        if (!/^\d{1,5}$/.test(raw) || port < 1024 || port > 65535)
          throw new Error(
            zh
              ? "请输入 1024–65535 之间的十进制端口。"
              : "Enter a decimal port between 1024 and 65535.",
          );
        if (server?.url) {
          if (port !== state.port)
            throw new Error("Stop the listener before changing the port.");
          return done(`Listening: ${server.url}`, `正在监听：${server.url}`);
        }
        if (state.clients.length === 0)
          throw new Error(
            zh
              ? "请先创建并限制一个客户端。"
              : "Create a scoped client before starting the listener.",
          );
        await persist({ ...state, port });
        const instance = createMcpServer({
          clients: () => state.clients,
          serverVersion: PLUGIN_VERSION,
          invoke: (params, signal) =>
            host.call("tools.invoke", params, { signal, timeoutMs: 120000 }),
          cancel: (requestId) => host.call("tools.cancel", { requestId }),
          revoke: (clientId) => host.call("tools.revokeClient", { clientId }),
          reviewer: async (action, signal) => {
            try {
              return await reviewAction(
                state.reviewer,
                await host.call("secrets.get", { key: REVIEW_KEY }),
                action,
                signal,
              );
            } catch {
              return {
                approved: false,
                reason: "Reviewer credentials are unavailable; ask the user.",
              };
            }
          },
          onSessionConnected: (clientId, session) =>
            serial(async () => {
              const client = state.clients.find((item) => item.id === clientId);
              if (!client || !client.scope.hostIds.includes(session.hostId)) return;
              const next = structuredClone(state);
              const scope = next.clients.find((item) => item.id === clientId).scope;
              if (!scope.sessionIds.includes(session.id)) scope.sessionIds.push(session.id);
              await persist(next);
            }),
        });
        try {
          await instance.start(port);
          server = instance;
        } catch (error) {
          await instance.stop();
          throw error;
        }
        await publish();
        return done(
          `Listening: ${server.url}\nKeep Tunnelde open. Give each MCP client its own /mcp/<slug> URL and bearer token.`,
          `正在监听：${server.url}\n请保持 Tunnelde 运行。每个 MCP 客户端使用各自的 /mcp/<slug> 地址和密钥。`,
        );
      }
      if (command === "stop") {
        await stop();
        return done(
          "Listener stopped; active calls, owned tasks and transfers were cancelled.",
          "监听已停止，活动调用、所属任务及传输已取消。",
        );
      }
      if (command === "client.select") {
        const id = text(input.clientId, 128);
        if (!state.clients.some((client) => client.id === id))
          throw new Error(zh ? "这个客户端已不存在，请从表格重新选择。" : "That client is no longer available. Select one from the table again.");
        selectedClientId = id;
        return done("Client loaded for editing.", "已载入客户端配置，可以编辑。现在保存更改会立即更新表格。");
      }
      if (command === "client.create" || command === "client.update") {
        const creating = command === "client.create";
        const id = creating ? randomUUID() : text(input.clientId, 128);
        const existing = creating
          ? null
          : state.clients.find((client) => client.id === id);
        if (!creating && !existing)
          throw new Error(zh ? "这个客户端已不存在，请从表格重新选择。" : "This client no longer exists. Select it from the table again.");
        const name = Object.hasOwn(input, "name") || creating ? text(input.name, 80) : existing.name;
        if (!name) throw new Error("A client name is required.");
        if (
          (creating || name !== existing.name) &&
          state.clients.some(
            (client) => client.id !== id && client.name.toLowerCase() === name.toLowerCase(),
          )
        )
          throw new Error("A client with this name already exists. Choose another name.");
        const mode =
          Object.hasOwn(input, "mode") || creating
            ? text(input.mode, 32)
            : existing.mode;
        if (!MODES.includes(mode)) throw new Error("Choose an approval mode.");
        const requestedSlug =
          Object.hasOwn(input, "slug") || creating ? text(input.slug, 40).toLowerCase() : "";
        let slug;
        if (requestedSlug) {
          if (!SLUG_PATTERN.test(requestedSlug))
            throw new Error(
              "The slug must be 1-32 lowercase letters, digits or hyphens and cannot start or end with a hyphen.",
            );
          if (state.clients.some((client) => client.slug === requestedSlug && client.id !== id))
            throw new Error("That slug is already used by another client.");
          slug = requestedSlug;
        } else {
          slug = creating ? uniqueSlug(state.clients, name) : existing.slug;
        }
        const needsCatalog =
          Object.hasOwn(input, "hosts") ||
          Object.hasOwn(input, "sessions") ||
          Object.keys(input).some(
            (key) =>
              key.startsWith("host:") ||
              key.startsWith("session:") ||
              key === "hostId" ||
              key === "sessionId",
          );
        const { sessions, hosts } = needsCatalog
          ? await catalogs()
          : { sessions: [], hosts: [] };
        const scope = nextScope(
          input,
          existing?.scope ?? { sessionIds: [], hostIds: [], localRoots: [], remoteRoots: [] },
          hosts,
          sessions,
        );
        const remoteAction = text(input.remoteAction, 16);
        if (remoteAction === "set" || remoteAction === "remove") {
          const sessionId = text(input.remoteSession, 128);
          if (!scope.sessionIds.includes(sessionId))
            throw new Error("Choose a session that is allowed for this client.");
          const path = text(input.remotePath, 32768);
          if (
            remoteAction === "set" &&
            (!path || !path.startsWith("/") || path.split("/").includes(".."))
          )
            throw new Error("Enter an absolute POSIX path without '..'.");
          scope.remoteRoots = scope.remoteRoots.filter(
            (root) => root.sessionId !== sessionId,
          );
          if (remoteAction === "set") scope.remoteRoots.push({ sessionId, path });
        }
        if (mode === "full" && (!existing || existing.mode !== "full")) {
          if (
            !(await host.call("ui.confirm", {
              message: `${name}: ${
                zh
                  ? "允许在所选范围内自动执行，包括删除文件与运行任意命令？"
                  : "Allow automatic execution within the selected scope, including file deletion and arbitrary commands?"
              }\n${JSON.stringify(scope, null, 2)}`,
            }))
          )
            return done("Cancelled.", "已取消。");
        }
        if (creating) {
          if (state.clients.length >= MAX_CLIENTS)
            throw new Error(`At most ${MAX_CLIENTS} MCP clients are supported.`);
          const token = createToken();
          const client = {
            id,
            name,
            slug,
            mode,
            scope,
            tokenHash: tokenHash(token),
            createdAt: new Date().toISOString(),
          };
          await persist({ ...state, clients: [...state.clients, client] });
          selectedClientId = id;
          await publish();
          const url = clientUrl(slug);
          const snippet = JSON.stringify(
            {
              mcpServers: {
                [slug]: { url, headers: { Authorization: `Bearer ${token}` } },
              },
            },
            null,
            2,
          );
          return done(
            `Client created: ${name}\nSlug: ${slug}\nEndpoint: ${url}\nToken (shown once): ${token}\n\nCopy the token and this configuration into your MCP client now; the token cannot be shown again.\n\n${snippet}\n\nThe client is selected below for editing.`,
            `客户端已创建：${name}\nSlug：${slug}\n地址：${url}\n密钥（仅显示一次）：${token}\n\n请立即将密钥和以下配置复制到 MCP 客户端；密钥之后不会再次显示。\n\n${snippet}\n\n该客户端已在下方选中，可继续编辑。`,
          );
        }
        const accessChanged = !sameAccess(existing.scope, scope);
        const scopeChanged = accessChanged || !sameScope(existing.scope, scope);
        if (accessChanged) {
          if (server) await server.revokeClient(id);
          else await host.call("tools.revokeClient", { clientId: id });
        }
        try {
          await persist({
            ...state,
            clients: state.clients.map((client) =>
              client.id === id ? { ...client, name, slug, mode, scope } : client,
            ),
          });
        } catch (error) {
          if (accessChanged && server) server.resumeClient(id);
          throw error;
        }
        if (accessChanged && server) server.resumeClient(id);
        if (accessChanged)
          return done(
            "Access updated. Existing MCP sessions were closed and active tasks were cancelled. Reconnect the MCP client to use the new scope.",
            "访问范围已更新。原有 MCP 会话已关闭，活动任务已取消。请重新连接 MCP 客户端以应用新范围。",
          );
        if (scopeChanged)
          return done(
            "Remote folder updated. New calls use it; the token and MCP sessions are unchanged.",
            "远程目录已更新，新调用会使用该目录；密钥和 MCP 会话保持不变。",
          );
        return done(
          slug !== existing.slug
            ? "Client updated. Use the new endpoint URL in the MCP client; the token is unchanged."
            : "Client updated. The token is unchanged.",
          slug !== existing.slug
            ? "客户端已更新。请在 MCP 客户端中使用新的端点地址；密钥保持不变。"
            : "客户端已更新，密钥保持不变。",
        );
      }
      if (command === "client.revoke") {
        const id = text(input.clientId, 128);
        const client = state.clients.find((item) => item.id === id);
        if (!client) return done("Client was already revoked.", "客户端已被撤销。");
        if (
          !(await host.call("ui.confirm", {
            message: zh
              ? `撤销“${client.name}”？其密钥和 MCP 会话将立即失效，正在运行的任务会被取消。此操作无法撤销。`
              : `Revoke "${client.name}"? Its token and MCP sessions stop working immediately and active work is cancelled. This cannot be undone.`,
          }))
        )
          return done("Cancelled.", "已取消。");
        // Immediately stop accepting its token while persistent revocation and cleanup run.
        const previous = state;
        if (server) await server.revokeClient(id);
        else await host.call("tools.revokeClient", { clientId: id });
        state = { ...state, clients: state.clients.filter((item) => item.id !== id) };
        try {
          await persist(state);
        } catch (error) {
          await stop();
          state = previous;
          throw error;
        }
        if (selectedClientId === id) selectedClientId = state.clients[0]?.id ?? null;
        await publish();
        return done(
          "Client revoked. Its token and MCP sessions are invalid, and active work was cancelled.",
          "客户端已撤销，其密钥和 MCP 会话均已失效，活动工作已取消。",
        );
      }
      if (command === "reviewer.save") {
        const baseURL = text(input.baseURL, 2000);
        const model = text(input.model, 200);
        const apiKey = text(input.apiKey, 16000);
        if (!baseURL && !model && !apiKey) {
          await host.call("secrets.delete", { key: REVIEW_KEY });
          await persist({ ...state, reviewer: { baseURL: "", model: "" } });
          return done(
            "Reviewer disabled. Clearing the URL and model deletes the stored key.",
            "审核器已禁用。清空地址和模型会删除已保存的密钥。",
          );
        }
        if (apiKey && !baseURL && !model) {
          if (!state.reviewer.baseURL || !state.reviewer.model)
            throw new Error("Set the reviewer base URL and model before saving an API key.");
          await host.call("secrets.set", { key: REVIEW_KEY, value: apiKey });
          return done(
            "Reviewer key updated. The base URL and model are unchanged.",
            "审核器密钥已更新，地址和模型保持不变。",
          );
        }
        if (!baseURL || !model)
          throw new Error("Enter both the OpenAI-compatible base URL and the model.");
        const parsed = new URL(baseURL);
        if (
          (parsed.protocol !== "https:" &&
            !(
              parsed.protocol === "http:" &&
              ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
            )) ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash
        )
          throw new Error(
            "Use an HTTPS (or loopback HTTP) OpenAI-compatible base URL and model.",
          );
        if (apiKey) await host.call("secrets.set", { key: REVIEW_KEY, value: apiKey });
        await persist({ ...state, reviewer: { baseURL, model } });
        return done(
          "Reviewer saved. Blank key retains the existing key. Clearing URL/model disables review; uncertainty always asks the user.",
          "审核器已保存。密钥留空保留原密钥；清空地址和模型可禁用。未通过明确审核的操作均转人工确认。",
        );
      }
      throw new Error("Unknown MCP plugin command");
    });
  }
  const clientUrl = (slug) => {
    const base = server?.url ?? `http://127.0.0.1:${state.port}/mcp`;
    return slug ? `${base}/${slug}` : base;
  };
  async function render(view, locale = "en") {
    if (view !== "main") throw new Error("Unknown MCP view");
    const zh = locale.startsWith("zh");
    const label = (en, cn) => (zh ? cn : en);
    const field = (id, title, value = "", type = "text", options, placeholder) => ({
      id,
      label: title,
      value,
      type,
      ...(options ? { options } : {}),
      ...(placeholder ? { placeholder } : {}),
    });
    const action = (command, title, refreshOnSuccess = false) => ({
      id: command,
      command,
      label: title,
      ...(refreshOnSuccess ? { refreshOnSuccess: true } : {}),
    });
    const form = (id, fields, actions) => ({ type: "form", id, fields, actions });
    const modeOptions = [
      { value: "ask", label: label("Ask for approval", "更改前询问") },
      { value: "approve", label: label("Approve for me (independent reviewer)", "独立 AI 审核，否则询问") },
      { value: "full", label: label("Full access within scope", "范围内完全自动") },
      { value: "readOnly", label: label("Read only", "只读，禁止执行命令") },
    ];
    const modeLabel = (mode) =>
      modeOptions.find((option) => option.value === mode)?.label ?? mode;
    const pathHint =
      process.platform === "win32"
        ? "C:\\work\nD:\\data"
        : "/home/user/work\n/home/user/data";
    const hostLabel = (item) =>
      `${item.name || item.host || item.id} (${item.username ? `${item.username}@` : ""}${item.host ?? item.id})`;
    const sessionLabel = (item) =>
      `${item.title || item.address || item.hostId || item.id} (${String(item.id).slice(0, 8)})`;
    const blocks = [
      { type: "heading", text: label("MCP access", "MCP 访问") },
      {
        type: "text",
        text: label(
          "Local automation for approved SSH sessions, files and background tasks. Start the listener explicitly; restricted mode or stopping the plugin terminates it. Each client has its own endpoint slug and bearer token. The listener never starts automatically after Tunnelde restarts. The client list updates every 15 seconds while this view is open.",
          "为授权的 SSH 会话、文件和后台任务提供本地自动化。需手动开启监听；受限模式或停止插件会终止监听。每个客户端有独立端点 slug 和密钥。Tunnelde 重启后不会自动开启监听。此页面打开时，客户端列表每 15 秒自动更新。",
        ),
      },
      {
        type: "kv",
        items: [
          { label: label("Listener", "监听"), value: server?.url ?? label("Stopped", "已停止") },
          { label: label("Clients", "客户端"), value: String(state.clients.length) },
        ],
      },
    ];
    if (loadError)
      return {
        title: "Tunnelde MCP",
        blocks: [
          ...blocks,
          { type: "text", text: loadError },
          form("reset", [], [action("reset", label("Reset invalid settings", "重置无效设置"), true)]),
        ],
      };
    if (server?.url)
      blocks.push(
        form("listener", [], [
          action("stop", label("Stop and cancel active work", "停止并取消活动工作"), true),
        ]),
      );
    else if (!state.clients.length)
      blocks.push({
        type: "text",
        text: label(
          "No clients yet. Create a scoped client below. The listener remains stopped until you start it.",
          "还没有客户端。请先在下方创建受限客户端；监听器会保持停止，直到你手动启动。",
        ),
      });
    else
      blocks.push(
        form(
          "listener",
          [
            field(
              "port",
              label("Loopback port", "本地端口"),
              String(state.port),
              "text",
              undefined,
              "47691",
            ),
          ],
          [action("start", label("Start listener", "开启监听"), true)],
        ),
      );
    const [sessionList, snapshot] = await Promise.all([
      host.call("sessions.list").catch(() => []),
      host.call("hosts.snapshot").catch(() => ({ hosts: [] })),
    ]);
    const sessions = Array.isArray(sessionList) ? sessionList : [];
    const hosts = Array.isArray(snapshot?.hosts) ? snapshot.hosts : [];
    const hostOptions = hosts.map((item) => ({ value: item.id, label: hostLabel(item) }));
    const sessionOptions = sessions.map((item) => ({
      value: item.id,
      label: sessionLabel(item),
    }));
    const selectedJson = (items, selected = []) =>
      JSON.stringify(items.filter((item) => selected.includes(item.id)).map((item) => item.id));
    const scopeFields = (client) => {
      const fields = [
        field(
          "name",
          label("Client name", "客户端名称"),
          client?.name ?? "",
          "text",
          undefined,
          label("Claude Desktop", "例如 Claude Desktop"),
        ),
        field("mode", label("Approval mode", "审批模式"), client?.mode ?? "ask", "select", modeOptions),
        field(
          "slug",
          label("Endpoint slug (URL and MCP server name)", "端点 slug（URL 与 MCP 服务器名）"),
          client?.slug ?? "",
          "text",
          undefined,
          "remotemcp",
        ),
      ];
      if (supportsMulti) {
        fields.push(
          field(
            "hosts",
            label("Saved hosts allowed to connect", "允许连接的已保存主机"),
            selectedJson(hosts, client?.scope.hostIds),
            "multiselect",
            hostOptions,
          ),
          field(
            "sessions",
            label("Existing SSH sessions allowed", "允许访问的现有会话"),
            selectedJson(sessions, client?.scope.sessionIds),
            "multiselect",
            sessionOptions,
          ),
        );
      }
      fields.push(
        field(
          "localRoots",
          label(
            "Local folders (one absolute path per line; blank denies local files)",
            "本地目录（每行一个绝对路径；留空禁止访问本地文件）",
          ),
          (client?.scope.localRoots ?? []).join("\n"),
          "textarea",
          undefined,
          pathHint,
        ),
      );
      return fields;
    };
    blocks.push(
      { type: "heading", text: label("New client", "新建客户端") },
      {
        type: "text",
        text: label(
          "The token is shown once. Select every host and session this client may use; the slug becomes its URL path and MCP server name.",
          "密钥仅显示一次。请选择该客户端可使用的全部主机和会话；slug 会作为它的 URL 路径和 MCP 服务器名。",
        ),
      },
    );
    if (!supportsMulti)
      blocks.push({
        type: "text",
        text: label(
          "This Tunnelde version cannot render multi-select fields. Create the client, then use the per-host and per-session switches below.",
          "当前 Tunnelde 版本无法渲染多选字段。请先创建客户端，再使用下方逐主机/逐会话的开关。",
        ),
      });
    blocks.push(
      form("new-client", scopeFields(null), [
        action("client.create", label("Create client and token", "创建客户端和密钥"), true),
      ]),
    );
    const selectedClient =
      state.clients.find((client) => client.id === selectedClientId) ?? state.clients[0] ?? null;
    if (state.clients.length) {
      blocks.push(
        { type: "heading", text: label("Clients", "客户端") },
        {
          type: "table",
          columns: [
            label("Name", "名称"),
            label("Endpoint", "端点"),
            label("Approval", "审批模式"),
            label("Hosts", "主机数"),
            label("Sessions", "会话数"),
            label("Local folders", "本地目录数"),
            label("Remote folders", "远程目录数"),
          ],
          rows: state.clients.map((client) => [
            client.name,
            clientUrl(client.slug),
            modeLabel(client.mode),
            String(client.scope.hostIds.length),
            String(client.scope.sessionIds.length),
            String(client.scope.localRoots.length),
            String(client.scope.remoteRoots.length),
          ]),
        },
        form(
          "client-selection",
          [
            field(
              "clientId",
              label("Client to edit", "要编辑的客户端"),
              selectedClient?.id ?? "",
              "select",
              state.clients.map((client) => ({ value: client.id, label: client.name })),
            ),
          ],
          [action("client.select", label("Load selected client", "载入所选客户端"), true)],
        ),
      );
      if (selectedClient) {
        const allowed = sessions.filter((item) => selectedClient.scope.sessionIds.includes(item.id));
        const remoteSession = allowed[0]?.id ?? "";
        const remotePath =
          selectedClient.scope.remoteRoots.find((root) => root.sessionId === remoteSession)?.path ?? "";
        const clientFields = [
          field("clientId", label("Client", "客户端"), selectedClient.id, "select", [
            { value: selectedClient.id, label: selectedClient.name },
          ]),
          ...scopeFields(selectedClient),
        ];
        if (allowed.length)
          clientFields.push(
            field(
              "remoteSession",
              label("Remote folder session", "远程目录所属会话"),
              remoteSession,
              "select",
              allowed.map((item) => ({ value: item.id, label: sessionLabel(item) })),
            ),
            field(
              "remotePath",
              label("Remote folder (absolute POSIX path)", "远程目录（绝对 POSIX 路径）"),
              remotePath,
              "text",
              undefined,
              "/srv/app",
            ),
            field(
              "remoteAction",
              label("Remote folder change", "远程目录操作"),
              "",
              "select",
              [
                { value: "", label: label("No change", "不修改") },
                { value: "set", label: label("Save for selected session", "保存到所选会话") },
                { value: "remove", label: label("Remove from selected session", "从所选会话移除") },
              ],
            ),
          );
        blocks.push(
          { type: "heading", text: label(`Edit ${selectedClient.name}`, `编辑 ${selectedClient.name}`) },
          {
            type: "text",
            text: label(
              "Changes to host or session access close existing MCP sessions. Reconnect the MCP client after saving.",
              "修改主机或会话访问范围会关闭现有 MCP 会话。保存后请重新连接 MCP 客户端。",
            ),
          },
          form(`client-${selectedClient.id}`, clientFields, [
            action("client.update", label("Save client changes", "保存客户端更改"), true),
            action("client.revoke", label("Revoke client…", "撤销客户端…"), true),
          ]),
        );
        if (!supportsMulti) {
          const chunk = (items, size) =>
            Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
              items.slice(index * size, index * size + size),
            );
          for (const [index, group] of chunk(hosts, 19).entries())
            blocks.push(
              form(
                `client-${selectedClient.id}-hosts-${index}`,
                [
                  field("clientId", label("Client", "客户端"), selectedClient.id, "select", [
                    { value: selectedClient.id, label: selectedClient.name },
                  ]),
                  ...group.map((item) =>
                    field(
                      `host:${item.id}`,
                      hostLabel(item),
                      selectedClient.scope.hostIds.includes(item.id) ? item.id : "",
                      "select",
                      [
                        { value: "", label: label("Denied", "禁止") },
                        { value: item.id, label: label("Allowed", "允许") },
                      ],
                    ),
                  ),
                ],
                [action("client.update", label("Save host access", "保存主机访问"), true)],
              ),
            );
          for (const [index, group] of chunk(sessions, 19).entries())
            blocks.push(
              form(
                `client-${selectedClient.id}-sessions-${index}`,
                [
                  field("clientId", label("Client", "客户端"), selectedClient.id, "select", [
                    { value: selectedClient.id, label: selectedClient.name },
                  ]),
                  ...group.map((item) =>
                    field(
                      `session:${item.id}`,
                      sessionLabel(item),
                      selectedClient.scope.sessionIds.includes(item.id) ? item.id : "",
                      "select",
                      [
                        { value: "", label: label("Denied", "禁止") },
                        { value: item.id, label: label("Allowed", "允许") },
                      ],
                    ),
                  ),
                ],
                [action("client.update", label("Save session access", "保存会话访问"), true)],
              ),
            );
        }
      }
    } else if (server?.url) {
      blocks.push({
        type: "text",
        text: label(
          "No clients are configured. The listener is active, but no client is authorized to connect.",
          "当前没有已配置客户端。监听器仍在运行，但没有客户端获准连接。",
        ),
      });
    }
    blocks.push(
      { type: "heading", text: label("Independent reviewer", "独立审核器") },
      {
        type: "text",
        text: label(
          "Optional. Sends exact tool arguments and approved scope to your chosen model service. Never use the requesting client's own approval. Keep keys in the OS keyring. Missing or failed review falls back to an in-app confirmation.",
          "可选。将完整工具参数和授权范围发送至您指定的模型服务，不使用请求客户端自报的批准结果。密钥保存在系统密钥库中。未配置、失败或不明确的审核均回退至应用内确认。",
        ),
      },
      form(
        "reviewer",
        [
          field(
            "baseURL",
            "OpenAI-compatible base URL",
            state.reviewer.baseURL,
            "text",
            undefined,
            "https://api.example.com/v1",
          ),
          field("model", label("Model", "模型"), state.reviewer.model, "text", undefined, "gpt-4o-mini"),
          field(
            "apiKey",
            label("API key (blank keeps existing)", "API 密钥（留空保留原密钥）"),
            "",
            "password",
          ),
        ],
        [action("reviewer.save", label("Save reviewer", "保存审核器"), true)],
      ),
      { type: "heading", text: label("Reset", "重置") },
      form("reset", [], [
        action("reset", label("Stop MCP and revoke every client", "停止 MCP 并撤销所有客户端"), true),
      ]),
    );
    return { title: "Tunnelde MCP", refreshIntervalMs: 15_000, blocks };
  }
  return Object.freeze({ initialize, run, render, stop });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let controller;
  createPlugin({
    initialize: async (_, host) => {
      controller = createController(host);
      return controller.initialize();
    },
    run: (command, input) => {
      if (!controller) throw new Error("Initialize the plugin first");
      return controller.run(command, input);
    },
    render: (view, locale) => {
      if (!controller) throw new Error("Initialize the plugin first");
      return controller.render(view, locale);
    },
    shutdown: () => controller?.stop(),
  });
  process.stdin.on("end", () => {
    void (controller?.stop() ?? Promise.resolve()).finally(() => process.exit(0));
  });
}
