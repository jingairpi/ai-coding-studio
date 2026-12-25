import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import type { CodeFile, Rubric } from "@ais/shared";
import { encryptSecret } from "@ais/ai";

const prisma = new PrismaClient();

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

const DEFAULT_RUBRIC: Rubric = [
  {
    key: "correctness",
    name: "Functional Correctness & Edge Cases",
    description: "Handles core requirements, boundary conditions, and hidden edge cases accurately.",
    weight: 40,
    anchors: {
      "1": "Fails core visible tests or leaves starter bugs unresolved.",
      "2": "Passes basic cases but fails boundary or edge-case checks.",
      "3": "Passes visible tests and most hidden edge cases with minor gaps.",
      "4": "Passes all visible and hidden tests including subtle concurrency/boundary cases.",
    },
  },
  {
    key: "ai_collaboration",
    name: "AI Collaboration & Verification",
    description: "Prompts clearly with focused context, reviews AI suggestions critically, and verifies outputs.",
    weight: 25,
    anchors: {
      "1": "Blindly copy-pastes broken AI output without understanding or verification.",
      "2": "Uses vague prompts and relies heavily on trial-and-error.",
      "3": "Provides clear context, evaluates AI suggestions, and verifies with tests.",
      "4": "Directs AI strategically, critiques subtle flaws, refines code independently, and stays budget-conscious.",
    },
  },
  {
    key: "debugging_rigor",
    name: "Debugging & Testing Discipline",
    description: "Diagnoses root causes methodically using test outputs and incremental verification.",
    weight: 20,
    anchors: {
      "1": "Makes random edits without interpreting test failures.",
      "2": "Fixes symptoms reactively with limited root-cause analysis.",
      "3": "Systematically narrows failures and validates fixes with repeated test runs.",
      "4": "Rapidly isolates root causes, anticipates hidden edge cases, and validates invariants.",
    },
  },
  {
    key: "code_quality",
    name: "Code Design & Maintainability",
    description: "Produces readable, well-structured, idiomatic code with sound time/space complexity.",
    weight: 15,
    anchors: {
      "1": "Disorganized, unreadable, or introduces severe complexity regressions.",
      "2": "Functional but cluttered, duplicated, or non-idiomatic.",
      "3": "Clean, readable, and idiomatic with reasonable complexity.",
      "4": "Production-ready abstractions, crisp invariants, and optimal algorithmic efficiency.",
    },
  },
];

const PYTHON_STARTER: CodeFile[] = [
  {
    path: "README.md",
    readOnly: true,
    content: [
      "# Sliding-Window Rate Limiter",
      "",
      "Fix and complete `rate_limiter.py` so the service enforces per-key sliding-window rate limits.",
      "",
      "## Requirements",
      "1. `RateLimiter(limit, window_seconds)` must reject non-positive `limit` or `window_seconds` with `ValueError`.",
      "2. `allow(key, now, cost=1) -> (allowed: bool, retry_after: float)`: ",
      "   - Evicts entries where `timestamp <= now - window_seconds` (exact boundary expires).",
      "   - Rejects non-positive `cost` with `ValueError`.",
      "   - If `cost > limit`, return `(False, float(window_seconds))` without mutating state.",
      "   - If allowed, record `cost` units at `now` and return `(True, 0.0)`.",
      "   - If rejected, DO NOT record the request; return `(False, retry_after)` where `retry_after` is the exact seconds until `cost` units fit.",
      "3. `remaining(key, now) -> int` returns remaining available capacity at timestamp `now`.",
    ].join("\n"),
  },
  {
    path: "rate_limiter.py",
    readOnly: false,
    content: [
      "from typing import Dict, List, Tuple",
      "",
      "",
      "class RateLimiter:",
      '    """Buggy starter implementation — inspect and fix!"""',
      "",
      "    def __init__(self, limit: int, window_seconds: float) -> None:",
      "        self.limit = limit",
      "        self.window_seconds = float(window_seconds)",
      "        self._events: List[float] = []  # BUG: shared across all keys!",
      "",
      "    def allow(self, key: str, now: float, cost: int = 1) -> Tuple[bool, float]:",
      "        cutoff = now - self.window_seconds",
      "        # BUG: strict `<` fails boundary expiration and records rejected calls",
      "        self._events = [t for t in self._events if t > cutoff]",
      "        self._events.append(now)",
      "        if len(self._events) <= self.limit:",
      "            return True, 0.0",
      "        return False, self.window_seconds",
      "",
      "    def remaining(self, key: str, now: float) -> int:",
      "        return max(0, self.limit - len(self._events))",
    ].join("\n"),
  },
];

