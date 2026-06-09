import { tool, type Plugin } from "@opencode-ai/plugin"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import type {
  OAuthClientInformation,
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import fs from "node:fs/promises"
import http from "node:http"
import { randomBytes } from "node:crypto"
import { spawn } from "node:child_process"

const MCP_CONFIG_PATH = `${process.env.HOME}/.config/opencode/lazy-mcp.json`
const FALLBACK_OPENCODE_CONFIG_PATH = `${process.env.HOME}/.config/opencode/opencode.json`
const FALLBACK_PI_MCP_CONFIG_PATH = `${process.env.HOME}/.pi/agent/mcp/servers.json`
const OAUTH_STORE_DIR = `${process.env.HOME}/.config/opencode/.mcp-auth`
const OAUTH_CALLBACK_PORT = 33418

const z = tool.schema

type McpConfig = { mcp?: Record<string, McpServerConfig> }
type McpServerConfig = {
  type?: "local" | "remote"
  description?: string
  command?: string[]
  url?: string
  headers?: Record<string, string>
  environment?: Record<string, string>
  timeout?: number
  enabled?: boolean
  oauth?: boolean
  scope?: string
}
type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> }
type McpServer = { name: string; description: string; config: McpServerConfig; configKey: string; tools: McpTool[] }
type McpConnection = { client: Client; transport: { close(): Promise<void> } }

const servers = new Map<string, McpServer>()
const connections = new Map<string, McpConnection>()
let startupErrors: string[] = []
let refreshPromise: Promise<void> | undefined

export const LazyMcpPlugin: Plugin = async () => {
  startupErrors = []
  servers.clear()
  await refreshMcpServers()

  return {
    tool: {
      list_mcp_tools: tool({
        description:
          "List tool names for exactly one connected MCP server. Does not return tool descriptions or schemas.",
        args: {
          server: z.string().describe("MCP server name from opencode mcp config"),
        },
        async execute(args) {
          await refreshMcpServers()
          const server = findServer(args.server)
          if (!server) return JSON.stringify({ error: `Unknown MCP server: ${args.server}`, connectedServers: [...servers.keys()] }, null, 2)
          return JSON.stringify({ server: server.name, tools: server.tools.map((tool) => tool.name), startupErrors }, null, 2)
        },
      }),

      get_mcp_tool: tool({
        description:
          "Load the full definition for exactly one MCP tool so it can be called with call_mcp_tool.",
        args: {
          server: z.string().describe("MCP server name from opencode mcp config"),
          tool: z.string().describe("Tool name on that MCP server"),
        },
        async execute(args) {
          await refreshMcpServers()
          const server = findServer(args.server)
          if (!server) return JSON.stringify({ error: `Unknown MCP server: ${args.server}`, connectedServers: [...servers.keys()] }, null, 2)

          const selectedTool = findTool(server, args.tool)
          if (!selectedTool) return JSON.stringify({ error: `Unknown tool: ${args.tool}`, server: server.name, tools: server.tools.map((tool) => tool.name) }, null, 2)

          return JSON.stringify({ ...formatToolDefinition(server, selectedTool), startupErrors }, null, 2)
        },
      }),

      call_mcp_tool: tool({
        description: "Call one MCP tool after inspecting its schema with get_mcp_tool.",
        args: {
          server: z.string().describe("MCP server name from opencode mcp config"),
          tool: z.string().describe("Tool name on that MCP server"),
          arguments: z.record(z.string(), z.unknown()).describe("Arguments matching the schema returned by get_mcp_tool"),
        },
        async execute(args, context) {
          await refreshMcpServers()
          const server = findServer(args.server)
          if (!server) return JSON.stringify({ error: `Unknown MCP server: ${args.server}`, connectedServers: [...servers.keys()] }, null, 2)

          const selectedTool = findTool(server, args.tool)
          if (!selectedTool) return JSON.stringify({ error: `Unknown tool: ${args.tool}`, server: server.name, tools: server.tools.map((tool) => tool.name) }, null, 2)

          const result = await callMcpTool(server, selectedTool, args.arguments ?? {}, context.abort)
          return { output: JSON.stringify(result.details ?? result, null, 2), metadata: { isError: result.isError } }
        },
      }),
    },

    "experimental.chat.system.transform": async (_input, output) => {
      await refreshMcpServers()
      output.system.push(formatDynamicMcpInventory())
    },
  }
}

