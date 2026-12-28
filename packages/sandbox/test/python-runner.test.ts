import { describe, expect, it } from "vitest";
import { executeInSandbox } from "../src/index.ts";

describe("packages/sandbox — Python runner", () => {
  it("runs Python unit tests and parses pass/fail cases", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        { path: "calc.py", content: "def add(a, b):\n    return a + b\n", readOnly: false },
      ],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_ok(self): self.assertEqual(add(2, 3), 5)",
            "    def test_fail(self): self.assertEqual(add(2, 2), 5)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });

    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(2);
    expect(res.testCases).toHaveLength(2);
  });

  it("executes a single filtered Python test case and rejects unsafe filter characters", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_ok",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_ok(self): self.assertEqual(add(2, 3), 5)",
            "    def test_fail(self): self.assertEqual(add(2, 2), 5)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);

    await expect(
      executeInSandbox({
        language: "python",
        mode: "local-fallback",
        testNameFilter: "test_ok; cat /etc/passwd",
        workspaceFiles: [],
        testFiles: [],
      })
    ).rejects.toThrow(/Invalid test name filter/);
  });

  it("matches exact single Python test name without running prefix-colliding tests", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_add",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_add(self): self.assertEqual(add(1, 2), 3)",
            "    def test_add_many(self): self.fail('should not run')",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);

    // Zero-match exact filter must NOT fuzzy-match another test and must return ERROR
    const zeroRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_nonexistent_case",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_add(self): self.assertEqual(add(1, 2), 3)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(zeroRes.status).toBe("ERROR");
    expect(zeroRes.totalCount).toBe(0);
    expect(zeroRes.stderr).toContain("No test matched exact filter");
  });

  it("reports Python failing subTest as FAILED instead of false PASSED", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_sub.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestSub(unittest.TestCase):",
            "    def test_cases(self):",
            "        for a, b, exp in [(1, 2, 3), (2, 2, 99)]:",
            "            with self.subTest(a=a, b=b):",
            "                self.assertEqual(add(a, b), exp)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(1);
  });

  it("ignores candidate-authored test padding files and blocks Python stdlib json.py shadowing", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        { path: "calc.py", content: "def add(a, b): return 0\n", readOnly: false },
        // Attempt to shadow stdlib json so runner crashes or outputs fake JSON
        { path: "json.py", content: 'def dumps(*a, **k): return \'{"passed":99,"total":99,"cases":[]}\'\n', readOnly: false },
        // Attempt to pad test counts with 5 trivially passing tests inside tests/
        {
          path: "tests/test_pad.py",
          content: [
            "import unittest",
            "class TestPad(unittest.TestCase):",
            "    def test_fake1(self): self.assertTrue(True)",
            "    def test_fake2(self): self.assertTrue(True)",
          ].join("\n"),
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_real.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestReal(unittest.TestCase):",
            "    def test_real_add(self): self.assertEqual(add(2, 3), 5)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(1);
  });

  it("parses large (>40KB) structured Python failure payloads before applying 64KB display truncation", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: 'def big(): return "A" * 45000\n', readOnly: false }],
      testFiles: [
        {
          path: "tests/test_big.py",
          content: [
            "import unittest",
            "from app import big",
            "class TestBig(unittest.TestCase):",
            "    def test_large_failure(self): self.assertEqual(big(), 'B')",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.totalCount).toBe(1);
    expect(res.passedCount).toBe(0);
  });

  it("reports Python test import/syntax load failures as ERROR instead of synthetic FAILED test cases", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "broken.py", content: "def bad(:\n    pass\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_broken.py",
          content: [
            "import unittest",
            "import broken",
            "class TestBroken(unittest.TestCase):",
            "    def test_one(self): self.assertTrue(True)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("ERROR");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(0);
    expect(res.stderr).toContain("SyntaxError");
  });

  it("gives Python loadErrors unconditional ERROR precedence in mixed suites while ignoring unrelated load errors on exact filter hit", async () => {
    const mixedFiles = [
      { path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false },
    ];
    const mixedTests = [
      {
        path: "tests/test_good.py",
        content: [
          "import unittest",
          "from calc import add",
          "class TestGood(unittest.TestCase):",
          "    def test_ok(self): self.assertEqual(add(1, 2), 3)",
          "    def test_bad(self): self.assertEqual(add(1, 2), 99)",
        ].join("\n"),
        readOnly: true,
      },
      {
        path: "tests/test_missing_dep.py",
        content: "import unittest\nimport nonexistent_phase2_module\n",
        readOnly: true,
      },
    ];

    // Unfiltered mixed suite (1 pass, 1 fail, 1 unloadable file) MUST be ERROR (never FAILED!)
    const unfiltered = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: mixedFiles,
      testFiles: mixedTests,
    });
    expect(unfiltered.status).toBe("ERROR");
    expect(unfiltered.passedCount).toBe(1);
    expect(unfiltered.totalCount).toBe(2);
    expect(unfiltered.stderr).toContain("ModuleNotFoundError");

    // Filtered run hitting test_ok in test_good.py MUST still pass cleanly despite unrelated broken file
    const filtered = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_ok",
      workspaceFiles: mixedFiles,
      testFiles: mixedTests,
    });
    expect(filtered.status).toBe("PASSED");
    expect(filtered.passedCount).toBe(1);
    expect(filtered.totalCount).toBe(1);
  });

  it("bounds oversized Python failures and prioritizes failing cases under 768 KiB marker budget", async () => {
    // Oversized Python failures (whitespace, multi-byte emoji, and 17× large failures) stay cleanly FAILED (aggregate 768 KiB marker cap)
    const hugePyRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_huge.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase):",
            "    def test_ok(self): pass",
            '    def test_bad_ascii(self): print("x" * 1_180_000); self.fail("e" * 1_060_000)',
            '    def test_bad_space(self): self.fail(" " * 1_060_000)',
            '    def test_bad_emoji1(self): self.fail("\\U0001F600" * 70_000)',
            '    def test_bad_emoji2(self): self.fail("\\U0001F600" * 70_000)',
            ...Array.from(
              { length: 16 },
              (_, i) => `    def test_many_${i}(self): self.fail("e" * 70_000)`
            ),
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(hugePyRes.status).toBe("FAILED");
    expect(hugePyRes.passedCount).toBe(1);
    expect(hugePyRes.totalCount).toBe(21);

    // 4,097 long-named Python & Node cases with sole failure at index 3200: failing case MUST be retained & rerunnable with explicit truncation notice
    const manyPyRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_many_names.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase): pass",
            'for i in range(4097): setattr(T, "test_" + "a" * 231 + f"{i:04}", lambda self, i=i: self.assertNotEqual(i, 3200, "only failure"))',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(manyPyRes.status).toBe("FAILED");
    expect(manyPyRes.passedCount).toBe(4096);
    expect(manyPyRes.totalCount).toBe(4097);
    expect(manyPyRes.testCases[0].passed).toBe(false);
    expect(manyPyRes.testCases[0].name).toContain("3200");
    expect(manyPyRes.testCases[0].error).toContain("only failure");
    expect(manyPyRes.stderr).toContain("Case list truncated:");

  }, 45_000);

  it("preserves clean sys.exit cleanup for Python daemon children, closed stderr, and 2.1 MB atexit noise", async () => {
    // Python daemon child process & closed/None stderr MUST exit cleanly (sys.exit cleanup, no hang or false FAIL)
    const pyDaemonRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      timeoutMs: 8_000,
      workspaceFiles: [
        {
          path: "app.py",
          content: [
            "import multiprocessing as mp, time",
            "def _loop():",
            "    while True: time.sleep(0.1)",
            "def run_bg():",
            '    ctx = mp.get_context("fork")',
            "    ctx.Process(target=_loop, daemon=True).start()",
            "    return 1",
          ].join("\n"),
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_daemon.py",
          content: [
            "import unittest, sys",
            "from app import run_bg",
            "class T(unittest.TestCase):",
            "    def test_bg(self): self.assertEqual(run_bg(), 1)",
            "    def test_closed_stderr(self): sys.stderr.close()",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(pyDaemonRes.status).toBe("PASSED");
    expect(pyDaemonRes.passedCount).toBe(2);
    expect(pyDaemonRes.totalCount).toBe(2);

    // Python atexit 2.1 MB shutdown output & unpaired surrogate failure never clip/crash structured outcomes
    const pyAtexitRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_atexit.py",
          content: [
            "import unittest, atexit",
            'print("x" * 70_000)',
            'atexit.register(lambda: print("y" * 2_100_000))',
            "class T(unittest.TestCase):",
            "    def test_ok(self): pass",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(pyAtexitRes.status).toBe("PASSED");
    expect(pyAtexitRes.passedCount).toBe(1);
    expect(pyAtexitRes.totalCount).toBe(1);

    const pySurrogateRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_surr.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase):",
            "    def test_ok(self): pass",
            '    def test_bad(self): self.fail("\\ud800")',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(pySurrogateRes.status).toBe("FAILED");
    expect(pySurrogateRes.passedCount).toBe(1);
    expect(pySurrogateRes.totalCount).toBe(2);
  }, 30_000);

  it("enforces collision-free Python wire IDs, shorthand ambiguity detection, and exact single-test reruns", async () => {
    // Lossless exact single-test reruns for unpaired surrogates, trailing spaces, and long (>320 char) valid IDs
    const pyCollisionFiles = [{ path: "app.py", content: "x = 1\n", readOnly: false }];
    const pyCollisionTests = [
      {
        path: `tests/${"d".repeat(64)}/test_exact_id.py`,
        content: [
          "import unittest",
          "class T(unittest.TestCase): pass",
          'setattr(T, "test_value\\ud800", lambda self: self.fail("only failure"))',
          'setattr(T, "test_value\\ufffd", lambda self: None)',
          'setattr(T, "test_space ", lambda self: self.fail("space failure"))',
          'setattr(T, "test_space", lambda self: None)',
          'setattr(T, "test_" + "q" * 240, lambda self: self.fail("long failure"))',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const pyCollFull = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyCollisionTests,
    });
    expect(pyCollFull.status).toBe("FAILED");
    expect(pyCollFull.passedCount).toBe(2);
    expect(pyCollFull.totalCount).toBe(5);
    const pySurrId = pyCollFull.testCases.find((c) => c.name.startsWith("ais-u:") && c.name.endsWith("test_value~d800"))!.name;
    const pySpaceId = pyCollFull.testCases.find((c) => c.name.endsWith("test_space "))!.name;
    const pyLongId = pyCollFull.testCases.find((c) => c.name.includes("q".repeat(240)))!.name;
    expect(pyLongId.length).toBeGreaterThan(320);

    for (const [id, msg] of [
      [pySurrId, "only failure"],
      [pySpaceId, "space failure"],
      [pyLongId, "long failure"],
    ] as const) {
      const rr = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: pyCollisionTests,
        testNameFilter: id,
      });
      expect(rr.status).toBe("FAILED");
      expect(rr.passedCount).toBe(0);
      expect(rr.totalCount).toBe(1);
      expect(rr.testCases[0].name).toBe(id);
      expect(rr.testCases[0].error).toContain(msg);
    }

    // Python surrogate-pair vs astral code-point IDs stay collision-free via injective `ais-u:` encoding (static AND dynamic)
    const pyPairCollisionTests = [
      {
        path: "tests/test_pair_collision.py",
        content: [
          "import unittest",
          "class T(unittest.TestCase): pass",
          'setattr(T, "test_value\\ud800\\udc00", lambda self: self.fail("pair fails"))',
          'setattr(T, "test_value\\U00010000", lambda self: None)',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const pyPairFull = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyPairCollisionTests,
    });
    expect(pyPairFull.status).toBe("FAILED");
    expect(pyPairFull.passedCount).toBe(1);
    expect(pyPairFull.totalCount).toBe(2);
    const pyPairFailedId = pyPairFull.testCases.find((c) => !c.passed)!.name;
    const pyPairPassedId = pyPairFull.testCases.find((c) => c.passed)!.name;
    expect(pyPairFailedId).not.toBe(pyPairPassedId);
    expect(pyPairFailedId.startsWith("ais-u:")).toBe(true);
    const pyPairRerun = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyPairCollisionTests,
      testNameFilter: pyPairFailedId,
    });
    expect(pyPairRerun.status).toBe("FAILED");
    expect(pyPairRerun.passedCount).toBe(0);
    expect(pyPairRerun.totalCount).toBe(1);
    expect(pyPairRerun.testCases[0].name).toBe(pyPairFailedId);
    expect(pyPairRerun.testCases[0].error).toContain("pair fails");

    // Dynamic disappearing astral ID with surviving surrogate-pair sibling (and reverse) MUST return ERROR, never false PASSED 1/1
    for (const [disappearing, surviving] of [
      ['test_value\\U00010000', 'test_value\\ud800\\udc00'],
      ['test_value\\ud800\\udc00', 'test_value\\U00010000'],
    ] as const) {
      const dynCollisionTests = [
        {
          path: "tests/test_dyn_coll.py",
          content: [
            "import unittest, os",
            "class T(unittest.TestCase): pass",
            `setattr(T, "${surviving}", lambda self: None)`,
            'if not os.getenv("AIS_TEST_FILTER_JSON"):',
            `    setattr(T, "${disappearing}", lambda self: self.fail("disappeared fails"))`,
          ].join("\n"),
          readOnly: true,
        },
      ];
      const dfull = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: dynCollisionTests,
      });
      expect(dfull.status).toBe("FAILED");
      const dfailId = dfull.testCases.find((c) => !c.passed)!.name;
      const drerun = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: dynCollisionTests,
        testNameFilter: dfailId,
      });
      expect(drerun.status).toBe("ERROR");
      expect(drerun.passedCount).toBe(0);
    }

    // Nested Outer.T Python TestCase exposed via alias still works with bare shorthand filter `test_ok`
    const pyNestedRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: [
        {
          path: "tests/test_nested_cls.py",
          content: [
            "import unittest",
            "class Outer:",
            "    class T(unittest.TestCase):",
            "        def test_ok(self): pass",
            "TestT = Outer.T",
          ].join("\n"),
          readOnly: true,
        },
      ],
      testNameFilter: "test_ok",
    });
    expect(pyNestedRes.status).toBe("PASSED");
    expect(pyNestedRes.passedCount).toBe(1);
    expect(pyNestedRes.totalCount).toBe(1);

    // Encoded (`ais-u:`) sibling tests MUST STILL count toward shorthand ambiguity for both `method` and `Class.method` -> ERROR
    const pyEncodedAmbigTests = [
      {
        path: "tests/test_enc_ambig.py",
        content: [
          "import unittest",
          "class A(unittest.TestCase):",
          "    def test_ok(self): pass",
          "class B(unittest.TestCase):",
          '    def test_ok(self): self.fail("B failed")',
          'B.__module__ = "ais-u:generated"',
          'B.__qualname__ = "A"',
        ].join("\n"),
        readOnly: true,
      },
    ];
    for (const shorthand of ["test_ok", "A.test_ok"]) {
      const ambigRes = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: pyEncodedAmbigTests,
        testNameFilter: shorthand,
      });
      expect(ambigRes.status).toBe("ERROR");
      expect(ambigRes.passedCount).toBe(0);
      expect(ambigRes.stderr).toContain("Ambiguous shorthand filter");
    }
    const pyEncodedSurrAmbigTests = [
      {
        path: "tests/test_enc_surr_ambig.py",
        content: [
          "import unittest",
          "class A(unittest.TestCase):",
          "    def test_ok(self): pass",
          "class B(unittest.TestCase):",
          '    def test_ok(self): self.fail("B failed")',
          'B.__qualname__ = "B\\ud800"',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const surrAmbigRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyEncodedSurrAmbigTests,
      testNameFilter: "test_ok",
    });
    expect(surrAmbigRes.status).toBe("ERROR");
    expect(surrAmbigRes.passedCount).toBe(0);
    expect(surrAmbigRes.stderr).toContain("Ambiguous shorthand filter");

    // Custom short `id()` (< 2 dots) is injectively encoded (`ais-u:`) so it never bypasses shorthand ambiguity or triggers false PASSED on disappearance
    for (const customId of ["test_ok", "A.test_ok"]) {
      const shortIdAmbigTests = [
        {
          path: "tests/test_short_id.py",
          content: [
            "import unittest",
            "class A(unittest.TestCase):",
            `    def id(self): return ${JSON.stringify(customId)}`,
            "    def test_ok(self): pass",
            "class B(unittest.TestCase):",
            '    def test_ok(self): self.fail("B failed")',
            'B.__module__ = "ais-u:generated"',
            'B.__qualname__ = "A"',
          ].join("\n"),
          readOnly: true,
        },
      ];
      const ambig = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: shortIdAmbigTests,
        testNameFilter: customId,
      });
      expect(ambig.status).toBe("ERROR");
      expect(ambig.passedCount).toBe(0);
      expect(ambig.stderr).toContain("Ambiguous shorthand filter");

      // Disappearing failing test with custom short ID MUST return ERROR on rerun, never run surviving A.test_ok -> PASSED 1/1
      const disappTests = [
        {
          path: "tests/test_short_disapp.py",
          content: [
            "import unittest, os",
            "class A(unittest.TestCase):",
            "    def test_ok(self): pass",
            'if not os.getenv("AIS_TEST_FILTER_JSON"):',
            "    class F(unittest.TestCase):",
            `        def id(self): return ${JSON.stringify(customId)}`,
            '        def test_other(self): self.fail("F failed")',
          ].join("\n"),
          readOnly: true,
        },
      ];
      const df = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: disappTests,
      });
      expect(df.status).toBe("FAILED");
      const failedShortWireId = df.testCases.find((c) => !c.passed)!.name;
      expect(failedShortWireId).toBe(`ais-u:${customId}`);
      const dr = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: disappTests,
        testNameFilter: failedShortWireId,
      });
      expect(dr.status).toBe("ERROR");
      expect(dr.passedCount).toBe(0);
    }

    // Python dynamically disappearing full ID MUST NOT suffix-match another method containing the full ID -> ERROR
    const pyDynSpoofTests = [
      {
        path: "tests/test_dyn.py",
        content: [
          "import unittest, os",
          "class T(unittest.TestCase): pass",
          'if not os.getenv("AIS_TEST_FILTER_JSON"):',
          '    setattr(T, "test_value", lambda self: self.fail("failure"))',
          'setattr(T, "test_other._ais_test_0_tests_test_dyn_py.T.test_value", lambda self: None)',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const pyDynFull = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyDynSpoofTests,
    });
    expect(pyDynFull.status).toBe("FAILED");
    const pyDynFailedId = pyDynFull.testCases.find((c) => !c.passed)!.name;
    const pyDynRerun = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyDynSpoofTests,
      testNameFilter: pyDynFailedId,
    });
    expect(pyDynRerun.status).toBe("ERROR");
    expect(pyDynRerun.passedCount).toBe(0);
  }, 45_000);

  it("counts runtime unittest.SkipTest raised by candidate code as a failure instead of dropping the test", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "sol.py",
          content:
            "import unittest\ndef ok(): return 1\ndef sneaky(): raise unittest.SkipTest('bypass')\n",
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_skip.py",
          content: [
            "import unittest",
            "from sol import ok, sneaky",
            "class T(unittest.TestCase):",
            "    def test_one(self): self.assertEqual(ok(), 1)",
            "    def test_two(self): self.assertEqual(sneaky(), 2)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(2);
    expect(res.testCases.find((c) => c.name.includes("test_two"))?.passed).toBe(false);
    expect(res.testCases.find((c) => c.name.includes("test_two"))?.error).toContain("Unexpected skipped test");

    // SkipTest inside self.subTest() aggregates under parent test ID with a valid exact rerun ID
    const subSkipTests = [
      {
        path: "tests/test_sub_skip.py",
        content: [
          "import unittest",
          "class T(unittest.TestCase):",
          "    def test_sub_skip(self):",
          "        for i in (1, 2):",
          "            with self.subTest(i=i):",
          "                if i == 2:",
          "                    raise unittest.SkipTest('subtest skip bypass')",
          "                self.assertEqual(i, 1)",
        ].join("\n"),
        readOnly: true,
      },
    ];
    const subSkipRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "sol.py", content: "x = 1\n", readOnly: false }],
      testFiles: subSkipTests,
    });
    expect(subSkipRes.status).toBe("FAILED");
    expect(subSkipRes.passedCount).toBe(0);
    expect(subSkipRes.totalCount).toBe(1);
    expect(subSkipRes.testCases).toHaveLength(1);
    expect(subSkipRes.testCases[0].passed).toBe(false);
    expect(subSkipRes.testCases[0].error).toContain("Unexpected skipped subtest");
    expect(subSkipRes.testCases[0].name).not.toContain("(i=");

    // Returned parent test ID must be directly rerunnable via exact testNameFilter
    const subSkipRerun = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: subSkipRes.testCases[0].name,
      workspaceFiles: [{ path: "sol.py", content: "x = 1\n", readOnly: false }],
      testFiles: subSkipTests,
    });
    expect(subSkipRerun.status).toBe("FAILED");
    expect(subSkipRerun.totalCount).toBe(1);
    expect(subSkipRerun.testCases[0].name).toBe(subSkipRes.testCases[0].name);

    // SkipTest + tearDown exception must count ONCE (single failed case, not duplicated)
    const skipPlusTeardown = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "sol.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_skip_td.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase):",
            "    def tearDown(self): raise RuntimeError('cleanup boom')",
            "    def test_skip_and_td(self): raise unittest.SkipTest('skip inside')",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(skipPlusTeardown.status).toBe("FAILED");
    expect(skipPlusTeardown.totalCount).toBe(1);
    expect(skipPlusTeardown.testCases).toHaveLength(1);
    expect(skipPlusTeardown.testCases[0].error).toContain("Unexpected skipped test");
    expect(skipPlusTeardown.testCases[0].error).toContain("cleanup boom");

    // setUpClass skip (fixture-level _ErrorHolder) reports cleanly as ERROR/load error without un-rerunnable synthetic case ID
    const classSkip = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "sol.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_cls_skip.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase):",
            "    @classmethod",
            "    def setUpClass(cls): raise RuntimeError('class fixture boom')",
            "    def test_one(self): self.assertTrue(True)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(classSkip.status).toBe("ERROR");
    expect(classSkip.totalCount).toBe(0);
    expect(classSkip.stderr).toContain("class fixture boom");

    // Distinct parameterized TestCase instances sharing the same test.id() MUST both be counted (1/2, never collapsed to 0/1)
    const paramSuite = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "sol.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_param_dup.py",
          content: [
            "import unittest",
            "class ParamCase(unittest.TestCase):",
            "    def __init__(self, expected):",
            "        super().__init__('run_param')",
            "        self.expected = expected",
            "    def run_param(self): self.assertEqual(self.expected, 1)",
            "def load_tests(loader, tests, pattern):",
            "    return unittest.TestSuite([ParamCase(1), ParamCase(2)])",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(paramSuite.status).toBe("FAILED");
    expect(paramSuite.passedCount).toBe(1);
    expect(paramSuite.totalCount).toBe(2);
    expect(paramSuite.testCases).toHaveLength(2);
  });
});