const PYTHON_VISIBLE_TESTS: CodeFile[] = [
  {
    path: "tests/test_visible.py",
    readOnly: true,
    content: [
      "import unittest",
      "from rate_limiter import RateLimiter",
      "",
      "class TestVisibleRateLimiter(unittest.TestCase):",
      "    def test_basic_allowance_and_rejection(self):",
      "        rl = RateLimiter(limit=2, window_seconds=10.0)",
      '        self.assertEqual(rl.allow("u1", 1.0), (True, 0.0))',
      '        self.assertEqual(rl.allow("u1", 2.0), (True, 0.0))',
      '        allowed, retry = rl.allow("u1", 3.0)',
      "        self.assertFalse(allowed)",
      "        self.assertAlmostEqual(retry, 8.0)",
      "",
      "    def test_per_key_isolation(self):",
      "        rl = RateLimiter(limit=1, window_seconds=10.0)",
      '        self.assertEqual(rl.allow("alice", 1.0), (True, 0.0))',
      '        self.assertEqual(rl.allow("bob", 1.0), (True, 0.0))',
      '        self.assertEqual(rl.remaining("alice", 1.0), 0)',
      '        self.assertEqual(rl.remaining("bob", 1.0), 0)',
      "",
      "    def test_exact_window_boundary_expires(self):",
      "        rl = RateLimiter(limit=1, window_seconds=5.0)",
      '        self.assertEqual(rl.allow("k", 10.0), (True, 0.0))',
      '        self.assertEqual(rl.allow("k", 15.0), (True, 0.0))',
    ].join("\n"),
  },
];

const PYTHON_HIDDEN_TESTS: CodeFile[] = [
  {
    path: "tests/test_hidden.py",
    readOnly: true,
    content: [
      "import unittest",
      "from rate_limiter import RateLimiter",
      "",
      "class TestHiddenRateLimiter(unittest.TestCase):",
      "    def test_validation_errors(self):",
      "        with self.assertRaises(ValueError):",
      "            RateLimiter(0, 10)",
      "        with self.assertRaises(ValueError):",
      "            RateLimiter(5, -1)",
      "        rl = RateLimiter(5, 10)",
      "        with self.assertRaises(ValueError):",
      '            rl.allow("k", 1.0, cost=0)',
      "",
      "    def test_weighted_cost_and_retry_after(self):",
      "        rl = RateLimiter(limit=5, window_seconds=10.0)",
      '        self.assertEqual(rl.allow("k", 1.0, cost=2), (True, 0.0))',
      '        self.assertEqual(rl.allow("k", 4.0, cost=2), (True, 0.0))',
      '        allowed, retry = rl.allow("k", 5.0, cost=3)',
      "        self.assertFalse(allowed)",
      "        self.assertAlmostEqual(retry, 6.0)",
      '        self.assertEqual(rl.remaining("k", 5.0), 1)',
      "",
      "    def test_cost_exceeding_limit_never_mutates(self):",
      "        rl = RateLimiter(limit=3, window_seconds=10.0)",
      '        allowed, retry = rl.allow("k", 1.0, cost=4)',
      "        self.assertFalse(allowed)",
      "        self.assertAlmostEqual(retry, 10.0)",
      '        self.assertEqual(rl.remaining("k", 1.0), 3)',
      "",
      "    def test_rejected_calls_do_not_consume_quota(self):",
      "        rl = RateLimiter(limit=1, window_seconds=10.0)",
      '        self.assertEqual(rl.allow("k", 0.0), (True, 0.0))',
      '        self.assertFalse(rl.allow("k", 2.0)[0])',
      '        self.assertFalse(rl.allow("k", 4.0)[0])',
      '        self.assertEqual(rl.allow("k", 10.0), (True, 0.0))',
    ].join("\n"),
  },
];

