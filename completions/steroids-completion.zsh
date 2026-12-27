#compdef steroids
# steroids-completion.zsh — zsh completion for the `steroids` command line tool.
#
# What it completes:
#   - the top-level commands, after `steroids`
#   - the subcommands of `done`, `gate`, `graph`, `tools`, `memory`, `eval`
#     and `server`
#   - flags for `watch`, `queue` and `init-all`
#   - file names anywhere else
#
# Installation: copy or symlink this file into a directory on your $fpath
# (named `_steroids` is conventional, or source it after compinit):
#   mkdir -p ~/.zsh/completions
#   cp completions/steroids-completion.zsh ~/.zsh/completions/_steroids
#   echo 'fpath=(~/.zsh/completions $fpath)' >> ~/.zshrc
#   echo 'autoload -Uz compinit && compinit' >> ~/.zshrc
# Then open a new shell. The bash counterpart is
# completions/steroids-completion.bash.

_steroids() {
  local -a commands
  commands=(
    'done:done contract: init, verify, lock, install, loop, status'
    'gate:the local gate: cached verdict, stale after 15 min'
    'status:one-line state of the local gate'
    'evidence:captured screenshots, hashes and parity evidence'
    'check:evidence permission actions'
    'lessons:mined lessons ledger'
    'memory:memory stats / record / retrieve across projects'
    'context:pack rules + lessons + gate into a prompt block'
    'probe:TAP probes for executed evidence'
    'eval:judge and score sessions'
    'sessions:sessions seen by the harness'
    'pin:pin a session for follow-up'
    'graph:plan, step and checkpoint orchestration'
    'resume:resume from a checkpoint'
    'server:tool/MCP server registry'
    'tools:discovered tools: catalog, call, search'
    'browser:autonomous browser goals with evidence'
    'craft:characterize, improve, verify in one command'
    'compare:compare two runs under identical conditions'
    'skill:record a skill load'
    'doctor:environment and integration health'
    'audit:self-audit battery'
    'after:advisory CLM after-gate'
    'after-gate:alias for after'
    'mcp:capabilities:inspect MCP server capabilities'
    'mcp:inspect:inspect MCP server version and resources'
    'mcp:join:basic-memory MCP join over stdio'
    'rag:retrieval toolkit: tokenize, bm25, rrf, maxsim'
    'model:local model file inspection'
    'executors:coding-agent executor registry'
    'tripwires:safety tripwires'
    'protocol:OpenAI/Anthropic request builders and SSE parsers'
    'watch:re-run done verify on file change'
    'queue:queue viewer with task ages and stuck warnings'
    'init-all:write contracts across a monorepo'
    'help:show usage'
  )

  _arguments -C \
    '(-h --help)'{-h,--help}'[show help]' \
    '1:command:->command' \
    '*::arg:->args'

  case "$state" in
    command)
      _describe -t commands 'steroids command' commands
      ;;
    args)
      local cmd="${words[1]}"
      [[ "$cmd" == "steroids" ]] && cmd="${words[2]}"
      case "$cmd" in
        done)
          local -a subcommands
          subcommands=(
            'init:write a steroids.contract.json'
            'verify:run the contract checks'
            'status:one-line project status (--watch to reprint on change)'
            'install:add the Stop hook'
            'hook:Stop hook entrypoint'
            'loop:loop an agent without hooks'
            'lock:freeze the contract'
            'unlock:release the contract lock'
            'reset:clear block state and counters'
          )
          _describe -t subcommands 'done subcommand' subcommands
          ;;
        gate)
          _arguments '--help[show help]'
          ;;
        graph)
          local -a subcommands
          subcommands=(
            'init:start a graph session'
            'plan:set the plan steps'
            'step:advance one step'
            'run:run the graph to completion'
            'resume:resume an interrupted graph'
            'checkpoint:save or restore a checkpoint'
            'state:show graph state'
          )
          _describe -t subcommands 'graph subcommand' subcommands
          ;;
        tools)
          local -a subcommands
          subcommands=(
            'search:search discovered tools'
            'schema:show a tool schema'
            'call:call a tool'
            'catalog:list the tool catalog'
            'meta:show tool metadata'
            'stats:show discovery stats'
            'progressive:progressive discovery mode'
          )
          _describe -t subcommands 'tools subcommand' subcommands
          ;;
        memory)
          local -a subcommands
          subcommands=(
            'retrieve:retrieve memories'
            'record:record a memory'
            'consolidate:consolidate memories'
            'stats:show memory stats'
          )
          _describe -t subcommands 'memory subcommand' subcommands
          ;;
        eval)
          local -a subcommands
          subcommands=(
            'run:run an eval suite'
            'abc:run the ABC benchmark'
            'code:deterministic code evaluator'
            'llm-judge:LLM rubric judge'
            'agent-judge:executed-evidence agent judge'
            'metrics:text metrics'
          )
          _describe -t subcommands 'eval subcommand' subcommands
          ;;
        server)
          local -a subcommands
          subcommands=(
            'list:list registered servers'
            'connect:connect a server'
            'disconnect:disconnect a server'
            'auto:auto-connect registered servers'
          )
          _describe -t subcommands 'server subcommand' subcommands
          ;;
        mcp:join)
          local -a subcommands
          subcommands=(
            'status:show join status'
            'capabilities:show capabilities'
            'tools:list tools'
            'resources:list resources'
            'prompts:list prompts'
            'templates:list resource templates'
            'call:call a tool'
            'read:read a resource'
            'snapshot:snapshot server state'
          )
          _describe -t subcommands 'mcp:join subcommand' subcommands
          ;;
        watch)
          _arguments \
            '--once[run verify once and exit]' \
            '--json[emit one-line JSON]' \
            '--interval=[poll interval in ms]:ms:' \
            '--debounce=[settle delay in ms]:ms:' \
            '--max-runs=[stop after N verifies]:n:' \
            '--help[show help]'
          ;;
        queue)
          _arguments \
            '--json[emit JSON]' \
            '--file=[queue.json path]:file:_files' \
            '--help[show help]'
          ;;
        init-all)
          _arguments \
            '--force[overwrite existing contracts]' \
            '--dry-run[show plan without writing]' \
            '--json[emit JSON]' \
            '--help[show help]'
          ;;
        *)
          _files
          ;;
      esac
      ;;
  esac
}

_steroids "$@"
