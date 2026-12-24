/**
 * Server Registry — Dynamic server connect/disconnect
 * Clone from MCP Spec: capability-driven clients, dynamic server management
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';

/**
 * ServerConfig - server configuration
 * @typedef {Object} ServerConfig
 * @property {string} name
 * @property {string} description
 * @property {string} transport - 'stdio' | 'streamable-http' | 'sse'
 * @property {string} [command]
 * @property {string[]} [args]
 * @property {Object} [env]
 * @property {string} [url]
 * @property {Object} [headers]
 * @property {Object} [auth]
 * @property {string} [auth.type] - 'oauth' | 'api-key' | 'none'
 * @property {Object} [auth.config]
 * @property {Object} [capabilities]
 * @property {boolean} [capabilities.tools]
 * @property {boolean} [capabilities.resources]
 * @property {boolean} [capabilities.prompts]
 * @property {boolean} [capabilities.elicitation]
 * @property {boolean} [capabilities.structuredContent]
 * @property {string} [version]
 * @property {Object} [healthCheck]
 * @property {number} [healthCheck.interval]
 * @property {string} [healthCheck.endpoint]
 * @property {Object} [reconnect]
 * @property {boolean} [reconnect.enabled] - default true
 * @property {number} [reconnect.baseDelayMs] - first backoff delay (default 500)
 * @property {number} [reconnect.factor] - exponential multiplier (default 2)
 * @property {number} [reconnect.maxDelayMs] - backoff cap (default 30000)
 * @property {number} [reconnect.maxAttempts] - retries before giving up (default 5)
 */

/**
 * S1 reconnect policy defaults: exponential backoff with a cap. A server whose
 * health check fails is retried base*factor^(n-1) ms (capped at maxDelayMs),
 * up to maxAttempts times, then reported as gaveUp — never retried forever,
 * never silently dropped. Config `reconnect` overrides any field; the timer is
 * unref'd so a pending retry never holds the process open.
 */
export const DEFAULT_RECONNECT_POLICY = Object.freeze({
  enabled: true,
  baseDelayMs: 500,
  factor: 2,
  maxDelayMs: 30_000,
  maxAttempts: 5,
});

function finiteOr(value, fallback, { min, max } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  let out = n;
  if (min !== undefined) out = Math.max(min, out);
  if (max !== undefined) out = Math.min(max, out);
  return out;
}

/** Clamp a user reconnect policy over the defaults. Pure. */
export function normalizeReconnectPolicy(policy) {
  const p = policy && typeof policy === 'object' ? policy : {};
  return {
    enabled: p.enabled === false ? false : DEFAULT_RECONNECT_POLICY.enabled,
    baseDelayMs: finiteOr(p.baseDelayMs, DEFAULT_RECONNECT_POLICY.baseDelayMs, { min: 1, max: 3_600_000 }),
    factor: finiteOr(p.factor, DEFAULT_RECONNECT_POLICY.factor, { min: 1, max: 10 }),
    maxDelayMs: finiteOr(p.maxDelayMs, DEFAULT_RECONNECT_POLICY.maxDelayMs, { min: 1, max: 3_600_000 }),
    maxAttempts: finiteOr(p.maxAttempts, DEFAULT_RECONNECT_POLICY.maxAttempts, { min: 0, max: 1000 }),
  };
}

/** Backoff delay for retry attempt n (1-based), capped at maxDelayMs. Pure. */
export function backoffDelayMs(policy, attempt) {
  const p = normalizeReconnectPolicy(policy);
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const raw = p.baseDelayMs * Math.pow(p.factor, n - 1);
  return Math.min(raw, p.maxDelayMs);
}

function freshReconnectState() {
  return { attempts: 0, lastAttemptAt: null, nextRetryAt: null, lastError: null, gaveUp: false, timer: null };
}

/**
 * ServerConnection - server connection state
 * @typedef {Object} ServerConnection
 * @property {string} id
 * @property {ServerConfig} config
 * @property {string} status - 'disconnected' | 'connecting' | 'connected' | 'error' | 'disconnecting'
 * @property {string} [connectedAt]
 * @property {string} [lastError]
 * @property {string[]} tools
 * @property {string[]} resources
 * @property {string[]} prompts
 * @property {any} client - MCP client instance
 * @property {Object} [reconnect] - S1 backoff state
 * @property {number} [reconnect.attempts]
 * @property {number|null} [reconnect.nextRetryAt]
 * @property {string|null} [reconnect.lastError]
 * @property {boolean} [reconnect.gaveUp]
 */

export class ServerRegistry {
  constructor() {
    this.servers = new Map();
    this.healthCheckIntervals = new Map();
  }

