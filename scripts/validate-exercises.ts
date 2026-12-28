#!/usr/bin/env tsx
/**
 * DB-free Exercise Catalog Validator.
 * Verifies:
 *   1. Every rubric template and exercise passes ExercisePackageSchema & normalizeAndValidateExercise()
 *   2. Starter code executes and FAILS visible tests with positive test count (not pre-solved or broken)
 *   3. Reference solution PASSES 100% of visible tests and 100% of base hidden tests WITHOUT hidden phases,
 *      AND when hidden phases exist, PASSES 100% of visible + all hidden tests WITH phases revealed.
 *
 * Usage:
 *   npm run exercises:validate [-- --schema-only] [--slug <slug>] [--dir <path>]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { executeInSandbox, resolveDefaultSandboxTimeoutMs } from "@ais/sandbox";
import {
  assertCandidateCanWritePath,
  filterApplicableByPhases,
  getProtectedUnrevealedPhaseFiles,
  normalizeAndValidateExercise,
  RubricTemplateSchema,
  type CodeFile,
} from "@ais/shared";
import { loadAllExercises } from "./exercise-loader.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function parseArgs(argv: string[]) {
  let exercisesDir = path.join(repoRoot, "exercises");
  let schemaOnly = false;
  let slugFilter: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--schema-only") {
      schemaOnly = true;
    } else if (arg === "--slug") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new Error("--slug requires a slug value");
      }
      slugFilter = argv[i + 1];
      i += 1;
    } else if (arg === "--dir") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new Error("--dir requires a directory path");
      }
      exercisesDir = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { exercisesDir, schemaOnly, slugFilter };
}

function mergeFiles(base: CodeFile[], overlays: CodeFile[]): CodeFile[] {
  const map = new Map<string, CodeFile>();
  for (const f of base) map.set(f.path, f);
  for (const f of overlays) map.set(f.path, f);
  return Array.from(map.values());
}

async function main() {
  const { exercisesDir, schemaOnly, slugFilter } = parseArgs(process.argv.slice(2));
  const { templates, exercises } = await loadAllExercises(exercisesDir);

  for (const [, tpl] of templates) {
    RubricTemplateSchema.parse(tpl);
  }
  console.log(`[OK] Validated ${templates.size} standardized rubric template(s).`);

  const targetExercises = slugFilter
    ? exercises.filter((e: { slug: string }) => e.slug === slugFilter)
    : exercises;

  if (targetExercises.length === 0) {
    throw new Error(
      slugFilter
        ? `No exercise found matching --slug "${slugFilter}"`
        : `No exercises found in ${exercisesDir}`
    );
  }

  let failures = 0;
  for (const rawEx of targetExercises) {
    const ex = normalizeAndValidateExercise(rawEx);
    console.log(`\nValidating "${ex.slug}" (${ex.language}, ${ex.difficulty})...`);

    if (schemaOnly) {
      console.log(`  [OK] Schema & invariants valid`);
      continue;
    }

    const runTimeoutMs = resolveDefaultSandboxTimeoutMs(ex.language);

    // 1. Starter code MUST execute and intentionally FAIL visible tests with positive case count
    const starterVisible = await executeInSandbox({
      language: ex.language,
      workspaceFiles: ex.starterFiles,
      testFiles: ex.visibleTests,
      timeoutMs: runTimeoutMs,
    });
    if (starterVisible.status === "UNAVAILABLE") {
      console.error(`  [FAIL] Sandbox unavailable for ${ex.language}: ${starterVisible.stderr}`);
      failures += 1;
      continue;
    }
    if (starterVisible.status !== "FAILED" || starterVisible.totalCount === 0) {
      console.error(
        `  [FAIL] Starter code must return status=FAILED with >= 1 executed visible test (got status=${starterVisible.status}, ${starterVisible.passedCount}/${starterVisible.totalCount}):\n${starterVisible.stdout}\n${starterVisible.stderr}`
      );
      failures += 1;
      continue;
    }
    console.log(
      `  [OK] Starter intentionally fails visible tests (${starterVisible.passedCount}/${starterVisible.totalCount}, status=FAILED)`
    );

    if (!ex.referenceSolution || ex.referenceSolution.length === 0) {
      console.error(`  [FAIL] Missing reference-solution/ directory for "${ex.slug}"`);
      failures += 1;
      continue;
    }

    // Verify every reference-solution file obeys runtime candidate writeability rules
    // (cannot overwrite readOnly starter files, official visible/hidden tests, or readOnly phase files)
    const protectedPhaseReadOnly = ex.hiddenPhases
      .flatMap((ph) => ph.files)
      .filter((f) => f.readOnly);
    const unrevealedAtBase = getProtectedUnrevealedPhaseFiles(
      ex.starterFiles,
      ex.hiddenPhases,
      new Set()
    );
    const unrevealedAtBasePaths = new Set(unrevealedAtBase.map((f) => f.path));
    let refWriteError: string | null = null;
    for (const refFile of ex.referenceSolution) {
      try {
        assertCandidateCanWritePath(
          refFile.path,
          [...ex.starterFiles, ...protectedPhaseReadOnly],
          [...ex.visibleTests, ...ex.hiddenTests],
          []
        );
      } catch (err) {
        refWriteError = err instanceof Error ? err.message : String(err);
        break;
      }
    }
    if (refWriteError) {
      console.error(
        `  [FAIL] Reference solution modifies a candidate-protected path: ${refWriteError}`
      );
      failures += 1;
      continue;
    }

    // 2. Base-only check (no phases revealed): overlay ONLY reference files writable before any phase reveal
    const baseRefFiles = ex.referenceSolution.filter((f) => !unrevealedAtBasePaths.has(f.path));
    const baseSolvedWorkspace = mergeFiles(ex.starterFiles, baseRefFiles);
    const refVisible = await executeInSandbox({
      language: ex.language,
      workspaceFiles: baseSolvedWorkspace,
      testFiles: ex.visibleTests,
      timeoutMs: runTimeoutMs,
    });
    if (
      refVisible.status !== "PASSED" ||
      refVisible.totalCount === 0 ||
      refVisible.passedCount !== refVisible.totalCount
    ) {
      console.error(
        `  [FAIL] Reference solution failed visible tests (${refVisible.passedCount}/${refVisible.totalCount}, status=${refVisible.status}):\n${refVisible.stdout}\n${refVisible.stderr}`
      );
      failures += 1;
      continue;
    }
    console.log(
      `  [OK] Reference solution passes visible tests (${refVisible.passedCount}/${refVisible.totalCount})`
    );

    const baseHiddenTests = filterApplicableByPhases(ex.hiddenTests, []);
    if (baseHiddenTests.length > 0) {
      const refBaseHidden = await executeInSandbox({
        language: ex.language,
        workspaceFiles: baseSolvedWorkspace,
        testFiles: baseHiddenTests,
        timeoutMs: runTimeoutMs,
      });
      if (
        refBaseHidden.status !== "PASSED" ||
        refBaseHidden.totalCount === 0 ||
        refBaseHidden.passedCount !== refBaseHidden.totalCount
      ) {
        console.error(
          `  [FAIL] Reference solution failed base-only hidden tests (${refBaseHidden.passedCount}/${refBaseHidden.totalCount}, status=${refBaseHidden.status}):\n${refBaseHidden.stdout}\n${refBaseHidden.stderr}`
        );
        failures += 1;
        continue;
      }
      console.log(
        `  [OK] Reference solution passes base-only hidden tests (${refBaseHidden.passedCount}/${refBaseHidden.totalCount})`
      );
    }

    // 3. Per-reveal-state checks for EVERY exercise that defines hiddenPhases:
    //    test each phase individually (when multiple exist) plus all phases together,
    //    applying phase files with the exact runtime non-overwriting merge semantics.
    if (ex.hiddenPhases.length > 0) {
      const revealConfigs: Array<{ label: string; phaseIds: string[] }> = [];
      if (ex.hiddenPhases.length > 1) {
        for (const ph of ex.hiddenPhases) {
          revealConfigs.push({ label: `phase "${ph.id}" only`, phaseIds: [ph.id] });
        }
      }
      revealConfigs.push({
        label: "all phases revealed",
        phaseIds: ex.hiddenPhases.map((p) => p.id),
      });

      let phasedFailed = false;
      for (const cfg of revealConfigs) {
        const revealedSet = new Set(cfg.phaseIds);
        // Mirror runtime REVEAL_PHASE merge: preserve existing editable files, only add missing or update readOnly
        const workspaceMap = new Map(ex.starterFiles.map((f) => [f.path, { ...f }]));
        for (const pid of cfg.phaseIds) {
          const ph = ex.hiddenPhases.find((p) => p.id === pid);
          if (!ph) continue;
          for (const pf of ph.files) {
            const existing = workspaceMap.get(pf.path);
            if (!existing || existing.readOnly) {
              workspaceMap.set(pf.path, { ...pf });
            }
          }
        }
        const stillUnrevealedPaths = new Set(
          getProtectedUnrevealedPhaseFiles(ex.starterFiles, ex.hiddenPhases, revealedSet).map(
            (f) => f.path
          )
        );
        const allowedRefFiles = ex.referenceSolution.filter((f) => !stillUnrevealedPaths.has(f.path));
        const phasedWorkspace = mergeFiles(Array.from(workspaceMap.values()), allowedRefFiles);

        const refPhasedVisible = await executeInSandbox({
          language: ex.language,
          workspaceFiles: phasedWorkspace,
          testFiles: ex.visibleTests,
          timeoutMs: runTimeoutMs,
        });
        if (
          refPhasedVisible.status !== "PASSED" ||
          refPhasedVisible.totalCount === 0 ||
          refPhasedVisible.passedCount !== refPhasedVisible.totalCount
        ) {
          console.error(
            `  [FAIL] Reference solution failed visible tests (${cfg.label}, ${refPhasedVisible.passedCount}/${refPhasedVisible.totalCount}, status=${refPhasedVisible.status}):\n${refPhasedVisible.stdout}\n${refPhasedVisible.stderr}`
          );
          failures += 1;
          phasedFailed = true;
          break;
        }
        const applicableHidden = filterApplicableByPhases(ex.hiddenTests, cfg.phaseIds);
        if (applicableHidden.length > 0) {
          const refHidden = await executeInSandbox({
            language: ex.language,
            workspaceFiles: phasedWorkspace,
            testFiles: applicableHidden,
            timeoutMs: runTimeoutMs,
          });
          if (
            refHidden.status !== "PASSED" ||
            refHidden.totalCount === 0 ||
            refHidden.passedCount !== refHidden.totalCount
          ) {
            console.error(
              `  [FAIL] Reference solution failed hidden tests (${cfg.label}, ${refHidden.passedCount}/${refHidden.totalCount}, status=${refHidden.status}):\n${refHidden.stdout}\n${refHidden.stderr}`
            );
            failures += 1;
            phasedFailed = true;
            break;
          }
          console.log(
            `  [OK] Reference solution passes (${cfg.label}) visible (${refPhasedVisible.passedCount}/${refPhasedVisible.totalCount}) + hidden (${refHidden.passedCount}/${refHidden.totalCount})`
          );
        }
      }
      if (phasedFailed) continue;
    }
  }

  if (failures > 0) {
    console.error(`\nExercise validation failed with ${failures} error(s).`);
    process.exit(1);
  }
  console.log(
    schemaOnly
      ? `\nAll ${targetExercises.length} exercise(s) passed schema validation!`
      : `\nAll ${targetExercises.length} exercise(s) passed full validation!`
  );
}

main().catch((err) => {
  console.error("Exercise validation error:", err);
  process.exit(1);
});
