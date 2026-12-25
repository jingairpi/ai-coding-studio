---
name: create-exercise
description: Scaffold a Git-friendly multi-file coding interview exercise under exercises/<slug>/ with visible/hidden tests, hidden phases, assistant context, and a 100%-weighted rubric, then sync it into the database.
---

# Create an Interview Exercise

Follow this structure under `exercises/<slug>/`:

```text
exercises/<slug>/
├── exercise.json          # Metadata, assistantContext, readOnlyFiles, hiddenPhases
├── description.md         # Candidate-facing brief (never mention hidden tests or unrevealed phases)
├── rubric.json            # Dimensions with weights summing strictly to 100 and 1–4 anchors
├── starter/               # Multi-file starter codebase with realistic bugs
├── tests/
│   ├── visible/           # Candidate-runnable test suite (must fail on starter, pass on solution)
│   └── hidden/            # Server-only post-submit evaluation tests
└── phases/                # Optional phase briefs revealed on demand by the interviewer
```

## Authoring Rules
1. **Zero Spoilers**: Never put bug solutions or hidden phase details inside `description.md` or `assistantContext`.
2. **Zero External Dependencies in Sandbox**: Use Python `unittest`, Node `node:test` + erasable TypeScript, or Go `testing` so tests execute cleanly inside offline `--network=none` containers.
3. **Rubric Integrity**: Ensure all dimension weights sum strictly to `100`, keys match `^[a-z0-9_]+$`, and anchors `1`–`4` describe concrete observable behaviors.
4. **Sync & Verify**: Run `npm run exercises:sync` and verify starter code fails visible tests while a reference solution passes both visible and hidden suites.