  // Register a server configuration
  register(config) {
    const existing = this.servers.get(config.name);
    if (existing) {
      // Update config
      existing.config = config;
      return existing;
    }

    const connection = {
      id: uuidv4(),
      config,
      status: 'disconnected',
      tools: [],
      resources: [],
      prompts: [],
      client: null,
      reconnect: freshReconnectState(),
    };

    this.servers.set(config.name, connection);
    return connection;
  }

  // Get server connection
  get(name) {
    return this.servers.get(name);
  }

  // Get all servers
  getAll() {
    return Array.from(this.servers.values());
  }

  // Get connected servers
  getConnected() {
    return Array.from(this.servers.values()).filter(s => s.status === 'connected');
  }

  // Connect to a server. `opts.internal` marks a reconnect-policy retry: the
  // backoff attempt counter is preserved so a retry chain still gives up at
  // maxAttempts; a public connect() always starts a fresh attempt chain.
  async connect(name, opts = {}) {
    const server = this.servers.get(name);
    if (!server) throw new Error(`Server ${name} not registered`);
    if (server.status === 'connected') return server;
    if (server.status === 'connecting') {
      // Wait for existing connection attempt
      await this.waitForConnection(name);
      return this.servers.get(name);
    }

    server.status = 'connecting';
    server.lastError = undefined;
    if (!opts.internal) {
      this.clearReconnectTimer(server);
      server.reconnect = freshReconnectState();
    }

    try {
      const client = await this.createClient(server.config);
      server.client = client;

      // Initialize MCP session
      const initializeResult = await this.initializeSession(client, server.config);
      server.serverInfo = initializeResult?.serverInfo;
      server.protocolVersion = initializeResult?.protocolVersion;
      server.capabilities = initializeResult?.capabilities;

      // Discover capabilities
      await this.discoverCapabilities(server);

      server.status = 'connected';
      server.connectedAt = new Date().toISOString();
      // A successful (re)connection is a fresh start for the backoff chain.
      this.clearReconnectTimer(server);
      server.reconnect = freshReconnectState();

      // Start health checks
      this.startHealthCheck(server);

      return server;
    } catch (error) {
      server.status = 'error';
      server.lastError = error instanceof Error ? error.message : String(error);
      server.reconnect.lastError = server.lastError;
      // A failed handshake must not leave the spawned child (or a half-open
      // client) attached, or every retry leaks another process.
      this.stopHealthCheck(name);
      try {
        await server.client?.close?.();
      } catch { /* already dead */ }
      server.client = null;
      throw error;
    }
  }

  // Disconnect from a server
  async disconnect(name) {
    const server = this.servers.get(name);
    if (!server) return;
    if (server.status === 'disconnected') return;

    server.status = 'disconnecting';

    // Stop health checks and cancel any pending reconnect retry
    this.stopHealthCheck(name);
    this.clearReconnectTimer(server);
    server.reconnect = freshReconnectState();

    // Close MCP client
    if (server.client) {
      try {
        await server.client.close?.();
      } catch (e) {
        // Ignore close errors
      }
      server.client = null;
    }

    server.status = 'disconnected';
    server.tools = [];
    server.resources = [];
    server.prompts = [];
    server.resourceTemplates = [];
  }

  // Connect to multiple servers (for task)
  async connectForTask(serverNames) {
    const results = await Promise.allSettled(
      serverNames.map(name => this.connect(name))
    );

    const connected = [];
    const errors = [];

    for (const result of results) {
      if (result.status === 'fulfilled') {
        connected.push(result.value);
      } else {
        errors.push(result.reason);
      }
    }

    if (errors.length > 0 && connected.length === 0) {
      throw new AggregateError(errors, 'Failed to connect to any servers');
    }

    return connected;
  }

  // Auto-connect based on tool needs
  async autoConnectForTools(toolNames) {
    const neededServers = new Set();
    const owns = (tool) => {
      const name = typeof tool === 'string' ? tool : tool?.name;
      return toolNames.includes(name);
    };

    for (const server of this.servers.values()) {
      // server.tools is only filled after connecting; the registered config is
      // the only capability list available before that, so consult both.
      const configTools = server.config?.tools || [];
      if (server.tools.some(owns) || configTools.some(owns)) {
        neededServers.add(server.config.name);
      }
    }

    return this.connectForTask(Array.from(neededServers));
  }

  // Private methods

  async createClient(config) {
    // In production, use @modelcontextprotocol/sdk
    // This is a mock interface
    switch (config.transport) {
      case 'stdio':
        return this.createStdioClient(config);
      case 'streamable-http':
        return this.createHttpClient(config);
      case 'sse':
        return this.createSSEClient(config);
      default:
        throw new Error(`Unknown transport: ${config.transport}`);
    }
  }

