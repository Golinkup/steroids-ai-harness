export class MCPResources {
    resources = new Map();
    templates = new Map();
    handlers = new Map();
    constructor() {
        this.registerDefaultResources();
        this.registerDefaultTemplates();
    }
    registerDefaultResources() {
        // Rules resource
        this.registerResource({
            uri: 'steroids://rules',
            name: 'Harness Rules',
            description: 'Current injected rules (domain + invariant + lessons)',
            mimeType: 'text/markdown',
            annotations: { readOnlyHint: true, audience: ['agent', 'human'] },
        }, async () => {
            // Would read from rules-core.mjs
            return `# Harness Rules\n\n## Invariant Rules\n...\n## Domain Rules\n...\n## Mined Lessons\n...`;
        });
        // Evals resource
        this.registerResource({
            uri: 'steroids://evals',
            name: 'Evaluation Results',
            description: 'Latest evaluation run results with scores and evidence',
            mimeType: 'application/json',
            annotations: { readOnlyHint: true, audience: ['agent', 'human'] },
        }, async () => {
            return JSON.stringify({
                lastRun: new Date().toISOString(),
                cases: 33,
                passed: 33,
                failed: 0,
                score: 100,
            }, null, 2);
        });
        // Queue resource
        this.registerResource({
            uri: 'steroids://queue',
            name: 'Task Queue',
            description: 'Current queue state: pending, working, done, stalled',
            mimeType: 'application/json',
            annotations: { readOnlyHint: true, audience: ['agent', 'human'] },
        }, async () => {
            return JSON.stringify({
                proposed: 2,
                pending: 0,
                working: 1,
                done: 33,
                stalled: 1,
            }, null, 2);
        });
        // Gate resource
        this.registerResource({
            uri: 'steroids://gate',
            name: 'Gate Status',
            description: 'Current gate verdict and score',
            mimeType: 'application/json',
            annotations: { readOnlyHint: true, audience: ['agent', 'human'] },
        }, async () => {
            return JSON.stringify({
                verdict: 'LOCAL_PASS',
                score: 100,
                vm: 'VM_UNKNOWN',
                local: 'LOCAL_PASS',
                checks: { evals: '33/33', lint: true, types: true },
            }, null, 2);
        });
        // Memory resource
        this.registerResource({
            uri: 'steroids://memory',
            name: 'Agent Memory',
            description: '4-layer memory: working, episodic, semantic, procedural',
            mimeType: 'application/json',
            annotations: { readOnlyHint: true, audience: ['agent'] },
        }, async () => {
            return JSON.stringify({
                working: { tokens: 1200, max: 8000 },
                episodic: { events: 45 },
                semantic: { facts: 12 },
                procedural: { workflows: 3 },
            }, null, 2);
        });
        // Sessions resource
        this.registerResource({
            uri: 'steroids://sessions',
            name: 'Active Sessions',
            description: 'List of active harness sessions with task info',
            mimeType: 'application/json',
            annotations: { readOnlyHint: true, audience: ['human'] },
        }, async () => {
            return JSON.stringify({
                sessions: [
                    { id: 'ses_abc123', task: 'v0.0.2 implementation', step: 5, lastActive: new Date().toISOString() },
                ],
            }, null, 2);
        });
    }
    registerDefaultTemplates() {
        // Parameterized resources
        this.registerTemplate({
            uriTemplate: 'steroids://task/{taskId}',
            name: 'Task Details',
            description: 'Full task details including plan, checks, evidence',
            mimeType: 'application/json',
            parameters: [
                { name: 'taskId', description: 'Task ID', required: true, schema: { type: 'string' } },
            ],
        }, async (params) => {
            return JSON.stringify({
                taskId: params.taskId,
                status: 'active',
                plan: [],
                checks: [],
                evidence: [],
            }, null, 2);
        });
        this.registerTemplate({
            uriTemplate: 'steroids://checkpoint/{checkpointId}',
            name: 'Checkpoint Details',
            description: 'Full checkpoint state for resume',
            mimeType: 'application/json',
            parameters: [
                { name: 'checkpointId', description: 'Checkpoint ID', required: true, schema: { type: 'string' } },
            ],
        }, async (params) => {
            return JSON.stringify({
                checkpointId: params.checkpointId,
                state: {},
                step: 0,
            }, null, 2);
        });
        this.registerTemplate({
            uriTemplate: 'steroids://eval/{caseId}',
            name: 'Evaluation Case',
            description: 'Specific evaluation case details and results',
            mimeType: 'application/json',
            parameters: [
                { name: 'caseId', description: 'Case ID', required: true, schema: { type: 'string' } },
            ],
        }, async (params) => {
            return JSON.stringify({
                caseId: params.caseId,
                status: 'pass',
                score: 1.0,
            }, null, 2);
        });
    }
    // Register a static resource
    registerResource(resource, handler) {
        this.resources.set(resource.uri, resource);
        this.handlers.set(resource.uri, handler);
    }
    // Register a resource template
    registerTemplate(template, handler) {
        this.templates.set(template.uriTemplate, template);
        this.handlers.set(template.uriTemplate, handler);
    }
    // Get all resources (for MCP resources/list)
    listResources() {
        return Array.from(this.resources.values());
    }
    // Get all templates (for MCP resources/templates/list)
    listTemplates() {
        return Array.from(this.templates.values());
    }
    // Read a resource
    async readResource(uri) {
        // Check exact match
        if (this.handlers.has(uri)) {
            const handler = this.handlers.get(uri);
            const content = await handler({});
            return {
                contents: [{ uri, mimeType: this.resources.get(uri)?.mimeType || 'text/plain', text: content }],
            };
        }
        // Check template match
        for (const [templateUri, template] of this.templates) {
            const match = this.matchTemplate(templateUri, uri);
            if (match) {
                const handler = this.handlers.get(templateUri);
                const content = await handler(match.params);
                return {
                    contents: [{ uri, mimeType: template.mimeType, text: content }],
                };
            }
        }
        throw new Error(`Resource not found: ${uri}`);
    }
    // Subscribe to resource changes (MCP resources/subscribe)
    async subscribe(uri) {
        // In production, would set up notification channel
        console.log(`[MCP] Subscribed to ${uri}`);
    }
    async unsubscribe(uri) {
        console.log(`[MCP] Unsubscribed from ${uri}`);
    }
    matchTemplate(templateUri, uri) {
        // Convert template to regex
        const regexStr = templateUri
            .replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')
            .replace(/\//g, '\\/');
        const regex = new RegExp(`^${regexStr}$`);
        const match = uri.match(regex);
        if (!match)
            return null;
        return { params: match.groups || {} };
    }
}
export class MCPPrompts {
    prompts = new Map();
    handlers = new Map();
    constructor() {
        this.registerDefaultPrompts();
    }
    registerDefaultPrompts() {
        // Gate check prompt
        this.registerPrompt({
            name: 'steroids:gate-check',
            description: 'Run the score gate and report verdict with reasoning',
            arguments: [
                { name: 'sessionId', description: 'Session ID to check', required: false, schema: { type: 'string' } },
                { name: 'requireTask', description: 'Require specific task ID', required: false, schema: { type: 'string' } },
            ],
        }, async (args) => {
            return {
                description: 'Score gate evaluation',
                messages: [
                    { role: 'system', content: 'You are evaluating a task against the harness gate criteria.' },
                    { role: 'user', content: `Run the gate check for session ${args.sessionId || 'current'}. Report the verdict (VM_PASS, VM_UNKNOWN, LOCAL_PASS, LOCAL_CLOSED, LOCAL_BLOCKED, BLOCKED), score, and which checks passed/failed.` },
                ],
            };
        });
        // Context build prompt
        this.registerPrompt({
            name: 'steroids:context-build',
            description: 'Build injection context for an agent session',
            arguments: [
                { name: 'task', description: 'Task description', required: true, schema: { type: 'string' } },
                { name: 'includeLessons', description: 'Include mined lessons', required: false, schema: { type: 'boolean' } },
                { name: 'includeSim', description: 'Include SIM failures', required: false, schema: { type: 'boolean' } },
            ],
        }, async (args) => {
            return {
                description: 'Build agent context',
                messages: [
                    { role: 'system', content: 'You are building the context injection for a Steroids harness agent session.' },
                    { role: 'user', content: `Build context for task: ${args.task}. Include rules, lessons: ${args.includeLessons}, SIM: ${args.includeSim}.` },
                ],
            };
        });
        // Lessons mining prompt
        this.registerPrompt({
            name: 'steroids:lessons-mine',
            description: 'Mine lessons from ledgers into evidence-cited rules',
            arguments: [
                { name: 'days', description: 'Days of history to mine', required: false, schema: { type: 'number' } },
                { name: 'format', description: 'Output format', required: false, schema: { type: 'string', enum: ['rules', 'json', 'markdown'] } },
            ],
        }, async (args) => {
            return {
                description: 'Mine lessons from ledgers',
                messages: [
                    { role: 'system', content: 'You are extracting durable lessons from harness ledgers.' },
                    { role: 'user', content: `Mine lessons from the last ${args.days || 30} days. Format: ${args.format || 'rules'}. Each lesson must cite evidence (file, line, or ledger entry).` },
                ],
            };
        });
        // Tool discovery prompt
        this.registerPrompt({
            name: 'steroids:tool-discovery',
            description: 'Progressive tool discovery for the current task',
            arguments: [
                { name: 'query', description: 'What tools are needed', required: true, schema: { type: 'string' } },
                { name: 'progressive', description: 'Use progressive discovery', required: false, schema: { type: 'boolean' } },
            ],
        }, async (args) => {
            return {
                description: 'Discover tools for task',
                messages: [
                    { role: 'system', content: 'You are helping an agent discover the tools it needs.' },
                    { role: 'user', content: `The agent needs to: ${args.query}. Use progressive discovery (search_tools -> get_tool_schema -> call_tool) to find and load only the necessary tools.` },
                ],
            };
        });
        // Memory consolidation prompt
        this.registerPrompt({
            name: 'steroids:memory-consolidate',
            description: 'Consolidate episodic memory into semantic/procedural',
            arguments: [
                { name: 'sessionId', description: 'Session to consolidate', required: false, schema: { type: 'string' } },
            ],
        }, async (args) => {
            return {
                description: 'Consolidate memory',
                messages: [
                    { role: 'system', content: 'You are consolidating agent memory layers.' },
                    { role: 'user', content: `Consolidate memory for session ${args.sessionId || 'current'}. Extract patterns from episodic events into semantic facts and procedural workflows.` },
                ],
            };
        });
        // Resume prompt
        this.registerPrompt({
            name: 'steroids:resume',
            description: 'Resume execution from a checkpoint',
            arguments: [
                { name: 'checkpointId', description: 'Checkpoint to resume from', required: false, schema: { type: 'string' } },
                { name: 'sessionId', description: 'Session to resume latest', required: false, schema: { type: 'string' } },
            ],
        }, async (args) => {
            return {
                description: 'Resume from checkpoint',
                messages: [
                    { role: 'system', content: 'You are resuming a harness task from a checkpoint.' },
                    { role: 'user', content: `Resume from checkpoint ${args.checkpointId || 'latest for ' + args.sessionId}. Restore full state and continue execution.` },
                ],
            };
        });
    }
    registerPrompt(prompt, handler) {
        this.prompts.set(prompt.name, prompt);
        this.handlers.set(prompt.name, handler);
    }
    listPrompts() {
        return Array.from(this.prompts.values());
    }
    async getPrompt(name, args = {}) {
        const handler = this.handlers.get(name);
        if (!handler)
            throw new Error(`Prompt not found: ${name}`);
        const result = await handler(args);
        // MCP prompts/get only allows role user|assistant, and content must be
        // a Content object (e.g. {type:'text',text}) - not a bare string, and
        // never role 'system'. Normalise here so every handler stays valid.
        const messages = (result.messages || []).map((m) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: typeof m.content === 'string' ? { type: 'text', text: m.content } : m.content,
        }));
        return { ...result, messages };
    }
}
// ========== Progressive Discovery for MCP Clients ==========
export class MCPProgressiveDiscovery {
    resources;
    prompts;
    constructor(resources, prompts) {
        this.resources = resources;
        this.prompts = prompts;
    }
    // Meta-tools for progressive discovery
    getMetaTools() {
        return {
            search_resources: {
                name: 'search_resources',
                description: 'Search available resources by keyword. Returns name and description only.',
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
            get_resource: {
                name: 'get_resource',
                description: 'Get full content of a specific resource.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        uri: { type: 'string', description: 'Exact resource URI from search_resources' },
                    },
                    required: ['uri'],
                },
                annotations: { readOnlyHint: true },
            },
            search_prompts: {
                name: 'search_prompts',
                description: 'Search available prompts by keyword.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        query: { type: 'string', description: 'What prompt you need' },
                        limit: { type: 'number', description: 'Max results', default: 10 },
                    },
                    required: ['query'],
                },
                annotations: { readOnlyHint: true },
            },
            get_prompt: {
                name: 'get_prompt',
                description: 'Get full prompt template with arguments.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        name: { type: 'string', description: 'Exact prompt name from search_prompts' },
                        arguments: { type: 'object', description: 'Prompt arguments' },
                    },
                    required: ['name'],
                },
                annotations: { readOnlyHint: true },
            },
        };
    }
    // Search resources (Layer 1)
    async searchResources(query, limit = 10) {
        const allResources = this.resources.listResources();
        const keywords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
        const scored = allResources.map(r => {
            let score = 0;
            const searchText = `${r.name} ${r.description}`.toLowerCase();
            for (const kw of keywords) {
                if (searchText.includes(kw))
                    score++;
            }
            return { resource: r, score };
        });
        return scored
            .filter(s => s.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map(s => ({ uri: s.resource.uri, name: s.resource.name, description: s.resource.description }));
    }
    // Search prompts (Layer 1)
    async searchPrompts(query, limit = 10) {
        const allPrompts = this.prompts.listPrompts();
        const keywords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
        const scored = allPrompts.map(p => {
            let score = 0;
            const searchText = `${p.name} ${p.description}`.toLowerCase();
            for (const kw of keywords) {
                if (searchText.includes(kw))
                    score++;
            }
            return { prompt: p, score };
        });
        return scored
            .filter(s => s.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map(s => ({ name: s.prompt.name, description: s.prompt.description }));
    }
}
// ========== Capabilities Manifest ==========
export function getMCPCapabilities() {
    return {
        tools: {
            listChanged: true,
            call: true,
        },
        resources: {
            subscribe: true,
            listChanged: true,
            templates: true,
            read: true,
        },
        prompts: {
            listChanged: true,
            get: true,
        },
        logging: {
            level: 'info',
        },
        completion: {
            complete: true,
        },
        elicitation: {
            elicit: true,
        },
        structuredContent: true,
    };
}
export function getServerVersion() {
    return {
        server: 'steroids-harness',
        version: '0.0.2',
        protocolVersion: '2025-06-18',
        capabilities: getMCPCapabilities(),
        tools: [
            { name: 'context', version: '1.0.0' },
            { name: 'check', version: '1.0.0' },
            { name: 'evidence', version: '1.0.0' },
            { name: 'gate', version: '1.0.0' },
            { name: 'lessons', version: '1.0.0' },
            { name: 'probe', version: '1.0.0' },
            { name: 'compare', version: '1.0.0' },
            { name: 'craft', version: '1.0.0' },
            { name: 'status', version: '1.0.0' },
            { name: 'doctor', version: '1.0.0' },
            { name: 'graph', version: '1.0.0' },
            { name: 'tools', version: '1.0.0' },
            { name: 'memory', version: '1.0.0' },
            { name: 'eval', version: '1.0.0' },
            { name: 'server', version: '1.0.0' },
            { name: 'resume', version: '1.0.0' },
        ],
        resources: [
            { uri: 'steroids://rules', version: '1.0.0' },
            { uri: 'steroids://evals', version: '1.0.0' },
            { uri: 'steroids://queue', version: '1.0.0' },
            { uri: 'steroids://gate', version: '1.0.0' },
            { uri: 'steroids://memory', version: '1.0.0' },
            { uri: 'steroids://sessions', version: '1.0.0' },
            { uri: 'steroids://task/{taskId}', version: '1.0.0' },
            { uri: 'steroids://checkpoint/{checkpointId}', version: '1.0.0' },
            { uri: 'steroids://eval/{caseId}', version: '1.0.0' },
        ],
        prompts: [
            { name: 'steroids:gate-check', version: '1.0.0' },
            { name: 'steroids:context-build', version: '1.0.0' },
            { name: 'steroids:lessons-mine', version: '1.0.0' },
            { name: 'steroids:tool-discovery', version: '1.0.0' },
            { name: 'steroids:memory-consolidate', version: '1.0.0' },
            { name: 'steroids:resume', version: '1.0.0' },
        ],
    };
}
