# Task: write the rule statement to smoke.json

Create this file (relative to the project root):

- smoke.json

Content: a single valid JSON object with exactly these keys:
- "rule": the sentence "Queue item is only removed by Verifier PASS, never by Agent DONE."
- "states": array of the four queue states in lifecycle order (todo, in_progress, done, parked)

Reply ONLY with JSON of the form {"files": {"smoke.json": "<full content>"}} — nothing else, no markdown.
