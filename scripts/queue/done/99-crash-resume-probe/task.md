# Task: write the crash-resume probe

Create a file named `crash-resume-probe.json` in this directory.

Content: a single valid JSON object with exactly these keys:
- "resumed_from": the string "in_progress"
- "note": the sentence "A mid-run stop must resume, not deadlock the queue."

Reply ONLY with JSON of the form {"files": {"crash-resume-probe.json": "<full content>"}} — nothing else, no markdown fences.