const TS_STARTER: CodeFile[] = [
  {
    path: "README.md",
    readOnly: true,
    content: [
      "# TTL + LRU Cache",
      "",
      "Fix `src/cache.ts` so `TtlLruCache<K, V>` enforces both capacity-based LRU eviction and per-entry TTL expiration.",
      "",
      "## Requirements",
      "1. `constructor(capacity, nowFn)` throws an Error if `capacity <= 0`.",
      "2. `set(key, value, ttlMs)`: if `ttlMs <= 0`, delete key if present and do not store. Purge expired items before evicting live LRU keys.",
      "3. `get(key)` returns `undefined` if missing or expired (`expiresAt <= now`), deletes expired key, and refreshes recency on hit.",
      "4. `size()` returns the count of non-expired entries.",
    ].join("\n"),
  },
  {
    path: "src/cache.ts",
    readOnly: false,
    content: [
      "export interface CacheEntry<V> {",
      "  value: V;",
      "  expiresAt: number;",
      "}",
      "",
      "export class TtlLruCache<K, V> {",
      "  private readonly capacity: number;",
      "  private readonly nowFn: () => number;",
      "  private readonly store: Map<K, CacheEntry<V>> = new Map();",
      "",
      "  constructor(capacity: number, nowFn: () => number = () => Date.now()) {",
      "    this.capacity = capacity;",
      "    this.nowFn = nowFn;",
      "  }",
      "",
      "  set(key: K, value: V, ttlMs: number): void {",
      "    // BUG: does not purge expired entries or handle existing keys cleanly",
      "    if (this.store.size >= this.capacity) {",
      "      const first = this.store.keys().next().value;",
      "      if (first !== undefined) this.store.delete(first);",
      "    }",
      "    this.store.set(key, { value, expiresAt: this.nowFn() + ttlMs });",
      "  }",
      "",
      "  get(key: K): V | undefined {",
      "    const entry = this.store.get(key);",
      "    if (!entry) return undefined;",
      "    // BUG: ignores expiration and does not refresh LRU recency",
      "    return entry.value;",
      "  }",
      "",
      "  size(): number {",
      "    return this.store.size;",
      "  }",
      "}",
    ].join("\n"),
  },
];

const TS_VISIBLE_TESTS: CodeFile[] = [
  {
    path: "tests/cache.visible.test.ts",
    readOnly: true,
    content: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { TtlLruCache } from "../src/cache.ts";',
      "",
      'test("evicts least recently used key", () => {',
      "  let now = 1000;",
      "  const cache = new TtlLruCache<string, number>(2, () => now);",
      '  cache.set("a", 1, 5000);',
      '  cache.set("b", 2, 5000);',
      '  assert.equal(cache.get("a"), 1);',
      '  cache.set("c", 3, 5000);',
      '  assert.equal(cache.get("b"), undefined);',
      '  assert.equal(cache.get("a"), 1);',
      '  assert.equal(cache.get("c"), 3);',
      "});",
      "",
      'test("expires entries at ttl boundary", () => {',
      "  let now = 1000;",
      "  const cache = new TtlLruCache<string, string>(2, () => now);",
      '  cache.set("k", "v", 500);',
      "  now = 1500;",
      '  assert.equal(cache.get("k"), undefined);',
      "  assert.equal(cache.size(), 0);",
      "});",
    ].join("\n"),
  },
];

