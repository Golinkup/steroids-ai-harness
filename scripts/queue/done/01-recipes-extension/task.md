# Task: draft three more contract recipes (docker, go, svelte)

Create these files (relative to the project root):

- recipes/docker.json
- recipes/go.json
- recipes/svelte.json

Each file must be a valid JSON object shaped exactly like this:

{
  "name": "docker",
  "goal": "one sentence: what this recipe is for",
  "contract": {
    "goal": "the definition of done, one sentence",
    "checks": [
      { "id": "config", "run": "docker compose config -q", "why": "one sentence why this check exists" }
    ],
    "limits": { "max_blocks": 8, "timeout_s": 300 }
  }
}

Rules:
- "name" must equal the file's stem (docker, go, svelte).
- "contract.checks" must contain at least 3 checks; every check has "id", "why", and either "run" (a command that only VERIFIES — never mutates, no install/fix/format/fetch commands) or "type":"web" with "url" and "start".
- docker: docker compose config -q, plus at least two other verify-only checks relevant to container projects (e.g. docker build --no-cache -q on the Dockerfile, a container run smoke check — think about what actually gates a container project).
- go: go vet ./..., go test ./..., plus one more verify-only check standard for Go projects.
- svelte: svelte-check or npm run lint, npm test, PLUS one "type":"web" check with "url":"http://localhost:5173" and "start":"npm run dev".
- Never include commands that change files (no npm install, no go mod tidy, no docker pull).
- Reply ONLY with JSON of the form {"files": {"recipes/docker.json": "<full content>", ...}} — nothing else, no markdown.