  async createStdioClient(config) {
    const { spawn } = await import('node:child_process');
    // `config.env` is merged over process.env so callers can override any
    // inherited value (for example BASIC_MEMORY_* settings). `config.cwd`
    // lets a join run in its own project directory.
    const child = spawn(config.command || 'npx', config.args || [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: config.cwd,
      env: { ...process.env, ...config.env },
    });

    // JSON-RPC over stdio is request/response by id, and the stream is framed
    // by newlines. Write-only `send()` made every caller read `undefined` as if
    // it were the server's reply, so the handshake could never be validated.
    const pending = new Map(); // id -> { resolve, reject, timer }
    const listeners = new Set();
    let buffer = '';
    let stderr = '';
    child.stderr?.on('data', (data) => {
      // Keep only a bounded tail for error messages; never parse stderr as JSON-RPC.
      stderr = (stderr + data.toString()).slice(-4096);
    });
    // Writes to a child that already died raise EPIPE on stdin; let the
    // request/exit handlers report it instead of crashing the process.
    child.stdin?.on('error', () => {});

    const settle = (id, fn) => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      fn(entry);
    };

    const dispatch = (msg) => {
      if (msg && msg.id !== undefined) {
        settle(msg.id, (entry) => (msg.error
          ? entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          : entry.resolve(msg)));
      }
      for (const handler of listeners) handler(msg);
    };