const TS_HIDDEN_TESTS: CodeFile[] = [
  {
    path: "tests/cache.hidden.test.ts",
    readOnly: true,
    content: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { TtlLruCache } from "../src/cache.ts";',
      "",
      'test("rejects non-positive capacity", () => {',
      "  assert.throws(() => new TtlLruCache(0));",
      "});",
      "",
      'test("expired items are purged before evicting live entries", () => {',
      "  let now = 0;",
      "  const cache = new TtlLruCache<string, number>(2, () => now);",
      '  cache.set("short", 1, 100);',
      '  cache.set("long", 2, 1000);',
      "  now = 150;",
      '  cache.set("fresh", 3, 1000);',
      '  assert.equal(cache.get("long"), 2);',
      '  assert.equal(cache.get("fresh"), 3);',
      "  assert.equal(cache.size(), 2);",
      "});",
      "",
      'test("updating existing key does not evict other key and non-positive ttl removes key", () => {',
      "  let now = 0;",
      "  const cache = new TtlLruCache<string, number>(2, () => now);",
      '  cache.set("a", 1, 1000);',
      '  cache.set("b", 2, 1000);',
      '  cache.set("a", 10, 1000);',
      '  assert.equal(cache.get("b"), 2);',
      '  cache.set("a", 99, 0);',
      '  assert.equal(cache.get("a"), undefined);',
      "  assert.equal(cache.size(), 1);",
      "});",
    ].join("\n"),
  },
];

const GO_STARTER: CodeFile[] = [
  {
    path: "go.mod",
    readOnly: true,
    content: "module interview/circuitbreaker\n\ngo 1.22\n",
  },
  {
    path: "README.md",
    readOnly: true,
    content: [
      "# Circuit Breaker State Machine (Go)",
      "",
      "Fix `breaker.go` so `Breaker` transitions properly across `Closed -> Open -> HalfOpen -> Closed`.",
      "",
      "## Requirements",
      "1. Opens after `FailureThreshold` consecutive failures.",
      "2. While `Open`, rejects calls until `ResetTimeout` elapses, then transitions to `HalfOpen` for one probe.",
      "3. On success in `HalfOpen`, resets failure count and returns to `Closed`; on failure, re-opens immediately.",
    ].join("\n"),
  },
  {
    path: "breaker.go",
    readOnly: false,
    content: [
      "package circuitbreaker",
      "",
      "import \"time\"",
      "",
      "type State string",
      "",
      "const (",
      '	StateClosed   State = "CLOSED"',
      '	StateOpen     State = "OPEN"',
      '	StateHalfOpen State = "HALF_OPEN"',
      ")",
      "",
      "type Breaker struct {",
      "	FailureThreshold int",
      "	ResetTimeout     time.Duration",
      "	state            State",
      "	failures         int",
      "	openedAt         time.Time",
      "}",
      "",
      "func NewBreaker(threshold int, timeout time.Duration) *Breaker {",
      "	return &Breaker{FailureThreshold: threshold, ResetTimeout: timeout, state: StateClosed}",
      "}",
      "",
      "func (b *Breaker) Allow(now time.Time) bool {",
      "	if b.state == StateOpen {",
      "		if now.Sub(b.openedAt) >= b.ResetTimeout {",
      "			b.state = StateHalfOpen",
      "			return true",
      "		}",
      "		return false",
      "	}",
      "	return true",
      "}",
      "",
      "func (b *Breaker) RecordSuccess() {",
      "	b.failures = 0",
      "	b.state = StateClosed",
      "}",
      "",
      "func (b *Breaker) RecordFailure(now time.Time) {",
      "	b.failures++",
      "	// BUG: ignores HalfOpen immediate re-open",
      "	if b.failures >= b.FailureThreshold {",
      "		b.state = StateOpen",
      "		b.openedAt = now",
      "	}",
      "}",
      "",
      "func (b *Breaker) State() State { return b.state }",
    ].join("\n"),
  },
];

