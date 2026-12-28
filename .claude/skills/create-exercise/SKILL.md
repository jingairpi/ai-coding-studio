---
name: create-exercise
description: Scaffold a standardized Git-friendly multi-file coding interview exercise under exercises/<slug>/ with reusable rubric templates, visible/hidden tests, hidden phases, interviewer guide, and reference solution, then validate and sync it.
---

# Create a Standardized Interview Exercise

Follow this structure under `exercises/<slug>/`:

```text
exercises/<slug>/
├── exercise.json          # Metadata, assistantContext, readOnlyFiles, rubricRef, hiddenPhases, hiddenTestPhases
├── description.md         # Candidate-facing brief (never mention hidden tests or unrevealed phases)
├── interviewer-guide.md   # Optional interviewer playbook & Phase 2 triggers (never shown to candidates)
├── rubric.json            # Optional custom rubric (omit when using rubricRef from exercises/_rubrics/)
├── starter/               # Multi-file starter codebase with realistic bugs (Go exercises must include go.mod)
├── reference-solution/    # Reference fix used by exercises:validate, E2E tests, and demo recording (never exposed to candidates)
├── tests/
│   ├── visible/           # Candidate-runnable test suite (must FAIL on starter, PASS on reference-solution)
│   └── hidden/            # Server-only post-submit evaluation tests (optional phaseId mapping via hiddenTestPhases)
└── phases/                # Optional phase briefs revealed on demand by the interviewer
```

## Reusable Rubric Templates (`exercises/_rubrics/`)
Reference any shared template in `exercise.json` via `"rubricRef": "backend-systems"` (or `"infra-reliability"`, `"algorithms-data-structures"`, `"fullstack-api"`), optionally overriding weights or adding phase-gated dimensions via:

```json
"rubricRef": {
  "templateId": "infra-reliability",
  "weightOverrides": { "correctness": 30, "resilience": 20, "verification": 15, "ai_collaboration": 20 },
  "addDimensions": [
    {
      "key": "phase2_extension",
      "name": "Phase 2 Extension",
      "description": "Evaluates the dynamically revealed follow-up requirement.",
      "weight": 15,
      "phaseId": "phase-2-id",
      "anchors": { "1": "...", "2": "...", "3": "...", "4": "..." }
    }
  ]
}
```

## Authoring Rules
1. **Zero Spoilers**: Never put bug solutions or hidden phase details inside `description.md` or `assistantContext`.
2. **Zero External Dependencies in Sandbox**: Use Python `unittest`, Node `node:test` + erasable TypeScript, or Go `testing` so tests execute cleanly inside offline `--network=none` containers.
3. **Rubric Integrity**: All dimension weights must sum strictly to `100`, keys match `^[a-z0-9_]+$`, anchors `1`–`4` describe concrete observable behaviors, and any `phaseId` must match a declared `hiddenPhases[].id`.
4. **Validate & Sync**: Run `npm run exercises:validate` (verifies schema, starter fails visible tests, reference solution passes visible + hidden suites) and `npm run exercises:sync` (idempotent hash-checked DB upsert).
