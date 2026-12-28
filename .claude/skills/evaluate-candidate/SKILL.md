---
name: evaluate-candidate
description: Perform an offline evidence-backed engineering evaluation on an exported AI Interview Studio packet (JSON, Markdown, or viewer.html).
---

# Evaluate an Exported Candidate Packet

Input: an exported session packet (`interview-<id>.json`, `interview-<id>.md`, or `interview-<id>-viewer.html`).

## Review Order
1. Read problem metadata, frozen rubric dimensions, and deterministic test results (`visible`, `visible_eval`, and `hidden_eval` runs, noting evaluation attempt epochs and single-test filters).
2. Inspect final submitted workspace files and evaluate code clarity, modularity, and edge-case handling.
3. Read the complete AI collaboration transcript, paying close attention to:
   - Whether the candidate framed context cleanly or dumped vague prompts.
   - Whether they used Plan Mode (`planMode=true`) before editing.
   - How many AI diff hunks were kept vs. undone (`hunksKept` / `hunksUndone`) and whether they caught AI mistakes.
   - Iterative test verification discipline (including targeted single-test debugging).
4. Review interviewer timestamped notes and any surfaced integrity warnings or risks.

## Output Format
Produce a concise, evidence-grounded Markdown review citing exact file paths, run IDs, and chat message IDs:
- **Executive Summary**
- **Rubric Dimension Signals** (with evidence references)
- **AI Collaboration & Verification Assessment**
- **Strengths & Risks**
- **Recommended Debrief Questions** for subsequent interview rounds