const GO_VISIBLE_TESTS: CodeFile[] = [
  {
    path: "breaker_visible_test.go",
    readOnly: true,
    content: [
      "package circuitbreaker",
      "",
      'import ("testing"; "time")',
      "",
      "func TestBreakerOpensAndRecovers(t *testing.T) {",
      "	now := time.Unix(1000, 0)",
      "	b := NewBreaker(2, 10*time.Second)",
      "	b.RecordFailure(now)",
      "	if !b.Allow(now) { t.Fatal(\"expected closed after 1 failure\") }",
      "	b.RecordFailure(now)",
      "	if b.Allow(now.Add(5*time.Second)) { t.Fatal(\"expected open\") }",
      "	if !b.Allow(now.Add(10*time.Second)) { t.Fatal(\"expected half-open probe\") }",
      "	b.RecordSuccess()",
      "	if b.State() != StateClosed { t.Fatalf(\"expected closed, got %s\", b.State()) }",
      "}",
    ].join("\n"),
  },
];

const GO_HIDDEN_TESTS: CodeFile[] = [
  {
    path: "breaker_hidden_test.go",
    readOnly: true,
    content: [
      "package circuitbreaker",
      "",
      'import ("testing"; "time")',
      "",
      "func TestHalfOpenFailureReopensImmediately(t *testing.T) {",
      "	now := time.Unix(2000, 0)",
      "	b := NewBreaker(3, 5*time.Second)",
      "	b.RecordFailure(now)",
      "	b.RecordFailure(now)",
      "	b.RecordFailure(now)",
      "	probeTime := now.Add(5 * time.Second)",
      "	if !b.Allow(probeTime) { t.Fatal(\"expected probe allowed\") }",
      "	b.RecordFailure(probeTime)",
      "	if b.State() != StateOpen { t.Fatalf(\"expected immediate reopen, got %s\", b.State()) }",
      "}",
    ].join("\n"),
  },
];

