/**
 * Progressive Tool Discovery — 3-layer: catalog → inspect → execute
 * Clone from MCP Spec + Block (60+ servers): 150K→2K tokens, load on demand
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';
import { StandardTool } from '../tools/standard-tool.mjs';

/**
 * ToolCatalogEntry - lightweight catalog entry
 * @typedef {Object} ToolCatalogEntry
 * @property {string} name
 * @property {string} description
 * @property {string} server
 * @property {boolean} [readOnlyHint]
 * @property {boolean} [destructiveHint]
 * @property {boolean} [idempotentHint]
 * @property {string[]} [tags]
 */

/**
 * ServerInfo - server registration info
 * @typedef {Object} ServerInfo
 * @property {string} name
 * @property {string} description
 * @property {string} transport - 'stdio' | 'streamable-http' | 'sse'
 * @property {string} [command]
 * @property {string[]} [args]
 * @property {string} [url]
 * @property {Object} [headers]
 * @property {boolean} connected
 * @property {ToolCatalogEntry[]} tools
 */

// ─── S3: dry-run argument validation ─────────────────────────────────────────
// Zero-dep validator for the common JSON Schema subset MCP tools use. Used by
// `tools call --dry-run`: validate args against the tool's inputSchema WITHOUT
// executing. Unknown schema types are errors (fail closed); unknown keywords
// are ignored (the subset is a floor, not a ceiling).

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return t; // string | boolean | object | undefined | function
}

