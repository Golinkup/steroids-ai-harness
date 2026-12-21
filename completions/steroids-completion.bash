# steroids-completion.bash — bash completion for the `steroids` command line tool.
#
# What it completes:
#   - the top-level commands, after `steroids`
#   - the subcommands of `done`, `graph`, `tools`, `memory`, `eval` and `server`
#   - file names anywhere else
#
# Installation: the file lives in the repository as completions/steroids-completion.bash.
# Add one line to your ~/.bashrc, with the path to your checkout:
#   source /path/to/steroids-Ai-harness/completions/steroids-completion.bash
# Then open a new shell (or run: source ~/.bashrc).

_steroids() {
    local cur sub
    cur="${COMP_WORDS[COMP_CWORD]}"
    sub="${COMP_WORDS[1]}"

    if [[ "$COMP_CWORD" -eq 1 ]]; then
        local commands="done init-all gate status evidence check lessons memory context probe eval sessions replay pin graph resume server tools browser craft compare skill doctor audit after watch steroids mcp:capabilities mcp:inspect mcp:join help"
        COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
        return 0
    fi

    if [[ "$COMP_CWORD" -eq 2 ]]; then
        local words=""
        case "$sub" in
            done)   words="init verify status install hook loop lock unlock reset" ;;
            graph)  words="init step run resume checkpoint state plan" ;;
            tools)  words="search schema call catalog meta stats progressive" ;;
            memory) words="retrieve record consolidate stats" ;;
            eval)   words="run abc code llm-judge agent-judge" ;;
            server) words="list connect disconnect auto" ;;
            'mcp:join') words="status capabilities tools resources prompts templates call read snapshot" ;;
        esac
        if [[ -n "$words" ]]; then
            COMPREPLY=( $(compgen -W "$words" -- "$cur") )
            return 0
        fi
    fi

    # Anywhere else: file names.
    COMPREPLY=( $(compgen -f -- "$cur") )
}

complete -F _steroids steroids