async function main() {
  const adminEmail = process.env.SEED_ADMIN_EMAIL || "admin@studio.local";
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || "admin123!";
  const interviewerEmail = process.env.SEED_INTERVIEWER_EMAIL || "interviewer@studio.local";
  const interviewerPassword = process.env.SEED_INTERVIEWER_PASSWORD || "interviewer123!";

  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: {},
    create: {
      email: adminEmail,
      name: "Alex Chen (Admin)",
      role: "ADMIN",
      passwordHash: hashPassword(adminPassword),
    },
  });

  await prisma.user.upsert({
    where: { email: interviewerEmail },
    update: {},
    create: {
      email: interviewerEmail,
      name: "Jordan Lin (Interviewer)",
      role: "INTERVIEWER",
      passwordHash: hashPassword(interviewerPassword),
    },
  });

  const mockCodingModel = await prisma.modelProfile.upsert({
    where: { name: "Studio Mock Coder (Built-in)" },
    update: {},
    create: {
      name: "Studio Mock Coder (Built-in)",
      provider: "MOCK",
      modelId: "mock-coder-v1",
      roleScope: "BOTH",
      temperature: 0.2,
      maxOutputTokens: 2048,
      inputCostPer1k: 0.001,
      outputCostPer1k: 0.002,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "Ollama Qwen2.5-Coder 14B (Local)" },
    update: {
      baseUrl: "http://127.0.0.1:11434/v1",
      modelId: "qwen2.5-coder:14b",
      enabled: true,
    },
    create: {
      name: "Ollama Qwen2.5-Coder 14B (Local)",
      provider: "OPENAI_COMPATIBLE",
      modelId: "qwen2.5-coder:14b",
      roleScope: "BOTH",
      baseUrl: "http://127.0.0.1:11434/v1",
      encryptedApiKey: encryptSecret("ollama"),
      maskedKeyHint: "olla...lama",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0,
      outputCostPer1k: 0,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "GPT-4o (OpenAI)" },
    update: {},
    create: {
      name: "GPT-4o (OpenAI)",
      provider: "OPENAI",
      modelId: "gpt-4o",
      roleScope: "BOTH",
      apiKeyEnvVar: "OPENAI_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.0025,
      outputCostPer1k: 0.01,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "Claude 3.7 Sonnet (Anthropic)" },
    update: {},
    create: {
      name: "Claude 3.7 Sonnet (Anthropic)",
      provider: "ANTHROPIC",
      modelId: "claude-3-7-sonnet-20250219",
      roleScope: "BOTH",
      apiKeyEnvVar: "ANTHROPIC_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.003,
      outputCostPer1k: 0.015,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "Gemini 2.5 Pro (Google)" },
    update: {},
    create: {
      name: "Gemini 2.5 Pro (Google)",
      provider: "GOOGLE",
      modelId: "gemini-2.5-pro",
      roleScope: "BOTH",
      apiKeyEnvVar: "GOOGLE_GENERATIVE_AI_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.00125,
      outputCostPer1k: 0.01,
      enabled: true,
    },
  });

  const defaultSystemPrompt =
    "You are an AI pair-programming assistant embedded inside a technical coding interview. Help the candidate reason through bugs, design trade-offs, and edge cases concisely. Format suggested file updates inside a fenced code block.";

  await prisma.problem.upsert({
    where: { slug: "py-sliding-window-rate-limiter" },
    update: {},
    create: {
      slug: "py-sliding-window-rate-limiter",
      title: "Sliding-Window Rate Limiter (Python)",
      descriptionMd: PYTHON_STARTER[0].content,
      language: "python",
      difficulty: "MEDIUM",
      defaultDurationMin: 45,
      version: 1,
      starterFilesJson: JSON.stringify(PYTHON_STARTER),
      visibleTestsJson: JSON.stringify(PYTHON_VISIBLE_TESTS),
      hiddenTestsJson: JSON.stringify(PYTHON_HIDDEN_TESTS),
      rubricJson: JSON.stringify(DEFAULT_RUBRIC),
      defaultCodingModelId: mockCodingModel.id,
      defaultSystemPrompt,
      defaultMaxAiTurns: 15,
      defaultMaxAiTokens: 30000,
      createdById: admin.id,
    },
  });

  await prisma.problem.upsert({
    where: { slug: "ts-ttl-lru-cache" },
    update: {},
    create: {
      slug: "ts-ttl-lru-cache",
      title: "TTL + LRU Eviction Cache (TypeScript)",
      descriptionMd: TS_STARTER[0].content,
      language: "typescript",
      difficulty: "MEDIUM",
      defaultDurationMin: 45,
      version: 1,
      starterFilesJson: JSON.stringify(TS_STARTER),
      visibleTestsJson: JSON.stringify(TS_VISIBLE_TESTS),
      hiddenTestsJson: JSON.stringify(TS_HIDDEN_TESTS),
      rubricJson: JSON.stringify(DEFAULT_RUBRIC),
      defaultCodingModelId: mockCodingModel.id,
      defaultSystemPrompt,
      defaultMaxAiTurns: 15,
      defaultMaxAiTokens: 30000,
      createdById: admin.id,
    },
  });

  await prisma.problem.upsert({
    where: { slug: "go-circuit-breaker" },
    update: {},
    create: {
      slug: "go-circuit-breaker",
      title: "Resilient Circuit Breaker (Go)",
      descriptionMd: GO_STARTER[1].content,
      language: "go",
      difficulty: "HARD",
      defaultDurationMin: 45,
      version: 1,
      starterFilesJson: JSON.stringify(GO_STARTER),
      visibleTestsJson: JSON.stringify(GO_VISIBLE_TESTS),
      hiddenTestsJson: JSON.stringify(GO_HIDDEN_TESTS),
      rubricJson: JSON.stringify(DEFAULT_RUBRIC),
      defaultCodingModelId: mockCodingModel.id,
      defaultSystemPrompt,
      defaultMaxAiTurns: 15,
      defaultMaxAiTokens: 30000,
      createdById: admin.id,
    },
  });

  console.log("Seed completed successfully.");
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