function matchesType(value, expected) {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

/**
 * Validate `args` against an MCP tool `inputSchema`. Returns
 * { valid, errors: [{ path, message }] } — errors are empty iff valid.
 * Supports: object roots, type (string/number/integer/boolean/array/object/null),
 * required, properties, enum, items, minItems/maxItems, minLength/maxLength,
 * minimum/maximum, exclusiveMinimum/exclusiveMaximum (numeric).
 */
export function validateToolArgs(args, inputSchema) {
  const errors = [];
  const schema = inputSchema && typeof inputSchema === 'object' ? inputSchema : {};
  const add = (path, message) => errors.push({ path, message });

  const checkValue = (value, sch, path) => {
    if (!sch || typeof sch !== 'object') return; // no constraints -> anything goes
    if (sch.type !== undefined) {
      const types = Array.isArray(sch.type) ? sch.type : [sch.type];
      if (!types.some((t) => matchesType(value, t))) {
        add(path, `expected type ${types.join('|')}, got ${typeOf(value)}`);
        return; // type mismatch: property-level checks below would be noise
      }
    }
    if (Array.isArray(sch.enum) && !sch.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
      add(path, `value not in enum ${JSON.stringify(sch.enum)}`);
    }
    const t = typeOf(value);
    if (t === 'object' && value !== null) {
      for (const req of Array.isArray(sch.required) ? sch.required : []) {
        if (!(req in value)) add(path ? `${path}.${req}` : req, 'missing required property');
      }
      const props = sch.properties && typeof sch.properties === 'object' ? sch.properties : null;
      if (props) {
        for (const [key, val] of Object.entries(value)) {
          if (props[key]) checkValue(val, props[key], path ? `${path}.${key}` : key);
        }
        if (sch.additionalProperties === false) {
          for (const key of Object.keys(value)) {
            if (!props[key]) add(path ? `${path}.${key}` : key, 'additional property not allowed');
          }
        }
      }
    } else if (t === 'array') {
      if (Number.isFinite(sch.minItems) && value.length < sch.minItems) {
        add(path, `array has ${value.length} items, minItems is ${sch.minItems}`);
      }
      if (Number.isFinite(sch.maxItems) && value.length > sch.maxItems) {
        add(path, `array has ${value.length} items, maxItems is ${sch.maxItems}`);
      }
      if (sch.items && typeof sch.items === 'object' && !Array.isArray(sch.items)) {
        value.forEach((item, i) => checkValue(item, sch.items, `${path}[${i}]`));
      }
    } else if (t === 'string') {
      if (Number.isFinite(sch.minLength) && value.length < sch.minLength) {
        add(path, `string length ${value.length} < minLength ${sch.minLength}`);
      }
      if (Number.isFinite(sch.maxLength) && value.length > sch.maxLength) {
        add(path, `string length ${value.length} > maxLength ${sch.maxLength}`);
      }
    } else if (t === 'integer' || t === 'number') {
      if (Number.isFinite(sch.minimum) && value < sch.minimum) add(path, `value ${value} < minimum ${sch.minimum}`);
      if (Number.isFinite(sch.maximum) && value > sch.maximum) add(path, `value ${value} > maximum ${sch.maximum}`);
      if (Number.isFinite(sch.exclusiveMinimum) && value <= sch.exclusiveMinimum) {
        add(path, `value ${value} <= exclusiveMinimum ${sch.exclusiveMinimum}`);
      }
      if (Number.isFinite(sch.exclusiveMaximum) && value >= sch.exclusiveMaximum) {
        add(path, `value ${value} >= exclusiveMaximum ${sch.exclusiveMaximum}`);
      }
    }
  };

  if (schema.type !== undefined && !Array.isArray(schema.type)) {
    // A declared root type must hold (e.g. a tool whose inputSchema is an array).
    if (!matchesType(args, schema.type)) {
      add('', `expected root type ${schema.type}, got ${typeOf(args)}`);
      return { valid: false, errors };
    }
  }
  checkValue(args, schema, '');
  return { valid: errors.length === 0, errors };
}

export class ToolCatalog {
  constructor() {
    this.entries = new Map();
    this.servers = new Map();
    this.searchIndex = new Map(); // keyword -> tool names
  }

  // Register a server and its tools
  registerServer(server) {
    this.servers.set(server.name, server);
    for (const tool of server.tools) {
      this.entries.set(tool.name, tool);
      this.indexTool(tool);
    }
  }

  // Index tool for keyword search
  indexTool(tool) {
    const keywords = this.extractKeywords(tool.name, tool.description);
    for (const keyword of keywords) {
      if (!this.searchIndex.has(keyword)) {
        this.searchIndex.set(keyword, new Set());
      }
      this.searchIndex.get(keyword).add(tool.name);
    }
  }

  extractKeywords(name, description) {
    const text = `${name} ${description}`.toLowerCase();
    // Simple keyword extraction - in production use BM25 or embeddings
    return text
      .split(/[\s_\-.:()[\]{},]+/)
      .filter(w => w.length > 2)
      .slice(0, 20);
  }

  // Layer 1: Search catalog (lightweight)
  search(query, limit = 10) {
    const keywords = this.extractKeywords(query, '');
    const scores = new Map();
    const bump = (toolName, by) => scores.set(toolName, (scores.get(toolName) || 0) + by);

    for (const keyword of keywords) {
      const exact = this.searchIndex.get(keyword);
      if (exact) {
        for (const toolName of exact) bump(toolName, 2);
      }
      // Substring fallback: "file" should find tools indexed under "files",
      // "paths", "profile" — exact-token-only search returned [] for common
      // queries, which read as a broken catalog.
      if (keyword.length >= 3) {
        for (const [indexed, tools] of this.searchIndex) {
          if (indexed === keyword) continue;
          if (indexed.includes(keyword) || keyword.includes(indexed)) {
            for (const toolName of tools) bump(toolName, 1);
          }
        }
      }
    }

    return Array.from(scores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([name]) => this.entries.get(name))
      .filter(Boolean);
  }

  // Get all tools (for small catalogs)
  getAll() {
    return Array.from(this.entries.values());
  }

  // Get tool by name
  get(name) {
    return this.entries.get(name);
  }

  // Get tools by server
  getByServer(serverName) {
    const server = this.servers.get(serverName);
    return server?.tools || [];
  }

  // Get servers
  getServers() {
    return Array.from(this.servers.values());
  }
}

export class ServerRegistry {
  constructor() {
    this.servers = new Map();
    this.connections = new Map(); // MCP client connections
    this.connecting = new Map(); // serverName -> in-flight connect promise
  }

  register(server) {
    this.servers.set(server.name, server);
  }

  get(name) {
    return this.servers.get(name);
  }

  findServerForTool(toolName) {
    for (const server of this.servers.values()) {
      // tools are catalog objects here but plain name strings in the other
      // registry; accept both instead of throwing on `.name` of a string.
      if ((server.tools || []).some(t => (typeof t === 'string' ? t : t?.name) === toolName)) {
        return server;
      }
    }
    return undefined;
  }

  async ensureConnected(serverName) {
    const server = this.servers.get(serverName);
    if (!server) throw new Error(`Server ${serverName} not found`);
    if (server.connected && this.connections.has(serverName)) {
      return this.connections.get(serverName);
    }
    // Two concurrent callers used to spawn two children and orphan the first.
    if (this.connecting.has(serverName)) return this.connecting.get(serverName);

    const pending = (async () => {
      let connection;
      try {
        // Connect based on transport
        switch (server.transport) {
          case 'stdio':
            connection = await this.connectStdio(server);
            break;
          case 'streamable-http':
            connection = await this.connectStreamableHttp(server);
            break;
          case 'sse':
            connection = await this.connectSSE(server);
            break;
          default:
            throw new Error(`Unknown transport: ${server.transport}`);
        }
      } catch (error) {
        this.connections.get(serverName)?.process?.kill?.();
        this.connections.delete(serverName);
        server.connected = false;
        throw error;
      }

      this.connections.set(serverName, connection);
      server.connected = true;
      return connection;
    })().finally(() => this.connecting.delete(serverName));

    this.connecting.set(serverName, pending);
    return pending;
  }

  async connectStdio(server) {
    // Spawn stdio process and return MCP client
    // In production, use @modelcontextprotocol/sdk client
    const { spawn } = await import('child_process');
    const child = spawn(server.command || 'npx', server.args || ['mcp-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { type: 'stdio', process: child };
  }

  async connectStreamableHttp(server) {
    // Return HTTP client for streamable HTTP
    return {
      type: 'streamable-http',
      url: server.url,
      headers: server.headers,
    };
  }

  async connectSSE(server) {
    // Return SSE client (deprecated but supported)
    return {
      type: 'sse',
      url: server.url,
      headers: server.headers,
    };
  }

  async disconnect(serverName) {
    const connection = this.connections.get(serverName);
    if (connection?.process) {
      connection.process.kill();
    }
    this.connections.delete(serverName);
    const server = this.servers.get(serverName);
    if (server) server.connected = false;
  }
}

export class ToolDiscovery {
  constructor(progressiveMode = true) {
    this.catalog = new ToolCatalog();
    this.registry = new ServerRegistry();
    this.loadedSchemas = new Map(); // Full schemas loaded on demand
    this.progressiveMode = progressiveMode;
  }

  // Initialize with servers
  async initialize(servers) {
    for (const server of servers) {
      this.registry.register(server);
      this.catalog.registerServer(server);
    }
  }

  // Layer 1: Search catalog (meta-tool)
  // Returns lightweight entries: name + description only
  async searchTools(query, limit = 10) {
    return this.catalog.search(query, limit);
  }

  // Layer 2: Get full tool schema (inspect)
  async getToolSchema(toolName) {
    // Check cache
    if (this.loadedSchemas.has(toolName)) {
      return this.loadedSchemas.get(toolName);
    }

    // First check catalog for built-in tools
    const catalogEntry = this.catalog.get(toolName);
    if (catalogEntry) {
      // Built-in tool - return mock schema
      const schema = {
        name: toolName,
        description: catalogEntry.description,
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: {} },
        annotations: {
          readOnlyHint: catalogEntry.readOnlyHint || false,
          destructiveHint: catalogEntry.destructiveHint || false,
          idempotentHint: catalogEntry.idempotentHint ?? true,
          openWorldHint: false,
        },
      };
      this.loadedSchemas.set(toolName, schema);
      return schema;
    }

    // Fall back to server registry for external MCP servers
    const server = this.registry.findServerForTool(toolName);
    if (!server) {
      throw new Error(`No server provides tool ${toolName}`);
    }

    const connection = await this.registry.ensureConnected(server.name);

    // Fetch schema from server
    // In production, use MCP protocol: tools/call with tool schema request
    const schema = await this.fetchToolSchema(connection, toolName);

    this.loadedSchemas.set(toolName, schema);
    return schema;
  }

  async fetchToolSchema(connection, toolName) {
    // Mock implementation - replace with actual MCP client call
    return {
      name: toolName,
      description: `Tool ${toolName}`,
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    };
  }

  // Layer 3: Execute tool
  async callTool(toolName, args, context = {}) {
    // First check catalog for built-in tools
    const catalogEntry = this.catalog.get(toolName);
    if (catalogEntry) {
      // Built-in tool - execute via harness run.mjs
      // Map tool name to harness command
      const commandMap = {
        'context': ['context'],
        'check': ['check'],
        'evidence': ['evidence'],
        'gate': ['gate'],
        'lessons': ['lessons'],
        'probe': ['probe'],
        'compare': ['compare'],
        'craft': ['craft'],
        'status': ['status'],
        'doctor': ['doctor'],
        'graph': ['graph'],
        'tools': ['tools'],
        'memory': ['memory'],
        'eval': ['eval'],
        'server': ['server'],
        'resume': ['resume'],
      };
      
      const cmd = commandMap[toolName] || [toolName];
      // For demo purposes, return mock result
      return {
        success: true,
        data: `Executed built-in tool: ${toolName}`,
        requestId: context.requestId || uuidv4(),
      };
    }

    // Fall back to server registry for external MCP servers
    const server = this.registry.findServerForTool(toolName);
    if (!server) {
      throw new Error(`No server provides tool ${toolName}`);
    }

    const connection = await this.registry.ensureConnected(server.name);

    // Execute via MCP protocol
    const result = await this.executeTool(connection, toolName, args, context.requestId);

    return result;
  }

  async executeTool(connection, toolName, args, requestId) {
    // Mock implementation - replace with actual MCP client call
    return {
      success: true,
      data: `Result from ${toolName}`,
      requestId,
    };
  }

  /**
   * S3: dry-run — validate arguments against the tool's inputSchema WITHOUT
   * executing. Resolution order for the schema:
   *   1. an explicitly passed `opts.schema` (caller fetched the real one),
   *   2. the tool's registered `inputSchema` on the catalog/registry entry,
   *   3. the discovered schema via getToolSchema() (mock for built-ins until
   *      the server exposes real inputSchemas — honest placeholder, flagged).
   * Never calls executeTool/callTool; `executed` is always false.
   */
  async dryRunCall(toolName, args = {}, opts = {}) {
    const fail = (message) => ({
      dryRun: true,
      tool: toolName,
      executed: false,
      valid: false,
      errors: [{ path: '', message }],
    });
    try {
      let schema = opts.schema ?? null;
      let source = opts.schema ? 'provided' : null;
      if (!schema) {
        const entry = this.catalog.get(toolName)
          ?? this.registry.findServerForTool(toolName)?.tools?.find(
            (t) => (typeof t === 'string' ? null : t?.name === toolName ? t : null),
          );
        if (entry && entry.inputSchema && typeof entry.inputSchema === 'object') {
          schema = entry.inputSchema;
          source = 'catalog';
        }
      }
      if (!schema) {
        const discovered = await this.getToolSchema(toolName);
        schema = discovered?.inputSchema ?? null;
        source = discovered?.inputSchema ? 'discovered' : null;
      }
      if (!schema) return fail(`no inputSchema available for tool ${toolName}; cannot validate`);
      const { valid, errors } = validateToolArgs(args, schema);
      return {
        dryRun: true,
        tool: toolName,
        executed: false,
        valid,
        errors,
        schemaSource: source,
        schema,
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  // Get catalog for model (progressive mode: lightweight)
  getCatalogForModel() {
    if (!this.progressiveMode) {
      return this.catalog.getAll();
    }
    // In progressive mode, model only gets search_tools meta-tool
    // This returns empty - model must use search_tools
    return [];
  }

  // Meta-tools exposed to model
  getMetaTools() {
    return {
      search_tools: {
        name: 'search_tools',
        description: 'Search available tools by keyword. Returns name and description only.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What you are looking for' },
            limit: { type: 'number', description: 'Max results', default: 10 },
          },
          required: ['query'],
        },
        annotations: { readOnlyHint: true },
      },
      get_tool_schema: {
        name: 'get_tool_schema',
        description: 'Get full input/output schema for a specific tool.',
        inputSchema: {
          type: 'object',
          properties: {
            tool_name: { type: 'string', description: 'Exact tool name from search_tools' },
          },
          required: ['tool_name'],
        },
        annotations: { readOnlyHint: true },
      },
      call_tool: {
        name: 'call_tool',
        description: 'Execute a tool with arguments.',
        inputSchema: {
          type: 'object',
          properties: {
            tool_name: { type: 'string', description: 'Exact tool name' },
            arguments: { type: 'object', description: 'Tool arguments per schema' },
          },
          required: ['tool_name', 'arguments'],
        },
        annotations: { readOnlyHint: false },
      },
    };
  }

  // Enable/disable progressive mode
  setProgressiveMode(enabled) {
    this.progressiveMode = enabled;
  }

  // Get stats
  getStats() {
    return {
      totalTools: this.catalog.getAll().length,
      loadedSchemas: this.loadedSchemas.size,
      servers: this.registry.servers?.size ?? 0,
      progressiveMode: this.progressiveMode,
    };
  }
}

// Graph node for tool discovery
export async function toolDiscoveryNode(state, discovery) {
  // In progressive mode, just ensure catalog is populated
  if (state.tools.progressiveMode) {
    return {
      tools: {
        ...state.tools,
        catalog: discovery.getCatalogForModel(),
      },
    };
  }

  // In non-progressive mode, load all schemas
  const schemas = {};
  for (const tool of state.tools.catalog) {
    schemas[tool.name] = await discovery.getToolSchema(tool.name);
  }

  return {
    tools: {
      ...state.tools,
      loaded: schemas,
    },
  };
}

// Helper to add tools to state from catalog search
export function addToolsFromSearch(state, tools) {
  const existing = new Set(state.tools.catalog.map(t => t.name));
  const newTools = tools.filter(t => !existing.has(t.name));
  return {
    ...state,
    tools: {
      ...state.tools,
      catalog: [...state.tools.catalog, ...newTools],
    },
  };
}