export default LazyMcpPlugin

async function refreshMcpServers(): Promise<void> {
  if (refreshPromise) return refreshPromise
  refreshPromise = refreshMcpServersOnce().finally(() => {
    refreshPromise = undefined
  })
  return refreshPromise
}

async function refreshMcpServersOnce(): Promise<void> {
  startupErrors = []
  const config = await loadMcpConfig()
  const configuredServers = Object.entries(config.mcp ?? {}).filter(([, server]) => server.enabled !== false)
  const configuredNames = new Set(configuredServers.map(([name]) => name))

  await Promise.all(
    [...servers.keys()]
      .filter((name) => !configuredNames.has(name))
      .map((name) => closeAndRemoveServer(name)),
  )

  await Promise.all(
    configuredServers.map(async ([name, serverConfig]) => {
      const configKey = stableJson(serverConfig)
      if (servers.get(name)?.configKey === configKey && connections.has(name)) return

      await closeAndRemoveServer(name)
      try {
        const server: McpServer = {
          name,
          description: serverConfig.description ?? inferServerDescription(name),
          config: serverConfig,
          configKey,
          tools: [],
        }
        const connection = await connectServer(server)
        const listedTools = await connection.client.listTools(undefined, { timeout: getServerTimeout(serverConfig) })
        server.tools = listedTools.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
        servers.set(name, server)
        connections.set(name, connection)
      } catch (error) {
        startupErrors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }),
  )
}

async function connectServer(server: McpServer): Promise<McpConnection> {
  const client = new Client({ name: `opencode-${server.name}`, version: "1.0.0" }, { capabilities: {} })

  if (isOAuthServer(server.config)) {
    return connectOAuthServer(server, client)
  }

  const transport = createTransport(server.config)
  await client.connect(transport as any, { timeout: getServerTimeout(server.config) })
  return { client, transport }
}

function isOAuthServer(config: McpServerConfig): boolean {
  return config.oauth === true && !!config.url
}

async function connectOAuthServer(server: McpServer, client: Client): Promise<McpConnection> {
  const authProvider = new FileOAuthProvider(server.name, server.config)
  const url = new URL(server.config.url as string)
  const makeTransport = () =>
    new StreamableHTTPClientTransport(url, {
      authProvider,
      requestInit: { headers: server.config.headers ?? {} },
    })

  let transport = makeTransport()
  try {
    await client.connect(transport as any, { timeout: getServerTimeout(server.config) })
    return { client, transport }
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error

    // Interactive flow: redirectToAuthorization already captured the URL.
    let authorizationCode: string
    try {
      authorizationCode = await authProvider.runInteractiveAuthorization()
    } catch (authError) {
      const manual = authProvider.authorizationUrlString
      const hint = manual ? ` Open this URL to authorize: ${manual}` : ""
      throw new Error(`${authError instanceof Error ? authError.message : String(authError)}.${hint}`)
    }
    await transport.finishAuth(authorizationCode)
    await transport.close().catch(() => undefined)

    // Reconnect with freshly minted tokens on a new transport.
    transport = makeTransport()
    await client.connect(transport as any, { timeout: getServerTimeout(server.config) })
    return { client, transport }
  }
}

async function callMcpTool(server: McpServer, selectedTool: McpTool, args: Record<string, unknown>, signal?: AbortSignal) {
  const connection = connections.get(server.name)
  if (!connection) return { details: { error: `MCP server is not connected: ${server.name}` }, isError: true }
  const result = await connection.client.callTool(
    { name: selectedTool.name, arguments: args },
    undefined,
    { timeout: getServerTimeout(server.config), signal },
  )
  return { details: result, isError: "isError" in result ? result.isError === true : false }
}

async function loadMcpConfig(): Promise<McpConfig> {
  const lazyMcpConfig = await readJsonConfig(MCP_CONFIG_PATH)
  if (lazyMcpConfig) return lazyMcpConfig

  const opencodeConfig = await readJsonConfig(FALLBACK_OPENCODE_CONFIG_PATH)
  if (opencodeConfig?.mcp) return opencodeConfig

  return (await readJsonConfig(FALLBACK_PI_MCP_CONFIG_PATH)) ?? {}
}

async function readJsonConfig(path: string): Promise<McpConfig | undefined> {
  try {
    const text = await fs.readFile(path, "utf8")
    return JSON.parse(text) as McpConfig
  } catch {
    return undefined
  }
}

function createTransport(server: McpServerConfig) {
  if (server.type === "local" || server.command) {
    if (!server.command?.length) throw new Error("local MCP server missing command")
    const [command, ...args] = server.command
    return new StdioClientTransport({ command, args, env: { ...process.env, ...(server.environment ?? {}) } as Record<string, string>, stderr: "pipe" })
  }
  if (!server.url) throw new Error("remote MCP server missing url")
  return new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } })
}