    child.stdout.on('data', (data) => {
      buffer += data.toString();
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try { dispatch(JSON.parse(line)); } catch { /* non-JSON log line */ }
      }
    });
    child.on('exit', (code) => {
      for (const id of Array.from(pending.keys())) {
        settle(id, (entry) => entry.reject(new Error(`MCP server exited (${code})`)));
      }
    });
    // A missing executable emits 'error' (not 'exit'); without a listener it
    // would crash the whole harness process instead of failing the connect.
    child.on('error', (error) => {
      const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
      for (const id of Array.from(pending.keys())) {
        settle(id, (entry) => entry.reject(new Error(`MCP server failed to start (${error.message})${detail}`)));
      }
    });

    return {
      type: 'stdio',
      process: child,
      send: (msg) => {
        if (msg.id === undefined) {
          try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch { /* child gone */ }
          return Promise.resolve({});
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            settle(msg.id, (entry) => entry.reject(new Error(`MCP request timeout: ${msg.method}`)));
          }, config.requestTimeout || 30000);
          // Register before writing so an immediate exit/error still settles it.
          pending.set(msg.id, { resolve, reject, timer });
          try {
            child.stdin.write(JSON.stringify(msg) + '\n');
          } catch (error) {
            settle(msg.id, (entry) => entry.reject(error));
          }
        });
      },
      onMessage: (handler) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      close: async () => {
        for (const id of Array.from(pending.keys())) {
          settle(id, (entry) => entry.reject(new Error('MCP client closed')));
        }
        child.kill();
      },
    };
  }

  async createHttpClient(config) {
    const baseUrl = config.url?.replace(/\/$/, '');
    let sessionId = null;

    return {
      type: 'streamable-http',
      url: baseUrl,
      headers: config.headers || {},
      async send(msg) {
        const response = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            // Both are required by the streamable-HTTP transport; without
            // Accept a spec-compliant server rejects the request.
            Accept: 'application/json, text/event-stream',
            ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
            ...config.headers,
          },
          body: JSON.stringify(msg),
        });
        // The server assigns a session on initialize; every later request
        // must present it or the session cannot continue.
        const assigned = response.headers.get('mcp-session-id');
        if (assigned) sessionId = assigned;
        // Notifications get 202 Accepted with an empty body: .json() throws on it.
        if (response.status === 202 || response.status === 204) return {};
        if (!response.ok) {
          throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
        }
        const text = await response.text();
        return text ? JSON.parse(text) : {};
      },
      close: async () => {},
    };
  }

  async createSSEClient(config) {
    // SSE client (deprecated)
    return {
      type: 'sse',
      url: config.url,
      headers: config.headers || {},
      async send(msg) {
        const response = await fetch(`${config.url}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...config.headers,
          },
          body: JSON.stringify(msg),
        });
        return response.json();
      },
      close: async () => {},
    };
  }

  async initializeSession(client, config) {
    // MCP initialize handshake. Client capabilities are spec objects (for
    // example elicitation: {}), never booleans — a compliant server such as
    // Basic Memory's FastMCP rejects booleans as invalid request parameters.
    // Tools/resources/prompts are server capabilities, discovered later; the
    // config flags only control which list calls discoverCapabilities makes.
    const clientCapabilities = {};
    if (config.capabilities?.elicitation === true) clientCapabilities.elicitation = {};
    if (config.capabilities?.structuredContent === true) {
      clientCapabilities.experimental = { structuredContent: true };
    }
    const initMsg = {
      jsonrpc: '2.0',
      id: uuidv4(),
      method: 'initialize',
      params: {
        protocolVersion: config.protocolVersion || '2025-06-18',
        capabilities: clientCapabilities,
        clientInfo: {
          name: 'steroids-harness',
          version: '0.0.2',
        },
      },
    };

    const response = await client.send(initMsg);
    if (response.error) {
      throw new Error(`Initialize failed: ${response.error.message}`);
    }
    if (!response.result) {
      throw new Error('Initialize failed: server returned no result');
    }

    // Send initialized notification (no id, so no response is expected)
    await client.send({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    return response.result;
  }

  async discoverCapabilities(server) {
    const client = server.client;
    if (!client) return;

    // Discover tools
    if (server.config.capabilities?.tools !== false) {
      try {
        const response = await client.send({
          jsonrpc: '2.0',
          id: uuidv4(),
          method: 'tools/list',
        });
        if (response.result?.tools) {
          server.tools = response.result.tools.map((t) => t.name);
        }
      } catch (e) {
        // Tools not supported
      }
    }

    // Discover resources
    if (server.config.capabilities?.resources !== false) {
      try {
        const response = await client.send({
          jsonrpc: '2.0',
          id: uuidv4(),
          method: 'resources/list',
        });
        if (response.result?.resources) {
          server.resources = response.result.resources.map((r) => r.uri);
        }
      } catch (e) {
        // Resources not supported
      }
    }

    // Discover resource templates (best effort; not every server supports them)
    if (server.config.capabilities?.resources !== false) {
      try {
        const response = await client.send({
          jsonrpc: '2.0',
          id: uuidv4(),
          method: 'resources/templates/list',
        });
        if (Array.isArray(response.result?.resourceTemplates)) {
          server.resourceTemplates = response.result.resourceTemplates.map((r) => r.uriTemplate);
        }
      } catch (e) {
        // Templates not supported
      }
    }

    // Discover prompts
    if (server.config.capabilities?.prompts !== false) {
      try {
        const response = await client.send({
          jsonrpc: '2.0',
          id: uuidv4(),
          method: 'prompts/list',
        });
        if (response.result?.prompts) {
          server.prompts = response.result.prompts.map((p) => p.name);
        }
      } catch (e) {
        // Prompts not supported
      }
    }
  }

  startHealthCheck(server) {
    if (server.config.healthCheck?.interval) {
      const interval = setInterval(async () => {
        try {
          await server.client.send({
            jsonrpc: '2.0',
            id: uuidv4(),
            method: 'ping',
          });
          // A healthy ping clears a previous health failure mark.
          if (server.status === 'error' && !server.reconnect.timer && !server.reconnect.gaveUp) {
            server.status = 'connected';
            server.lastError = undefined;
          }
        } catch (e) {
          server.status = 'error';
          server.lastError = e instanceof Error ? e.message : String(e);
          server.reconnect.lastError = server.lastError;
          this.stopHealthCheck(server.config.name);
          // S1: exponential capped reconnect policy — retry on backoff, give
          // up honestly at maxAttempts instead of looping forever.
          this.scheduleReconnect(server);
        }
      }, server.config.healthCheck.interval);
      // A health interval must never keep the process alive on its own.
      interval.unref?.();

      this.healthCheckIntervals.set(server.config.name, interval);
    }
  }

  /**
   * S1: schedule the next reconnect attempt with exponential backoff.
   * Attempts are counted before the retry fires, so a chain that keeps
   * failing ends at maxAttempts with gaveUp=true — doctor can surface it.
   * The timer is unref'd: a pending retry never holds the harness open.
   */
  scheduleReconnect(server) {
    const policy = normalizeReconnectPolicy(server.config.reconnect);
    const state = server.reconnect ?? (server.reconnect = freshReconnectState());
    if (!policy.enabled || state.gaveUp || state.timer) return;
    if (state.attempts >= policy.maxAttempts) {
      state.gaveUp = true;
      state.nextRetryAt = null;
      return;
    }
    const delay = backoffDelayMs(policy, state.attempts + 1);
    state.nextRetryAt = Date.now() + delay;
    state.timer = setTimeout(() => {
      state.timer = null;
      state.nextRetryAt = null;
      state.attempts += 1;
      state.lastAttemptAt = new Date().toISOString();
      this.connect(server.config.name, { internal: true }).catch(() => {
        // Still down: back off again (or give up at maxAttempts).
        this.scheduleReconnect(server);
      });
    }, delay);
    state.timer.unref?.();
  }

  clearReconnectTimer(server) {
    if (server?.reconnect?.timer) {
      clearTimeout(server.reconnect.timer);
      server.reconnect.timer = null;
    }
    if (server?.reconnect) server.reconnect.nextRetryAt = null;
  }

  /** Plain per-server state for `server list` and doctor (no client refs). */
  describeServers() {
    return Array.from(this.servers.values()).map((s) => {
      const policy = normalizeReconnectPolicy(s.config.reconnect);
      const rc = s.reconnect ?? freshReconnectState();
      return {
        name: s.config.name,
        transport: s.config.transport ?? null,
        status: s.status,
        tools: s.tools.length,
        resources: s.resources.length,
        prompts: s.prompts.length,
        connectedAt: s.connectedAt ?? null,
        lastError: s.lastError ?? null,
        reconnect: {
          enabled: policy.enabled,
          attempts: rc.attempts,
          maxAttempts: policy.maxAttempts,
          lastAttemptAt: rc.lastAttemptAt,
          nextRetryAt: rc.nextRetryAt,
          lastError: rc.lastError,
          gaveUp: rc.gaveUp === true,
        },
      };
    });
  }

  stopHealthCheck(name) {
    const interval = this.healthCheckIntervals.get(name);
    if (interval) {
      clearInterval(interval);
      this.healthCheckIntervals.delete(name);
    }
  }

  async waitForConnection(name, timeout = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const server = this.servers.get(name);
      if (server?.status === 'connected' || server?.status === 'error') {
        return;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`Connection timeout for ${name}`);
  }

  // Get server by tool name
  getServerForTool(toolName) {
    for (const server of this.servers.values()) {
      if (server.tools.includes(toolName)) {
        return server;
      }
    }
    return undefined;
  }

  // Get server by resource URI
  getServerForResource(uri) {
    for (const server of this.servers.values()) {
      if (server.resources.some(r => uri.startsWith(r))) {
        return server;
      }
    }
    return undefined;
  }

  // Get server by prompt name
  getServerForPrompt(promptName) {
    for (const server of this.servers.values()) {
      if (server.prompts.includes(promptName)) {
        return server;
      }
    }
    return undefined;
  }

  // Cleanup all
  async shutdown() {
    for (const name of this.servers.keys()) {
      await this.disconnect(name);
    }
    for (const interval of this.healthCheckIntervals.values()) {
      clearInterval(interval);
    }
    this.healthCheckIntervals.clear();
  }
}

// Singleton
let globalRegistry = null;

export function getServerRegistry() {
  if (!globalRegistry) {
    globalRegistry = new ServerRegistry();
  }
  return globalRegistry;
}

export function setServerRegistry(registry) {
  globalRegistry = registry;
}

/**
 * Build a Steroids user-config `mcp.servers.<name>` stdio entry.
 * Pure: no registration, no spawn, no file writes. Only keys accepted by the
 * Steroids config schema (apps/steroids-cli/packages/adapters/src/config/schema.ts)
 * are emitted; legacy keys (`environment`, `enable`, `remote`) are not used.
 *
 * @param {object} opts
 * @param {string} opts.command
 * @param {string[]} [opts.args]
 * @param {Record<string,string>} [opts.env]
 * @param {string} [opts.cwd]
 * @param {boolean} [opts.enabled]
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.alwaysLoad]
 * @param {'auto'|'legacy'|'2026-07-28'} [opts.protocolVersion]
 * @returns {Record<string, unknown>}
 */
export function toMcpServerEntry({
  command,
  args = [],
  env,
  cwd,
  enabled = true,
  timeoutMs,
  alwaysLoad,
  protocolVersion,
} = {}) {
  if (typeof command !== "string" || !command.trim()) {
    throw new Error("toMcpServerEntry: command is required");
  }
  const entry = { type: "stdio", command };
  if (Array.isArray(args) && args.length) entry.args = args.map(String);
  if (cwd) entry.cwd = String(cwd);
  if (env) entry.env = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)]));
  entry.enabled = Boolean(enabled);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) entry.timeoutMs = timeoutMs;
  if (typeof alwaysLoad === "boolean") entry.alwaysLoad = alwaysLoad;
  if (protocolVersion) entry.protocolVersion = protocolVersion;
  return entry;
}