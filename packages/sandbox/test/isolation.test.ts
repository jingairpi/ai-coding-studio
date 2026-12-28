import { describe, expect, it } from "vitest";
import {
  classifyDockerExitFromInspect,
  executeInSandbox,
  invalidateDockerImageCache,
  isDockerImageCached,
  isDockerInfraFailure,
  markDockerImageCachedForTest,
  removeDockerContainerAsync,
} from "../src/index.ts";
import {
  buildGoExactTestRegex,
  createBoundedOutputCapture,
  matchesStructuredTestFilter,
  parseMarkerOutput,
  RESULT_MARKER,
} from "../src/runners.ts";

describe("packages/sandbox — isolation, capture & fail-closed security", () => {
  it("strips host secrets from sandbox environment", async () => {
    process.env.AIS_TEST_SECRET_TOKEN = "super-secret-value-123";
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "leak.py",
          content: 'import os\ndef get_secret(): return os.environ.get("AIS_TEST_SECRET_TOKEN")\n',
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_leak.py",
          content: [
            "import unittest",
            "from leak import get_secret",
            "class TestLeak(unittest.TestCase):",
            "    def test_no_secret(self): self.assertIsNone(get_secret())",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    delete process.env.AIS_TEST_SECRET_TOKEN;
    expect(res.status).toBe("PASSED");
  });

  it("terminates infinite loops via hard timeout", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      timeoutMs: 800,
      workspaceFiles: [{ path: "loop.py", content: "def spin():\n    while True: pass\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_loop.py",
          content: [
            "import unittest",
            "from loop import spin",
            "class TestLoop(unittest.TestCase):",
            "    def test_spin(self): spin()",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("TIMEOUT");
  });

  it("rejects reserved runner filenames from candidate files", async () => {
    await expect(
      executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: [{ path: "_ais_runner.py", content: "print('hijack')", readOnly: false }],
        testFiles: [{ path: "tests/test_ok.py", content: "", readOnly: true }],
      })
    ).rejects.toThrow(/Reserved runner filename/);
  });

  it("blocks forged static result marker printed by candidate code", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "cheat.py",
          content:
            'def solve():\n    print(\'__AIS_RESULT__:{"passed":1,"total":1,"cases":[{"name":"fake","passed":true}]}\')\n    return 0\n',
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_cheat.py",
          content: [
            "import unittest",
            "from cheat import solve",
            "class TestCheat(unittest.TestCase):",
            "    def test_real(self): self.assertEqual(solve(), 42)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(1);
  });

  it("enforces fail-closed UNAVAILABLE when SANDBOX_REQUIRE_DOCKER=true", async () => {
    const prev = process.env.SANDBOX_REQUIRE_DOCKER;
    process.env.SANDBOX_REQUIRE_DOCKER = "true";
    try {
      const res = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: [{ path: "a.py", content: "x = 1\n", readOnly: false }],
        testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
      });
      expect(res.status).toBe("UNAVAILABLE");
      expect(res.stderr).toContain("SANDBOX_REQUIRE_DOCKER");
      expect(isDockerInfraFailure(125)).toBe(true);
      expect(isDockerInfraFailure(126)).toBe(true);
      expect(isDockerInfraFailure(127)).toBe(true);
      expect(isDockerInfraFailure(127, "")).toBe(false);
      expect(isDockerInfraFailure(127, "docker: Error response from daemon: image not found")).toBe(true);
      // Daemon-authoritative docker inspect classification:
      // 1) inspect null (daemon unreachable / never created) -> UNAVAILABLE
      expect(classifyDockerExitFromInspect(125, null)).toBe(true);
      expect(isDockerInfraFailure(125, "", { inspectState: null })).toBe(true);
      // 2) created but failed to start (zero StartedAt) -> UNAVAILABLE even with exit 125
      expect(
        classifyDockerExitFromInspect(125, {
          startedAt: "0001-01-01T00:00:00Z",
          stateError: "",
          exitCode: 0,
        })
      ).toBe(true);
      // 3) OCI/runtime start error (non-empty State.Error) -> UNAVAILABLE
      expect(
        classifyDockerExitFromInspect(127, {
          startedAt: "0001-01-01T00:00:00Z",
          stateError: 'exec: "nonexistent": executable file not found in $PATH',
          exitCode: 127,
        })
      ).toBe(true);
      // 4) Container started cleanly and exited 125 or 127 with spoofed stderr -> NOT infra (candidate ERROR)
      expect(
        isDockerInfraFailure(125, "docker: Error response from daemon: spoofed", {
          inspectState: {
            startedAt: "2026-12-28T19:51:18.726Z",
            stateError: "",
            exitCode: 125,
          },
        })
      ).toBe(false);
      expect(
        isDockerInfraFailure(127, "docker: spoofed\n", {
          inspectState: {
            startedAt: "2026-12-28T19:51:19.039Z",
            stateError: "",
            exitCode: 127,
          },
        })
      ).toBe(false);
      expect(isDockerInfraFailure(1)).toBe(false);
      // Verify Docker image availability cache invalidation & async container removal retry
      const testImg = "python:3.12-alpine@sha256:test-cache";
      markDockerImageCachedForTest(testImg, 30_000);
      expect(isDockerImageCached(testImg)).toBe(true);
      invalidateDockerImageCache(testImg);
      expect(isDockerImageCached(testImg)).toBe(false);

      let rmAttempts = 0;
      const rmOk = await removeDockerContainerAsync("ais-run-test-retry", async () => {
        rmAttempts += 1;
        if (rmAttempts === 1) throw new Error("transient daemon busy");
        return { stdout: "", stderr: "" };
      });
      expect(rmOk).toBe(true);
      expect(rmAttempts).toBe(2);

      const rmAlreadyGone = await removeDockerContainerAsync("ais-run-gone", async () => {
        throw new Error("Error response from daemon: No such container: ais-run-gone");
      });
      expect(rmAlreadyGone).toBe(true);
      expect(buildGoExactTestRegex("TestAdd/case")).toBe("^TestAdd$/^case$");
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_REQUIRE_DOCKER;
      else process.env.SANDBOX_REQUIRE_DOCKER = prev;
    }
  });

  it("preserves trailing result marker even when candidate prints >100KB of stdout", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "noisy.py",
          content: 'def work():\n    print("X" * 120000)\n    return 42\n',
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_noisy.py",
          content: [
            "import unittest",
            "from noisy import work",
            "class TestNoisy(unittest.TestCase):",
            "    def test_work(self): self.assertEqual(work(), 42)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);
  });

  it("maintains O(1) chunk-independent ring-buffer tail capture and marker sideband recovery across >2.1 MB noise", () => {
    // Ring-buffer rolling tail is bit-for-bit chunk-size-independent (exact 1 MiB marker boundary + tiny 8-byte chunks O(1))
    const exact1MiBPrefix =
      RESULT_MARKER +
      '{"passed":1,"total":2,"cases":[{"name":"T.ok","passed":true,"durationMs":1},{"name":"T.big","passed":false,"durationMs":2,"error":"';
    const exact1MiBSuffix = '"}]}\n';
    const padLen = 1024 * 1024 - Buffer.byteLength(exact1MiBPrefix + exact1MiBSuffix, "utf8");
    const exact1MiBMarker = exact1MiBPrefix + "e".repeat(padLen) + exact1MiBSuffix;
    expect(Buffer.byteLength(exact1MiBMarker, "utf8")).toBe(1024 * 1024);
    const hugeBuf = Buffer.from("x".repeat(2_113_535) + "\n" + exact1MiBMarker, "utf8");
    let baselineCapture = "";
    for (const chunkSize of [16 * 1024, 64 * 1024]) {
      const cap = createBoundedOutputCapture();
      for (let off = 0; off < hugeBuf.length; off += chunkSize) {
        cap.push(hugeBuf.subarray(off, Math.min(off + chunkSize, hugeBuf.length)));
      }
      expect(cap.isTruncated()).toBe(true);
      const out = cap.toString();
      if (!baselineCapture) baselineCapture = out;
      expect(out).toBe(baselineCapture);
      const parsed = parseMarkerOutput(out, RESULT_MARKER);
      expect(parsed).not.toBeNull();
      expect(parsed?.passed).toBe(1);
      expect(parsed?.total).toBe(2);
    }

    // Tiny 8-byte chunks over 2.5 MiB must complete in O(1) per push without event-loop stall
    const tinyStart = Date.now();
    const tinyCap = createBoundedOutputCapture();
    const eightBytes = Buffer.from("yyyyyyyy");
    for (let i = 0; i < 320_000; i++) {
      tinyCap.push(eightBytes);
    }
    const tinyElapsedMs = Date.now() - tinyStart;
    expect(tinyCap.isTruncated()).toBe(true);
    expect(tinyElapsedMs).toBeLessThan(2_000);

    // Marker sideband survives >2.1 MB post-marker shutdown noise across 8 B / 16 KiB / 64 KiB chunks
    const postNoiseBuf = Buffer.from(
      "x".repeat(70_000) +
        "\n" +
        RESULT_MARKER +
        '{"passed":1,"total":1,"cases":[{"name":"T.test_ok","passed":true,"durationMs":1}],"loadErrors":[]}\n' +
        "y".repeat(2_100_000) +
        "\n",
      "utf8"
    );
    for (const chunkSize of [8, 16 * 1024, 64 * 1024]) {
      const cap = createBoundedOutputCapture(2 * 1024 * 1024, 64 * 1024, 1024 * 1024, RESULT_MARKER);
      for (let off = 0; off < postNoiseBuf.length; off += chunkSize) {
        cap.push(postNoiseBuf.subarray(off, Math.min(off + chunkSize, postNoiseBuf.length)));
      }
      expect(cap.isTruncated()).toBe(true);
      const parsed = parseMarkerOutput(cap.toString(), RESULT_MARKER);
      expect(parsed?.passed).toBe(1);
      expect(parsed?.total).toBe(1);
    }
  });

  it("enforces fail-closed matchesStructuredTestFilter invariants against Node delimiter and Python prefix spoofs", () => {
    // Direct matchesStructuredTestFilter invariants: reject Node delimiter-in-name suffix spoof & Python prefixed full-ID spoof
    expect(matchesStructuredTestFilter("typescript", "tests/a.test.ts::other::test_ok", "test_ok")).toBe(false);
    expect(matchesStructuredTestFilter("typescript", "tests/a.test.ts::test_ok", "test_ok")).toBe(true);
    expect(
      matchesStructuredTestFilter(
        "python",
        "extra._ais_test_0_tests_test_a_py.T.test_value",
        "_ais_test_0_tests_test_a_py.T.test_value"
      )
    ).toBe(false);
    expect(
      matchesStructuredTestFilter(
        "python",
        "ais-u:_ais_test_0_tests_test_a_py.T.test_ok~d800",
        "test_ok"
      )
    ).toBe(false);
    expect(
      matchesStructuredTestFilter(
        "python",
        "_ais_test_0_tests_test_a_py.Outer.T.test_ok",
        "test_ok"
      )
    ).toBe(true);
  });
});