async function closeAndRemoveServer(name: string): Promise<void> {
  const connection = connections.get(name)
  if (connection) await connection.transport.close().catch(() => undefined)
  connections.delete(name)
  servers.delete(name)
}

function formatDynamicMcpInventory(): string {
  const errors = startupErrors.length ? `\nMCP connection errors: ${startupErrors.join("; ")}` : ""
  return `# Lazy MCP inventory\nConnected MCP servers from ${MCP_CONFIG_PATH}: ${formatConnectedMcpSummary()}.${errors}\nUse list_mcp_tools(server) to see tool names for one relevant MCP server only. Use get_mcp_tool(server, tool) to inspect exactly one tool schema, then call call_mcp_tool(server, tool, arguments).`
}

function formatConnectedMcpSummary(): string {
  return [...servers.values()].map((server) => `${server.name}: ${server.description}`).join("; ") || "none"
}

function findServer(name: string): McpServer | undefined {
  const normalized = sanitizeToolName(name)
  return servers.get(name) ?? [...servers.values()].find((server) => sanitizeToolName(server.name) === normalized)
}

function findTool(server: McpServer, name: string): McpTool | undefined {
  const normalized = sanitizeToolName(name)
  return server.tools.find((tool) => tool.name === name || sanitizeToolName(tool.name) === normalized)
}

function formatToolDefinition(server: McpServer, selectedTool: McpTool) {
  return { server: server.name, tool: selectedTool.name, description: selectedTool.description ?? "", parameters: selectedTool.inputSchema ?? { type: "object", properties: {} } }
}

type OAuthState = {
  clientInformation?: OAuthClientInformationFull
  tokens?: OAuthTokens
  codeVerifier?: string
}

/**
 * File-backed OAuth client provider for remote MCP servers using OAuth 2.1 + PKCE.
 *
 * The SDK drives discovery, dynamic client registration, PKCE and token refresh.
 * This provider persists the resulting client info / tokens / verifier to disk so
 * the browser login only happens once, and runs a loopback server to catch the
 * authorization redirect during the interactive flow.
 */
class FileOAuthProvider implements OAuthClientProvider {
  private readonly storePath: string
  private readonly redirectUri: string
  private authorizationUrl?: URL

  constructor(private readonly serverName: string, private readonly serverConfig: McpServerConfig) {
    this.storePath = `${OAUTH_STORE_DIR}/${sanitizeToolName(serverName)}.json`
    this.redirectUri = `http://127.0.0.1:${OAUTH_CALLBACK_PORT}/callback`
  }

  get redirectUrl(): string {
    return this.redirectUri
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: `opencode-${this.serverName}`,
      redirect_uris: [this.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: this.serverConfig.scope,
    }
  }

  state(): string {
    return randomBytes(16).toString("hex")
  }

