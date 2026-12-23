# Queue CLI

This document describes the queue CLI commands and their flags.

## Commands

| Command | Purpose | Flags |
| --- | --- | --- |
| add | add an item | --goal |
| approve | approve an item | --id |
| claim | claim an item | --id |
| tick | tick the queue | --now |
| seal | seal an item | --id |
| repin | repin an item | --id |
| pin | pin an item | --id |
| backlog | show the backlog | none |
| status | show status | none |
| list | list items | none |

## Exit codes

| Command | Exit | Meaning |
| --- | --- | --- |
| add | 0 | added |
| approve | 0 | approved |
| claim | 0 | claimed |
| tick | 0 | ticked |
| seal | 0 | sealed |
| repin | 0 | repinned |
| pin | 0 | pinned |
| backlog | 0 | listed |
| status | 0 | listed |
| list | 0 | listed |

## Flags

The add command has a --goal flag. The approve command has an --id flag. The claim command has an --id flag. The tick command has a --now flag. The seal command has an --id flag. The repin command has an --id flag. The pin command has an --id flag.

## Auto approve and pin

The queue auto approves items. The queue pins items. Auto approve and pin interact with the approve command and the pin command. The repin command repins. The approve command approves.
