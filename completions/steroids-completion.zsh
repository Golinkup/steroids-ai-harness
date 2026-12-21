#compdef steroids
# steroids-completion.zsh — zsh completion for the `steroids` command line tool.
#
# Mirrors completions/steroids-completion.bash:
#   - the top-level commands, after `steroids`
#   - the subcommands of `done`, `graph`, `tools`, `memory`, `eval` and `server`
#   - file names anywhere else
#
# Installation: the file lives in the repository as completions/steroids-completion.zsh.
# Source it from ~/.zshrc after compinit:
#   source /path/to/steroids-Ai-harness/completions/steroids-completion.zsh
# Or copy it onto your $fpath as _steroids:
#   cp completions/steroids-completion.zsh /some/dir/in/fpath/_steroids

_steroids() {
    local -a commands
    commands=(
        'done:Enforced done contract: init, verify, lock, install, hook, loop, status'
        'init-all:Monorepo contracts: per-package contracts plus one root contract'
        'gate:Local gate verdict (exit 1 while closed)'
        'status:One-line state, always exit 0'
        'evidence:Captured screenshots and evidence records'
        'check:Permission check for an action on paths (exit 2 if blocked)'
        'lessons:Mine ledgers into at most 3 evidence-cited rules'
        'memory:Memory stats, record, retrieve, consolidate'
        'context:Rules + lessons + gate block for prompt injection'
        'probe:Contrastive probe: run two commands and keep the better one'
        'eval:Evaluation harness: run, abc, code, judges'
        'sessions:List session IDs seen by the harness'
        'replay:Reconstruct one ledger id timeline (read-only)'
        'pin:Pin a session to a task and its checks'
        'graph:Plan, step, checkpoint and resume orchestration'
        'resume:Resume an interrupted run from its checkpoint'
        'server:MCP/tool server registry: list, connect, disconnect, auto'
        'tools:Progressive tool discovery: search, schema, call, catalog'
        'browser:Autonomous browser goals and evidence'
        'craft:Characterize, improve and verify in one command'
        'compare:Visual parity score between two runs'
        'skill:List, show or load skills'
        'doctor:Environment and integration health (CI-safe exit code)'
        'audit:Self-audit battery: chain, docs, pool, worker, ledger'
        'after:Advisory CLM After-gate (never flips the contract verdict)'
        'mcp:join:Basic-memory join over MCP: status, capabilities, tools, resources, prompts, templates, call, read, snapshot'
        'watch:Debounced verify-on-change dev loop (--once for CI)'
        'steroids:Read-only bridge to the Steroids runtime'
        'mcp:capabilities:Inspect MCP servers capabilities'
        'mcp:inspect:Inspect MCP server version and resources'
        'help:Show command help'
    )

    if (( CURRENT == 2 )); then
        _describe 'command' commands
        return
    fi

    if (( CURRENT == 3 )); then
        local -a subcommands
        case "${words[2]}" in
            done)   subcommands=(init verify status install hook loop lock unlock reset) ;;
            graph)  subcommands=(init step run resume checkpoint state plan) ;;
            tools)  subcommands=(search schema call catalog meta stats progressive) ;;
            memory) subcommands=(retrieve record consolidate stats) ;;
            eval)   subcommands=(run abc code llm-judge agent-judge) ;;
            server) subcommands=(list connect disconnect auto) ;;
            'mcp:join') subcommands=(status capabilities tools resources prompts templates call read snapshot) ;;
        esac
        if (( ${#subcommands} )); then
            _describe "${words[2]} subcommand" subcommands
            return
        fi
    fi

    _files
}

compdef _steroids steroids