  async clientInformation(): Promise<OAuthClientInformation | undefined> {
    return (await this.read()).clientInformation
  }

  async saveClientInformation(clientInformation: OAuthClientInformationFull): Promise<void> {
    await this.update((state) => ({ ...state, clientInformation }))
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.read()).tokens
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.update((state) => ({ ...state, tokens }))
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.update((state) => ({ ...state, codeVerifier }))
  }

  async codeVerifier(): Promise<string> {
    const verifier = (await this.read()).codeVerifier
    if (!verifier) throw new Error(`No PKCE code verifier saved for ${this.serverName}`)
    return verifier
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    await this.update((state) => {
      if (scope === "all") return {}
      if (scope === "tokens") return { ...state, tokens: undefined }
      if (scope === "client") return { ...state, clientInformation: undefined }
      if (scope === "verifier") return { ...state, codeVerifier: undefined }
      return state
    })
  }

  // The SDK calls this to begin the interactive flow; we stash the URL and open
  // the browser + loopback listener in runInteractiveAuthorization().
  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.authorizationUrl = authorizationUrl
  }

  get authorizationUrlString(): string | undefined {
    return this.authorizationUrl?.toString()
  }

  async runInteractiveAuthorization(): Promise<string> {
    if (!this.authorizationUrl) throw new Error(`No authorization URL captured for ${this.serverName}`)
    const codePromise = waitForOAuthCallback()
    openInBrowser(this.authorizationUrl.toString())
    return codePromise
  }

  private async read(): Promise<OAuthState> {
    try {
      return JSON.parse(await fs.readFile(this.storePath, "utf8")) as OAuthState
    } catch {
      return {}
    }
  }

  private async update(mutate: (state: OAuthState) => OAuthState): Promise<void> {
    const next = mutate(await this.read())
    await fs.mkdir(OAUTH_STORE_DIR, { recursive: true })
    await fs.writeFile(this.storePath, JSON.stringify(next, null, 2), { mode: 0o600 })
  }
}

// Single-shot loopback server that resolves with the OAuth authorization code.
function waitForOAuthCallback(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const requestUrl = new URL(req.url ?? "", `http://127.0.0.1:${OAUTH_CALLBACK_PORT}`)
      if (requestUrl.pathname !== "/callback") {
        res.writeHead(404).end("Not found")
        return
      }
      const code = requestUrl.searchParams.get("code")
      const error = requestUrl.searchParams.get("error")
      res.writeHead(200, { "content-type": "text/html" }).end(
        `<html><body style="font-family:sans-serif"><h2>${code ? "Authorization complete" : "Authorization failed"}</h2><p>You can close this tab and return to opencode.</p></body></html>`,
      )
      server.close()
      if (error) return reject(new Error(`OAuth authorization failed: ${error}`))
      if (!code) return reject(new Error("OAuth callback missing authorization code"))
      resolve(code)
    })
    server.on("error", reject)
    server.listen(OAUTH_CALLBACK_PORT, "127.0.0.1")
    const timer = setTimeout(() => {
      server.close()
      reject(new Error("Timed out waiting for OAuth authorization (5 min)"))
    }, 5 * 60_000)
    const maybeUnref = timer as unknown as { unref?: () => void }
    if (typeof maybeUnref.unref === "function") maybeUnref.unref()
  })
}

function openInBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open"
  try {
    spawn(opener, [url], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref()
  } catch {
    // Browser open is best-effort; URL is also surfaced via startupErrors.
  }
}

function sanitizeToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "tool"
}

function inferServerDescription(name: string): string {
  const normalized = name.toLowerCase()
  if (normalized.includes("snowflake")) return "interactions with Snowflake"
  if (normalized.includes("metabase")) return "interactions with Metabase"
  if (normalized.includes("coralogix")) return "interactions with Coralogix logs and observability"
  return "MCP server tools"
}

function getServerTimeout(server?: McpServerConfig): number {
  return server?.timeout ?? 60_000
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, Object.keys(value as Record<string, unknown>).sort())
}
