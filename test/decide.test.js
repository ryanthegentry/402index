import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createTestDb } from './helpers/test-db.js'
import { normalizeCapabilitySlug } from '../src/graph/rank.js'
import {
  CANONICAL_CAPABILITIES,
  MAX_CAPABILITIES_PER_ENDPOINT,
  TRIAGE_VERDICTS,
  TRIAGE_REASON_CODES,
  DEFAULT_GEMINI_DECIDE_MODEL,
  DEFAULT_DAILY_BUDGET_USD,
  MAX_DAILY_BUDGET_USD,
  MODEL_PRICING_USD_PER_1M,
  FALLBACK_MODEL_PRICING_USD_PER_1M,
  readDecideConfig,
  redactSecrets,
  getDailySpendLedger,
  createSpendBudgetSession,
  classifyCapabilities,
  classifyTriage,
  classifyFallbackEquivalence,
} from '../src/ops/decide.js'

const TEST_API_KEY = 'test-gemini-key-placeholder'
const TEST_ENV = Object.freeze({
  GEMINI_API_KEY: TEST_API_KEY,
  JANITOR_DAILY_BUDGET_USD: '2.00',
})

const SAMPLE_ENDPOINT = Object.freeze({
  id: 'svc-webcap-1',
  name: 'WebCap Extract',
  description: 'Extracts clean markdown and structured JSON from any webpage URL.',
  url: 'https://api.example.com/v1/extract',
  category: 'web-scraping',
  provider: 'WebCap',
  protocol: 'x402',
  http_method: 'POST',
  input_schema: JSON.stringify({ type: 'object', properties: { url: { type: 'string' } } }),
  output_schema: JSON.stringify({ type: 'object', properties: { markdown: { type: 'string' } } }),
})

const SAMPLE_ENDPOINT_B = Object.freeze({
  id: 'svc-keenable-2',
  name: 'Keenable Fetch',
  description: 'Fetches web pages and converts HTML content into clean markdown.',
  url: 'https://api.other-provider.example/v1/fetch',
  category: 'web-scraping',
  provider: 'Keenable',
  protocol: 'L402',
  http_method: 'POST',
  input_schema: JSON.stringify({ type: 'object', properties: { target_url: { type: 'string' } } }),
  output_schema: JSON.stringify({ type: 'object', properties: { content: { type: 'string' } } }),
})

function makeJsonResponse(bodyObj, { status = 200, headers = {} } = {}) {
  const payload = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj)
  return new Response(payload, {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function makeGeminiOkResponse(jsonOutput, {
  promptTokenCount = 200,
  candidatesTokenCount = 40,
  thoughtsTokenCount,
  finishReason = 'STOP',
  extraParts = [],
} = {}) {
  const usageMetadata = {
    promptTokenCount,
    candidatesTokenCount,
    ...(thoughtsTokenCount !== undefined ? { thoughtsTokenCount } : {}),
  }
  return makeJsonResponse({
    candidates: [
      {
        finishReason,
        content: {
          role: 'model',
          parts: [
            ...extraParts,
            { text: typeof jsonOutput === 'string' ? jsonOutput : JSON.stringify(jsonOutput) },
          ],
        },
      },
    ],
    usageMetadata,
  })
}

function fixedClock(isoString) {
  const ms = Date.parse(isoString)
  return () => ms
}

describe('src/ops/decide.js — module isolation & taxonomy constants', () => {
  it('importing src/ops/decide.js has zero module-load side effects and does not load src/db.js', () => {
    const dir = mkdtempSync(join(tmpdir(), 'decide-isolation-'))
    const sentinelDbPath = join(dir, 'should-not-be-created.db')
    try {
      const moduleUrl = new URL('../src/ops/decide.js', import.meta.url).href
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const mod = await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify({ caps: mod.CANONICAL_CAPABILITIES.length, model: mod.DEFAULT_GEMINI_DECIDE_MODEL }));`,
        ],
        {
          env: {
            ...process.env,
            DB_PATH: sentinelDbPath,
            GEMINI_API_KEY: '',
          },
          encoding: 'utf8',
        }
      )
      const parsed = JSON.parse(out.trim())
      assert.equal(parsed.caps, 30)
      assert.equal(parsed.model, 'gemini-3.5-flash-lite')
      assert.equal(existsSync(sentinelDbPath), false, 'importing decide.js must not open/create DB_PATH')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('exports frozen taxonomy and pricing constants aligned with normalizeCapabilitySlug', () => {
    assert.equal(Object.isFrozen(CANONICAL_CAPABILITIES), true)
    assert.equal(CANONICAL_CAPABILITIES.length, 30)
    assert.equal(new Set(CANONICAL_CAPABILITIES).size, 30)
    const expectedOriginal16 = [
      'web-search',
      'web-scraping',
      'cloud-browser',
      'financial-filings',
      'onchain-data',
      'agent-email',
      'voice-speech',
      'media-gen',
      'code-sandbox',
      'enrichment',
      'doc-parse',
      'compliance-kyb',
      'ai-inference',
      'finance-pricing',
      'data-api',
      'utilities',
    ]
    const expectedNew14 = [
      'weather-geo',
      'protocol-tooling',
      'token-security',
      'compliance-payments',
      'domain-intel',
      'fact-verification',
      'web-seo-audit',
      'ai-security',
      'compliance-sanctions',
      'social-news',
      'web-monitoring',
      'text-nlp',
      'sms-phone',
      'prediction-markets',
    ]
    assert.deepEqual(CANONICAL_CAPABILITIES.slice(0, 16), expectedOriginal16)
    assert.deepEqual(CANONICAL_CAPABILITIES.slice(16), expectedNew14)
    assert.equal(CANONICAL_CAPABILITIES.includes('web-scraping'), true)
    assert.equal(CANONICAL_CAPABILITIES.includes('web-scrape'), false)
    for (const slug of CANONICAL_CAPABILITIES) {
      assert.equal(normalizeCapabilitySlug(slug), slug, `slug "${slug}" must round-trip normalizeCapabilitySlug`)
    }

    assert.equal(MAX_CAPABILITIES_PER_ENDPOINT, 3)
    assert.equal(Object.isFrozen(TRIAGE_VERDICTS), true)
    assert.deepEqual([...TRIAGE_VERDICTS], ['spam', 'template', 'borderline', 'legit'])
    assert.equal(Object.isFrozen(TRIAGE_REASON_CODES), true)
    assert.equal(TRIAGE_REASON_CODES.length, 10)
    assert.equal(DEFAULT_GEMINI_DECIDE_MODEL, 'gemini-3.5-flash-lite')
    assert.equal(DEFAULT_DAILY_BUDGET_USD, 2.0)
    assert.equal(MAX_DAILY_BUDGET_USD, 100.0)
    assert.equal(Object.isFrozen(MODEL_PRICING_USD_PER_1M), true)
    assert.equal(Object.isFrozen(MODEL_PRICING_USD_PER_1M['gemini-3.5-flash-lite']), true)
    assert.deepEqual(MODEL_PRICING_USD_PER_1M['gemini-3.5-flash-lite'], { input: 0.30, output: 2.50 })
    assert.deepEqual(MODEL_PRICING_USD_PER_1M['gemini-2.5-flash-lite'], { input: 0.10, output: 0.40 })
    assert.deepEqual(MODEL_PRICING_USD_PER_1M['gemini-2.5-flash'], { input: 0.30, output: 2.50 })
    assert.deepEqual(MODEL_PRICING_USD_PER_1M['gemini-2.0-flash-lite'], { input: 0.075, output: 0.30 })
    assert.deepEqual(MODEL_PRICING_USD_PER_1M['gemini-2.0-flash'], { input: 0.10, output: 0.40 })
    assert.equal(Object.isFrozen(FALLBACK_MODEL_PRICING_USD_PER_1M), true)
    assert.deepEqual(FALLBACK_MODEL_PRICING_USD_PER_1M, { input: 5.0, output: 20.0 })
  })

  it('supports explicit db injection across multiple independent :memory: DBs via WeakMap statements', async () => {
    const db1 = createTestDb()
    const db2 = createTestDb()
    try {
      const fetchFn = async () => makeGeminiOkResponse({
        capabilities: [{ slug: 'web-scraping', confidence: 0.91 }],
      })

      const res1 = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db: db1,
        env: TEST_ENV,
        fetchFn,
        now: fixedClock('2026-06-15T12:00:00Z'),
      })
      const res2 = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db: db2,
        env: TEST_ENV,
        fetchFn,
        now: fixedClock('2026-06-15T12:00:00Z'),
      })

      assert.equal(res1.ok, true)
      assert.equal(res2.ok, true)

      const l1 = getDailySpendLedger(db1, { now: fixedClock('2026-06-15T12:00:00Z') })
      const l2 = getDailySpendLedger(db2, { now: fixedClock('2026-06-15T12:00:00Z') })
      assert.equal(l1.ok, true)
      assert.equal(l2.ok, true)
      assert.equal(l1.ledger.calls, 1)
      assert.equal(l2.ledger.calls, 1)
    } finally {
      db1.close()
      db2.close()
    }
  })
})

describe('readDecideConfig', () => {
  it('parses valid config, trims apiKey, strips one leading models/ prefix, and clamps budget', () => {
    const cfg = readDecideConfig({
      GEMINI_API_KEY: `  ${TEST_API_KEY}  `,
      GEMINI_DECIDE_MODEL: 'models/gemini-2.5-flash',
      JANITOR_DAILY_BUDGET_USD: '250.50',
    })
    assert.equal(cfg.ok, true)
    assert.equal(cfg.apiKey, TEST_API_KEY)
    assert.equal(cfg.model, 'gemini-2.5-flash')
    assert.equal(cfg.budgetUsd, MAX_DAILY_BUDGET_USD)
  })

  it('defaults model and budget when unset or blank', () => {
    const cfg = readDecideConfig({
      GEMINI_API_KEY: TEST_API_KEY,
      GEMINI_DECIDE_MODEL: '   ',
      JANITOR_DAILY_BUDGET_USD: '   ',
    })
    assert.equal(cfg.ok, true)
    assert.equal(cfg.model, DEFAULT_GEMINI_DECIDE_MODEL)
    assert.equal(cfg.budgetUsd, DEFAULT_DAILY_BUDGET_USD)
  })

  it('fails closed on missing or invalid GEMINI_API_KEY', () => {
    assert.deepEqual(readDecideConfig({}), { ok: false, reason: 'missing_api_key' })
    assert.deepEqual(readDecideConfig({ GEMINI_API_KEY: '   \t\n ' }), { ok: false, reason: 'missing_api_key' })
    assert.deepEqual(readDecideConfig({ GEMINI_API_KEY: 'key with space' }), { ok: false, reason: 'invalid_api_key' })
    assert.deepEqual(readDecideConfig({ GEMINI_API_KEY: 'key\nline' }), { ok: false, reason: 'invalid_api_key' })
    assert.deepEqual(readDecideConfig({ GEMINI_API_KEY: 'key\x00null' }), { ok: false, reason: 'invalid_api_key' })
  })

  it('fails closed on invalid GEMINI_DECIDE_MODEL patterns', () => {
    for (const bad of ['../evil', 'foo?key=1', 'models/', 'models/models/gemini-2.5-flash', 'a..b', 'a/b', 'x'.repeat(129)]) {
      assert.deepEqual(
        readDecideConfig({ GEMINI_API_KEY: TEST_API_KEY, GEMINI_DECIDE_MODEL: bad }),
        { ok: false, reason: 'invalid_model' },
        `expected invalid_model for "${bad}"`
      )
    }
  })

  it('treats <= 0 budget as 0 kill switch and rejects malformed/non-finite budgets', () => {
    assert.equal(readDecideConfig({ GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: '0' }).budgetUsd, 0)
    assert.equal(readDecideConfig({ GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: '-5.25' }).budgetUsd, 0)
    assert.equal(readDecideConfig({ GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: '-0' }).budgetUsd, 0)

    for (const bad of ['Infinity', '-Infinity', 'NaN', '2.00abc', 'abc', '1e5', '$2.00', NaN, Infinity]) {
      assert.deepEqual(
        readDecideConfig({ GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: bad }),
        { ok: false, reason: 'invalid_budget' },
        `expected invalid_budget for "${String(bad)}"`
      )
    }
  })
})

describe('classifyCapabilities', () => {
  it('returns sorted 1..3 allowlisted slugs, separates systemInstruction, sets thinkingLevel on default 3.5-flash-lite, and ignores thought parts', async () => {
    const db = createTestDb()
    try {
      let capturedUrl = null
      let capturedInit = null
      const fetchFn = async (url, init) => {
        capturedUrl = url
        capturedInit = init
        return makeGeminiOkResponse(
          {
            capabilities: [
              { slug: 'doc-parse', confidence: 0.72 },
              { slug: 'web-scraping', confidence: 0.95 },
              { slug: 'web-search', confidence: 0.72 },
            ],
          },
          {
            promptTokenCount: 400,
            candidatesTokenCount: 60,
            thoughtsTokenCount: 20,
            extraParts: [
              { thought: true, text: 'Internal chain of thought {"capabilities":[{"slug":"utilities","confidence":0.1}]}' },
            ],
          }
        )
      }

      const result = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn,
        now: fixedClock('2026-06-15T12:00:00Z'),
        maxOutputTokens: 9999,
      })

      assert.equal(result.ok, true)
      assert.deepEqual(result.capabilities, [
        { slug: 'web-scraping', confidence: 0.95 },
        { slug: 'doc-parse', confidence: 0.72 },
        { slug: 'web-search', confidence: 0.72 },
      ])
      assert.equal(result.confidence, 0.95)
      assert.equal(result.model, 'gemini-3.5-flash-lite')
      assert.equal(result.usage.prompt_tokens, 400)
      assert.equal(result.usage.output_tokens, 60)
      assert.equal(result.usage.thoughts_tokens, 20)

      // Verify transport contract
      assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent')
      assert.equal(capturedUrl.includes(TEST_API_KEY), false)
      assert.equal(capturedInit.headers['x-goog-api-key'], TEST_API_KEY)

      const body = JSON.parse(capturedInit.body)
      assert.ok(body.systemInstruction?.parts?.[0]?.text?.length > 20)
      assert.equal(body.contents.length, 1)
      assert.equal(body.contents[0].role, 'user')
      const userJson = JSON.parse(body.contents[0].parts[0].text)
      assert.equal(userJson.name, 'WebCap Extract')
      assert.equal(body.generationConfig.temperature, 0)
      assert.equal(body.generationConfig.maxOutputTokens, 512)
      assert.equal(body.generationConfig.responseMimeType, 'application/json')
      assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' })
      assert.equal('thinkingBudget' in body.generationConfig.thinkingConfig, false)
    } finally {
      db.close()
    }
  })

  it('sends thinkingBudget: 0 when explicitly overridden to gemini-2.5-flash-lite', async () => {
    const db = createTestDb()
    try {
      let capturedUrl = null
      let capturedBody = null
      const fetchFn = async (url, init) => {
        capturedUrl = url
        capturedBody = JSON.parse(init.body)
        return makeGeminiOkResponse({ capabilities: [{ slug: 'web-scraping', confidence: 0.88 }] })
      }

      const result = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: { ...TEST_ENV, GEMINI_DECIDE_MODEL: 'gemini-2.5-flash-lite' },
        fetchFn,
        now: fixedClock('2026-06-15T12:00:00Z'),
      })

      assert.equal(result.ok, true)
      assert.equal(result.model, 'gemini-2.5-flash-lite')
      assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent')
      assert.deepEqual(capturedBody.generationConfig.thinkingConfig, { thinkingBudget: 0 })
      assert.equal('thinkingLevel' in capturedBody.generationConfig.thinkingConfig, false)
    } finally {
      db.close()
    }
  })

  it('omits thinkingConfig on gemini-2.0-flash models', async () => {
    const db = createTestDb()
    try {
      let capturedBody = null
      const fetchFn = async (_url, init) => {
        capturedBody = JSON.parse(init.body)
        return makeGeminiOkResponse({ capabilities: [{ slug: 'web-scraping', confidence: 0.88 }] })
      }

      const result = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: { ...TEST_ENV, GEMINI_DECIDE_MODEL: 'gemini-2.0-flash' },
        fetchFn,
        now: fixedClock('2026-06-15T12:00:00Z'),
      })

      assert.equal(result.ok, true)
      assert.equal(result.model, 'gemini-2.0-flash')
      assert.equal('thinkingConfig' in capturedBody.generationConfig, false)
    } finally {
      db.close()
    }
  })

  it('rejects unknown slugs (e.g. web-scrape, invented-cap), > 3 slugs, empty list, duplicate slugs, and invalid confidence', async () => {
    const db = createTestDb()
    try {
      const invalidPayloads = [
        { capabilities: [{ slug: 'web-scrape', confidence: 0.9 }] },
        { capabilities: [{ slug: 'invented-cap', confidence: 0.9 }] },
        { capabilities: [] },
        {
          capabilities: [
            { slug: 'web-search', confidence: 0.9 },
            { slug: 'web-scraping', confidence: 0.8 },
            { slug: 'doc-parse', confidence: 0.7 },
            { slug: 'utilities', confidence: 0.6 },
          ],
        },
        {
          capabilities: [
            { slug: 'web-scraping', confidence: 0.9 },
            { slug: 'web-scraping', confidence: 0.5 },
          ],
        },
        { capabilities: [{ slug: 'web-scraping', confidence: 1.5 }] },
        { capabilities: [{ slug: 'web-scraping', confidence: -0.1 }] },
        { capabilities: [{ slug: 'web-scraping', confidence: '0.9' }] },
      ]

      for (const payload of invalidPayloads) {
        const res = await classifyCapabilities(SAMPLE_ENDPOINT, {
          db,
          env: TEST_ENV,
          fetchFn: async () => makeGeminiOkResponse(payload),
          now: fixedClock('2026-06-15T12:00:00Z'),
        })
        assert.equal(res.ok, false)
        assert.equal(res.skipped, true)
        assert.equal(res.reason, 'invalid_output', `expected invalid_output for ${JSON.stringify(payload)}`)
      }
    } finally {
      db.close()
    }
  })

  it('truncates 100 KB untrusted endpoint fields to <= 4000 chars before cost estimation', async () => {
    const db = createTestDb()
    try {
      const huge = 'X'.repeat(100_000)
      const hugeEndpoint = {
        id: 'svc-huge',
        name: 'N'.repeat(5000),
        description: huge,
        url: 'https://example.com/' + 'u'.repeat(5000),
        category: 'c'.repeat(5000),
        provider: 'p'.repeat(5000),
        protocol: 'x402',
        http_method: 'POST',
        input_schema: huge,
        output_schema: huge,
      }

      let userText = ''
      const fetchFn = async (_url, init) => {
        const body = JSON.parse(init.body)
        userText = body.contents[0].parts[0].text
        return makeGeminiOkResponse({ capabilities: [{ slug: 'utilities', confidence: 0.5 }] })
      }

      // With a tiny budget ($0.005), 100KB * 3 = 300KB (~100k tokens = $0.03 at $0.30/1M) would have failed
      // budget_exhausted if truncation hadn't occurred before cost estimation (~$0.0011 truncated).
      const res = await classifyCapabilities(hugeEndpoint, {
        db,
        env: { ...TEST_ENV, JANITOR_DAILY_BUDGET_USD: '0.005' },
        fetchFn,
        now: fixedClock('2026-06-15T12:00:00Z'),
      })

      assert.equal(res.ok, true)
      assert.ok(userText.length <= 4000, `expected user payload <= 4000 chars, got ${userText.length}`)
      const parsedUser = JSON.parse(userText)
      assert.ok(parsedUser.name.length <= 200)
      assert.ok(parsedUser.description.length <= 1000)
      assert.ok(parsedUser.url.length <= 500)
      assert.ok(parsedUser.category.length <= 120)
      assert.ok(parsedUser.provider.length <= 200)
    } finally {
      db.close()
    }
  })
})

describe('classifyTriage', () => {
  it('returns valid verdict, reason_code, confidence, usage, and cost_usd', async () => {
    const db = createTestDb()
    try {
      const res = await classifyTriage(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeGeminiOkResponse({
          verdict: 'legit',
          confidence: 0.93,
          reason_code: 'legit_clear_paid_api',
        }),
        now: fixedClock('2026-06-15T12:00:00Z'),
      })

      assert.equal(res.ok, true)
      assert.equal(res.verdict, 'legit')
      assert.equal(res.confidence, 0.93)
      assert.equal(res.reason_code, 'legit_clear_paid_api')
      assert.equal(res.model, 'gemini-3.5-flash-lite')
      assert.equal(typeof res.cost_usd, 'number')
    } finally {
      db.close()
    }
  })

  it('rejects unknown verdicts, unknown reason_codes, and out-of-range/non-finite confidence', async () => {
    const db = createTestDb()
    try {
      const badCases = [
        { verdict: 'good', confidence: 0.8, reason_code: 'legit_clear_paid_api' },
        { verdict: 'spam', confidence: 0.8, reason_code: 'made_up_reason' },
        { verdict: 'template', confidence: 1.01, reason_code: 'template_boilerplate' },
        { verdict: 'borderline', confidence: -0.01, reason_code: 'borderline_ambiguous_utility' },
        { verdict: 'legit', confidence: null, reason_code: 'legit_specialized_tool' },
      ]

      for (const bad of badCases) {
        const res = await classifyTriage(SAMPLE_ENDPOINT, {
          db,
          env: TEST_ENV,
          fetchFn: async () => makeGeminiOkResponse(bad),
          now: fixedClock('2026-06-15T12:00:00Z'),
        })
        assert.equal(res.ok, false)
        assert.equal(res.skipped, true)
        assert.equal(res.reason, 'invalid_output')
      }
    } finally {
      db.close()
    }
  })
})

describe('classifyFallbackEquivalence', () => {
  it('returns strict boolean equivalent and confidence for valid endpoint pairs', async () => {
    const db = createTestDb()
    try {
      let capturedUserPayload = null
      const fetchFn = async (_url, init) => {
        capturedUserPayload = JSON.parse(JSON.parse(init.body).contents[0].parts[0].text)
        return makeGeminiOkResponse({ equivalent: true, confidence: 0.87 })
      }

      const res = await classifyFallbackEquivalence(SAMPLE_ENDPOINT, SAMPLE_ENDPOINT_B, {
        db,
        env: TEST_ENV,
        fetchFn,
        capabilitySlug: 'web-scraping',
        now: fixedClock('2026-06-15T12:00:00Z'),
      })

      assert.equal(res.ok, true)
      assert.equal(res.equivalent, true)
      assert.equal(res.confidence, 0.87)
      assert.equal(capturedUserPayload.capability_slug, 'web-scraping')
    } finally {
      db.close()
    }
  })

  it('rejects string "false"/"true" and numeric 1 for equivalent', async () => {
    const db = createTestDb()
    try {
      for (const badVal of ['false', 'true', 1, 0, null]) {
        const res = await classifyFallbackEquivalence(SAMPLE_ENDPOINT, SAMPLE_ENDPOINT_B, {
          db,
          env: TEST_ENV,
          fetchFn: async () => makeGeminiOkResponse({ equivalent: badVal, confidence: 0.8 }),
          now: fixedClock('2026-06-15T12:00:00Z'),
        })
        assert.equal(res.ok, false)
        assert.equal(res.skipped, true)
        assert.equal(res.reason, 'invalid_output')
      }
    } finally {
      db.close()
    }
  })

  it('short-circuits at $0 cost (zero fetch, zero sync_state row) for self-referential, missing, or unallowlisted capabilitySlug inputs', async () => {
    const db = createTestDb()
    try {
      let fetchCalls = 0
      const fetchFn = async () => {
        fetchCalls += 1
        return makeGeminiOkResponse({ equivalent: false, confidence: 0.5 })
      }
      const clock = fixedClock('2026-06-15T12:00:00Z')

      const selfRes = await classifyFallbackEquivalence(
        SAMPLE_ENDPOINT,
        { ...SAMPLE_ENDPOINT_B, id: SAMPLE_ENDPOINT.id },
        { db, env: TEST_ENV, fetchFn, now: clock }
      )
      assert.equal(selfRes.ok, false)
      assert.equal(selfRes.skipped, true)
      assert.equal(selfRes.reason, 'self_referential')

      const missingRes = await classifyFallbackEquivalence(null, SAMPLE_ENDPOINT_B, {
        db, env: TEST_ENV, fetchFn, now: clock,
      })
      assert.equal(missingRes.ok, false)
      assert.equal(missingRes.reason, 'invalid_input')

      const emptyRes = await classifyFallbackEquivalence(SAMPLE_ENDPOINT, {}, {
        db, env: TEST_ENV, fetchFn, now: clock,
      })
      assert.equal(emptyRes.ok, false)
      assert.equal(emptyRes.reason, 'invalid_input')

      const badCapRes = await classifyFallbackEquivalence(SAMPLE_ENDPOINT, SAMPLE_ENDPOINT_B, {
        db, env: TEST_ENV, fetchFn, capabilitySlug: 'web-scrape', now: clock,
      })
      assert.equal(badCapRes.ok, false)
      assert.equal(badCapRes.reason, 'invalid_input')

      assert.equal(fetchCalls, 0)
      const row = db.prepare('SELECT * FROM sync_state WHERE key = ?').get('gemini_spend_2026-06-15')
      assert.equal(row, undefined)
    } finally {
      db.close()
    }
  })

  it('truncates huge pair payloads to <= 6000 chars before cost estimation', async () => {
    const db = createTestDb()
    try {
      const huge = 'Z'.repeat(50_000)
      const epA = { ...SAMPLE_ENDPOINT, description: huge, input_schema: huge, output_schema: huge }
      const epB = { ...SAMPLE_ENDPOINT_B, description: huge, input_schema: huge, output_schema: huge }

      let userText = ''
      const fetchFn = async (_url, init) => {
        userText = JSON.parse(init.body).contents[0].parts[0].text
        return makeGeminiOkResponse({ equivalent: false, confidence: 0.6 })
      }

      const res = await classifyFallbackEquivalence(epA, epB, {
        db,
        env: TEST_ENV,
        fetchFn,
        now: fixedClock('2026-06-15T12:00:00Z'),
      })
      assert.equal(res.ok, true)
      assert.ok(userText.length <= 6000, `expected pair user payload <= 6000 chars, got ${userText.length}`)
    } finally {
      db.close()
    }
  })
})

describe('Atomic SQLite budget ledger (sync_state)', () => {
  it('prevents concurrent Promise.all burst from overspending JANITOR_DAILY_BUDGET_USD', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')
      // Use unknown model with fallback pricing ($5/1M input, $20/1M output) so each call estimates ~$0.008–$0.01
      // Set budget to allow exactly 2 concurrent reservations, not all 5.
      const env = {
        GEMINI_API_KEY: TEST_API_KEY,
        GEMINI_DECIDE_MODEL: 'gemini-9-ultra',
        JANITOR_DAILY_BUDGET_USD: '0.02',
      }

      // First determine exact estimated cost by running a dry-check? No, we can inspect reserved_usd during in-flight fetch.
      let inFlightDispatches = 0
      const resolvers = []
      const fetchFn = async () => {
        inFlightDispatches += 1
        return new Promise((resolve) => {
          resolvers.push(() => resolve(makeGeminiOkResponse(
            { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
            { promptTokenCount: 500, candidatesTokenCount: 100 }
          )))
        })
      }

      const promises = Array.from({ length: 6 }, () => classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env,
        fetchFn,
        now: clock,
        maxOutputTokens: 256,
      }))

      // Wait a microtask tick so all synchronous BEGIN IMMEDIATE reservations complete
      await new Promise((r) => setTimeout(r, 10))

      // Every call has estimatedInputTokens ~600 * $5/1M ($0.003) + 256 * $20/1M ($0.00512) ~= $0.008–$0.009
      // Budget $0.02 should allow 2 calls in flight and reject 4 immediately!
      assert.ok(inFlightDispatches >= 1 && inFlightDispatches <= 2, `expected 1-2 dispatches within $0.02 cap, got ${inFlightDispatches}`)

      const midLedger = getDailySpendLedger(db, { now: clock })
      assert.equal(midLedger.ok, true)
      assert.ok(midLedger.ledger.reserved_usd > 0)
      assert.ok(midLedger.ledger.reserved_usd <= 0.02)

      // Resolve all in-flight fetches
      for (const resolve of resolvers) resolve()
      const results = await Promise.all(promises)

      const succeeded = results.filter((r) => r.ok)
      const exhausted = results.filter((r) => !r.ok && r.reason === 'budget_exhausted')
      assert.equal(succeeded.length, inFlightDispatches)
      assert.equal(exhausted.length, 6 - inFlightDispatches)

      const finalLedger = getDailySpendLedger(db, { now: clock })
      assert.equal(finalLedger.ok, true)
      assert.equal(finalLedger.ledger.reserved_usd, 0)
      assert.equal(finalLedger.ledger.calls, inFlightDispatches)
      assert.ok(finalLedger.ledger.spent_usd > 0)
      assert.ok(finalLedger.ledger.spent_usd <= 0.02)
    } finally {
      db.close()
    }
  })

  it('bills promptTokenCount at input rate and candidatesTokenCount + thoughtsTokenCount at output rate', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')
      const res = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: { ...TEST_ENV, GEMINI_DECIDE_MODEL: 'gemini-2.5-flash' }, // $0.30 input, $2.50 output
        fetchFn: async () => makeGeminiOkResponse(
          { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
          { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 300 }
        ),
        now: clock,
      })

      assert.equal(res.ok, true)
      // Expected: (1000 * 0.30 + (200 + 300) * 2.50) / 1_000_000 = (300 + 1250) / 1_000_000 = 0.00155
      assert.equal(res.cost_usd, 0.00155)

      const ledgerRes = getDailySpendLedger(db, { now: clock })
      assert.equal(ledgerRes.ok, true)
      assert.equal(ledgerRes.exists, true)
      assert.equal(ledgerRes.ledger.date, '2026-06-15')
      assert.equal(ledgerRes.ledger.spent_usd, 0.00155)
      assert.equal(ledgerRes.ledger.reserved_usd, 0)
      assert.equal(ledgerRes.ledger.calls, 1)
      assert.equal(ledgerRes.ledger.prompt_tokens, 1000)
      assert.equal(ledgerRes.ledger.output_tokens, 200)
      assert.equal(ledgerRes.ledger.thoughts_tokens, 300)
    } finally {
      db.close()
    }
  })

  it('resolves longest known model prefix and prices unknown models with FALLBACK_MODEL_PRICING_USD_PER_1M', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')
      // Prefix match: gemini-3.5-flash-lite-preview-06-17 -> gemini-3.5-flash-lite ($0.30 / $2.50) + thinkingLevel: MINIMAL
      let preview35Body = null
      const preview35Res = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: { ...TEST_ENV, GEMINI_DECIDE_MODEL: 'gemini-3.5-flash-lite-preview-06-17' },
        fetchFn: async (_url, init) => {
          preview35Body = JSON.parse(init.body)
          return makeGeminiOkResponse(
            { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
            { promptTokenCount: 1000, candidatesTokenCount: 1000, thoughtsTokenCount: 0 }
          )
        },
        now: clock,
      })
      assert.equal(preview35Res.ok, true)
      // (1000 * 0.30 + 1000 * 2.50) / 1_000_000 = 0.0028
      assert.equal(preview35Res.cost_usd, 0.0028)
      assert.deepEqual(preview35Body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' })
      assert.equal('thinkingBudget' in preview35Body.generationConfig.thinkingConfig, false)

      // Prefix match: gemini-2.5-flash-lite-preview-06-17 -> gemini-2.5-flash-lite ($0.10 / $0.40), NOT gemini-2.5-flash
      const prefixRes = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: { ...TEST_ENV, GEMINI_DECIDE_MODEL: 'gemini-2.5-flash-lite-preview-06-17' },
        fetchFn: async () => makeGeminiOkResponse(
          { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
          { promptTokenCount: 1000, candidatesTokenCount: 1000, thoughtsTokenCount: 0 }
        ),
        now: clock,
      })
      assert.equal(prefixRes.ok, true)
      // (1000 * 0.10 + 1000 * 0.40) / 1_000_000 = 0.0005
      assert.equal(prefixRes.cost_usd, 0.0005)

      // Unknown model: gemini-9-ultra -> fallback ($5.00 / $20.00)
      const unknownRes = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: { ...TEST_ENV, GEMINI_DECIDE_MODEL: 'gemini-9-ultra' },
        fetchFn: async () => makeGeminiOkResponse(
          { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
          { promptTokenCount: 1000, candidatesTokenCount: 1000, thoughtsTokenCount: 0 }
        ),
        now: clock,
      })
      assert.equal(unknownRes.ok, true)
      // (1000 * 5.00 + 1000 * 20.00) / 1_000_000 = 0.025
      assert.equal(unknownRes.cost_usd, 0.025)
    } finally {
      db.close()
    }
  })

  it('pins pre-call UTC date key across midnight rollover and starts a fresh ledger on the next call', async () => {
    const db = createTestDb()
    try {
      let currentMs = Date.parse('2026-06-15T23:59:59Z')
      const now = () => currentMs

      const fetchFn = async () => {
        // Advance across UTC midnight while fetch is in flight
        currentMs = Date.parse('2026-06-16T00:00:01Z')
        return makeGeminiOkResponse(
          { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
          { promptTokenCount: 1000, candidatesTokenCount: 500 }
        )
      }

      const res1 = await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: TEST_ENV, fetchFn, now })
      assert.equal(res1.ok, true)

      const day1 = getDailySpendLedger(db, { now: fixedClock('2026-06-15T23:59:59Z') })
      const day2Before = getDailySpendLedger(db, { now: fixedClock('2026-06-16T00:00:01Z') })
      assert.equal(day1.exists, true)
      assert.equal(day1.ledger.reserved_usd, 0)
      assert.equal(day1.ledger.calls, 1)
      assert.ok(day1.ledger.spent_usd > 0)
      assert.equal(day2Before.exists, false)
      assert.equal(day2Before.ledger.spent_usd, 0)

      // Next call uses 2026-06-16 ledger
      const res2 = await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: TEST_ENV, fetchFn, now })
      assert.equal(res2.ok, true)
      const day2After = getDailySpendLedger(db, { now: fixedClock('2026-06-16T00:00:01Z') })
      assert.equal(day2After.exists, true)
      assert.equal(day2After.ledger.calls, 1)
      assert.equal(day2After.ledger.reserved_usd, 0)
    } finally {
      db.close()
    }
  })

  it('charges estimatedUsd on HTTP 200 with missing/corrupt usageMetadata and on client timeout or post-dispatch abort', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')

      // 1) Missing usageMetadata on HTTP 200
      const resMissingUsage = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeJsonResponse({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify({ capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] }) }] },
          }],
        }),
        now: clock,
      })
      assert.equal(resMissingUsage.ok, true)
      assert.ok(resMissingUsage.cost_usd > 0)

      const l1 = getDailySpendLedger(db, { now: clock }).ledger
      assert.equal(l1.calls, 1)
      assert.equal(l1.reserved_usd, 0)
      assert.equal(l1.spent_usd, resMissingUsage.cost_usd)

      // 2) Corrupt usageMetadata (negative count) on HTTP 200
      const resCorruptUsage = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeJsonResponse({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify({ capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] }) }] },
          }],
          usageMetadata: { promptTokenCount: -10, candidatesTokenCount: 'bad' },
        }),
        now: clock,
      })
      assert.equal(resCorruptUsage.ok, true)
      assert.ok(resCorruptUsage.cost_usd > 0)
      const l2 = getDailySpendLedger(db, { now: clock }).ledger
      assert.equal(l2.calls, 2)
      assert.equal(l2.reserved_usd, 0)
      assert.ok(l2.spent_usd > l1.spent_usd)

      // 3) Client timeout charges estimatedUsd
      const resTimeout = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        timeoutMs: 25,
        fetchFn: async (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true })
        }),
        now: clock,
      })
      assert.equal(resTimeout.ok, false)
      assert.equal(resTimeout.skipped, true)
      assert.equal(resTimeout.reason, 'timeout')
      const l3 = getDailySpendLedger(db, { now: clock }).ledger
      assert.equal(l3.calls, 3)
      assert.equal(l3.reserved_usd, 0)
      assert.ok(l3.spent_usd > l2.spent_usd)

      // 4) Post-dispatch caller abort charges estimatedUsd
      const ac = new AbortController()
      const resAbort = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        signal: ac.signal,
        fetchFn: async (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('caller aborted')), { once: true })
          setTimeout(() => ac.abort(), 10)
        }),
        now: clock,
      })
      assert.equal(resAbort.ok, false)
      assert.equal(resAbort.reason, 'aborted')
      const l4 = getDailySpendLedger(db, { now: clock }).ledger
      assert.equal(l4.calls, 4)
      assert.equal(l4.reserved_usd, 0)
      assert.ok(l4.spent_usd > l3.spent_usd)
    } finally {
      db.close()
    }
  })

  it('releases reservation cleanly (spent_usd unchanged, reserved_usd === 0) on HTTP 429, 500, and network error', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')

      const r429 = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeJsonResponse({ error: { message: 'Quota exceeded' } }, { status: 429 }),
        now: clock,
      })
      assert.equal(r429.ok, false)
      assert.equal(r429.reason, 'rate_limited')
      assert.equal(r429.status, 429)

      const r500 = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeJsonResponse({ error: { message: 'Internal error' } }, { status: 500 }),
        now: clock,
      })
      assert.equal(r500.ok, false)
      assert.equal(r500.reason, 'api_error')
      assert.equal(r500.status, 500)

      const rNet = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => { throw new Error('ECONNREFUSED') },
        now: clock,
      })
      assert.equal(rNet.ok, false)
      assert.equal(rNet.reason, 'api_error')

      const ledger = getDailySpendLedger(db, { now: clock }).ledger
      assert.equal(ledger.spent_usd, 0)
      assert.equal(ledger.reserved_usd, 0)
      assert.equal(ledger.calls, 0)
    } finally {
      db.close()
    }
  })

  it('getDailySpendLedger reads without mutating sync_state and fails closed on invalid db or corrupt row', () => {
    const db = createTestDb()
    const brokenDb = new Database(':memory:')
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')
      const empty = getDailySpendLedger(db, { now: clock })
      assert.equal(empty.ok, true)
      assert.equal(empty.exists, false)
      assert.equal(empty.ledger.spent_usd, 0)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sync_state').get().n, 0)

      assert.equal(getDailySpendLedger(null, { now: clock }).reason, 'db_unavailable')
      assert.equal(getDailySpendLedger(brokenDb, { now: clock }).reason, 'db_error')

      db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').run('gemini_spend_2026-06-15', '{corrupt')
      assert.equal(getDailySpendLedger(db, { now: clock }).reason, 'ledger_corrupt')
    } finally {
      db.close()
      brokenDb.close()
    }
  })

  it('does not throw out of finally when reconciliation hits a closed DB mid-flight', async () => {
    const db = createTestDb()
    const origWarn = console.warn
    const warnings = []
    console.warn = (...args) => warnings.push(args.join(' '))
    try {
      const res = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => {
          db.close()
          return makeGeminiOkResponse({ capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] })
        },
        now: fixedClock('2026-06-15T12:00:00Z'),
      })
      assert.equal(res.ok, true)
      assert.ok(warnings.length >= 1)
      assert.equal(warnings.some((w) => w.includes(TEST_API_KEY)), false)
    } finally {
      console.warn = origWarn
      try { db.close() } catch {}
    }
  })
})

describe('Fail-closed guards & bounded streaming', () => {
  it('fails closed with zero fetch on bad config, kill-switch budget, pre-aborted signal, missing db, broken db, and corrupt ledger', async () => {
    const db = createTestDb()
    const brokenDb = new Database(':memory:')
    try {
      let fetchCalls = 0
      const fetchFn = async () => {
        fetchCalls += 1
        return makeGeminiOkResponse({ capabilities: [{ slug: 'utilities', confidence: 0.5 }] })
      }
      const clock = fixedClock('2026-06-15T12:00:00Z')

      // Missing/whitespace API key
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: {}, fetchFn, now: clock })).reason, 'missing_api_key')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: '   ' }, fetchFn, now: clock })).reason, 'missing_api_key')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: 'bad key' }, fetchFn, now: clock })).reason, 'invalid_api_key')

      // Invalid model
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: TEST_API_KEY, GEMINI_DECIDE_MODEL: '../evil' }, fetchFn, now: clock })).reason, 'invalid_model')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: TEST_API_KEY, GEMINI_DECIDE_MODEL: 'foo?key=1' }, fetchFn, now: clock })).reason, 'invalid_model')

      // Zero / negative / malformed budget
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: '0' }, fetchFn, now: clock })).reason, 'budget_exhausted')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: '-2' }, fetchFn, now: clock })).reason, 'budget_exhausted')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: 'Infinity' }, fetchFn, now: clock })).reason, 'invalid_budget')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: 'NaN' }, fetchFn, now: clock })).reason, 'invalid_budget')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: { GEMINI_API_KEY: TEST_API_KEY, JANITOR_DAILY_BUDGET_USD: '2.00abc' }, fetchFn, now: clock })).reason, 'invalid_budget')

      // Pre-aborted signal
      const preAborted = new AbortController()
      preAborted.abort()
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: TEST_ENV, fetchFn, signal: preAborted.signal, now: clock })).reason, 'aborted')

      // Missing db / broken db (no sync_state table)
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db: null, env: TEST_ENV, fetchFn, now: clock })).reason, 'db_unavailable')
      assert.equal((await classifyCapabilities(SAMPLE_ENDPOINT, { db: brokenDb, env: TEST_ENV, fetchFn, now: clock })).reason, 'db_error')

      // Corrupt sync_state JSON rows (must fail closed AND leave row unmodified)
      const corruptValues = [
        '{bad',
        JSON.stringify({ date: '2026-06-15', spent_usd: -1, reserved_usd: 0, calls: 0, prompt_tokens: 0, output_tokens: 0, thoughts_tokens: 0 }),
        JSON.stringify({ date: '2026-06-15', spent_usd: 'NaN', reserved_usd: 0 }),
        JSON.stringify({ date: '2026-06-15', spent_usd: 0, reserved_usd: -0.5 }),
        JSON.stringify({ date: '2099-01-01', spent_usd: 0, reserved_usd: 0 }),
      ]
      for (const raw of corruptValues) {
        db.prepare('INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)').run('gemini_spend_2026-06-15', raw)
        const r = await classifyCapabilities(SAMPLE_ENDPOINT, { db, env: TEST_ENV, fetchFn, now: clock })
        assert.equal(r.ok, false)
        assert.equal(r.skipped, true)
        assert.equal(r.reason, 'ledger_corrupt')
        const after = db.prepare('SELECT value FROM sync_state WHERE key = ?').get('gemini_spend_2026-06-15')
        assert.equal(after.value, raw, 'corrupt ledger row must not be overwritten')
      }

      assert.equal(fetchCalls, 0)
    } finally {
      db.close()
      brokenDb.close()
    }
  })

  it('fails closed on promptFeedback.blockReason, empty candidates, finishReason SAFETY and MAX_TOKENS', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')

      const rBlock = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeJsonResponse({
          promptFeedback: { blockReason: 'SAFETY' },
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 },
        }),
        now: clock,
      })
      assert.equal(rBlock.ok, false)
      assert.equal(rBlock.reason, 'safety_blocked')

      const rEmpty = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeJsonResponse({
          candidates: [],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 },
        }),
        now: clock,
      })
      assert.equal(rEmpty.ok, false)
      assert.equal(rEmpty.reason, 'empty_response')

      const rSafety = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeGeminiOkResponse(
          { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
          { finishReason: 'SAFETY' }
        ),
        now: clock,
      })
      assert.equal(rSafety.ok, false)
      assert.equal(rSafety.reason, 'safety_blocked')

      const rMaxTokens = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => makeGeminiOkResponse(
          { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
          { finishReason: 'MAX_TOKENS' }
        ),
        now: clock,
      })
      assert.equal(rMaxTokens.ok, false)
      assert.equal(rMaxTokens.reason, 'incomplete_response')
    } finally {
      db.close()
    }
  })

  it('bounds streaming response body reads and cancels oversized streams', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')

      // Case 1: streaming ReadableStream exceeding maxResponseBytes without content-length
      let streamCancelled = false
      let chunksEmitted = 0
      const oversizedStream = new ReadableStream({
        pull(controller) {
          chunksEmitted += 1
          controller.enqueue(new Uint8Array(1024).fill(65))
        },
        cancel() {
          streamCancelled = true
        },
      })

      const resStream = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        maxResponseBytes: 2048,
        fetchFn: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: oversizedStream,
        }),
        now: clock,
      })
      assert.equal(resStream.ok, false)
      assert.equal(resStream.reason, 'invalid_response')
      assert.equal(streamCancelled, true, 'oversized ReadableStream must be cancelled')
      assert.ok(chunksEmitted <= 4, `should stop reading promptly after cap, emitted ${chunksEmitted} chunks`)

      // Case 2: declared content-length exceeding maxResponseBytes cancels unread body immediately
      let declaredCancelled = false
      const resDeclared = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        maxResponseBytes: 2048,
        fetchFn: async () => ({
          status: 200,
          headers: new Headers({ 'content-length': '999999' }),
          body: {
            cancel: async () => { declaredCancelled = true },
          },
        }),
        now: clock,
      })
      assert.equal(resDeclared.ok, false)
      assert.equal(resDeclared.reason, 'invalid_response')
      assert.equal(declaredCancelled, true)
    } finally {
      db.close()
    }
  })
})

describe('Secret redaction', () => {
  it('recursively scrubs raw, trimmed, and URL-encoded keys, auth headers, query keys, URL creds, and handles cycles/length', () => {
    const rawKey = '  test-secret+key/val=99  '
    const trimmedKey = rawKey.trim()
    const encodedKey = encodeURIComponent(trimmedKey)

    // Cyclic cause chain
    const rootErr = new Error(`Failed calling https://alice:hunter2@proxy.local/v1?key=${encodedKey}\nAuthorization: Bearer tok-secret-123`)
    const causeErr = new Error(`Header x-goog-api-key: ${trimmedKey} raw=${rawKey}`)
    causeErr.cause = rootErr
    rootErr.cause = causeErr

    const redacted = redactSecrets(rootErr, rawKey)
    assert.equal(redacted.includes(trimmedKey), false)
    assert.equal(redacted.includes(encodedKey), false)
    assert.equal(redacted.includes('hunter2'), false)
    assert.equal(redacted.includes('tok-secret-123'), false)
    assert.equal(redacted.includes('\n'), false)
    assert.ok(redacted.length <= 500)

    const longStr = 'A'.repeat(1000)
    assert.ok(redactSecrets(longStr).length <= 500)
  })

  it('never leaks API key from thrown err.message, nested err.cause, or upstream error body', async () => {
    const db = createTestDb()
    try {
      const specialKey = 'test-key+with/special=chars'
      const encodedKey = encodeURIComponent(specialKey)
      const env = { ...TEST_ENV, GEMINI_API_KEY: ` ${specialKey} ` }
      const clock = fixedClock('2026-06-15T12:00:00Z')

      // 1) Thrown error with nested cause containing raw and encoded key
      const rThrow = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env,
        fetchFn: async () => {
          const inner = new Error(`Upstream rejected ?key=${encodedKey}&x-goog-api-key=${specialKey}`)
          throw new Error(`Request failed with key ${specialKey}`, { cause: inner })
        },
        now: clock,
      })
      assert.equal(rThrow.ok, false)
      assert.equal(rThrow.error.includes(specialKey), false)
      assert.equal(rThrow.error.includes(encodedKey), false)

      // 2) Non-200 upstream body echoing back key
      const rUpstream = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env,
        fetchFn: async () => makeJsonResponse(
          { error: { message: `Invalid key ${specialKey} (${encodedKey}) Authorization: Bearer secret-bearer` } },
          { status: 403 }
        ),
        now: clock,
      })
      assert.equal(rUpstream.ok, false)
      assert.equal(rUpstream.status, 403)
      assert.equal(rUpstream.error.includes(specialKey), false)
      assert.equal(rUpstream.error.includes(encodedKey), false)
      assert.equal(rUpstream.error.includes('secret-bearer'), false)
    } finally {
      db.close()
    }
  })
})

describe('createSpendBudgetSession — batched spend session', () => {
  it('enforces budget synchronously across concurrent workers, batches sync_state writes into one flush, and preserves additive concurrent spend', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')
      const env = {
        GEMINI_API_KEY: TEST_API_KEY,
        GEMINI_DECIDE_MODEL: 'gemini-9-ultra', // fallback $5/$20 per 1M -> ~$0.008 per call
        JANITOR_DAILY_BUDGET_USD: '0.02',
      }
      const session = createSpendBudgetSession(db, { env, now: clock })

      let inFlight = 0
      const resolvers = []
      const fetchFn = async () => {
        inFlight += 1
        return new Promise((resolve) => {
          resolvers.push(() => resolve(makeGeminiOkResponse(
            { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
            { promptTokenCount: 200, candidatesTokenCount: 50 }
          )))
        })
      }

      const promises = Array.from({ length: 5 }, () => classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env,
        fetchFn,
        now: clock,
        budgetSession: session,
      }))

      await new Promise((r) => setTimeout(r, 10))
      assert.ok(inFlight >= 1 && inFlight <= 2, `expected 1-2 in-flight calls within $0.02 cap, got ${inFlight}`)

      // No sync_state writes yet prior to flush()
      const beforeFlush = db.prepare('SELECT * FROM sync_state WHERE key = ?').get('gemini_spend_2026-06-15')
      assert.equal(beforeFlush, undefined, 'batched session must not write sync_state per call before flush()')

      for (const r of resolvers) r()
      const results = await Promise.all(promises)
      const okResults = results.filter((r) => r.ok)
      const exhaustedResults = results.filter((r) => !r.ok && r.reason === 'budget_exhausted')
      assert.equal(okResults.length, inFlight)
      assert.equal(exhaustedResults.length, 5 - inFlight)

      // Simulate an external standalone call writing to sync_state before session.flush()
      const standaloneRes = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: { ...TEST_ENV, GEMINI_DECIDE_MODEL: 'gemini-2.5-flash-lite' },
        fetchFn: async () => makeGeminiOkResponse(
          { capabilities: [{ slug: 'web-scraping', confidence: 0.9 }] },
          { promptTokenCount: 1000, candidatesTokenCount: 500 }
        ),
        now: clock,
      })
      assert.equal(standaloneRes.ok, true)

      // Flush session additively: must preserve standalone spend + add session spend
      const flushRes = session.flush()
      assert.equal(flushRes.ok, true)
      assert.equal(flushRes.flushedDays, 1)

      const finalLedger = getDailySpendLedger(db, { now: clock }).ledger
      const expectedTotal = Math.round(
        (standaloneRes.cost_usd + okResults.reduce((s, r) => s + r.cost_usd, 0)) * 1e9
      ) / 1e9
      assert.equal(finalLedger.calls, inFlight + 1)
      assert.equal(finalLedger.reserved_usd, 0)
      assert.equal(finalLedger.spent_usd, expectedTotal)

      // Second flush with no new deltas is a no-op
      const noopFlush = session.flush()
      assert.equal(noopFlush.ok, true)
      assert.equal(noopFlush.flushedDays, 0)
    } finally {
      db.close()
    }
  })

  it('fails closed on corrupt sync_state ledger on first reservation without overwriting it', async () => {
    const db = createTestDb()
    try {
      const clock = fixedClock('2026-06-15T12:00:00Z')
      db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').run('gemini_spend_2026-06-15', '{corrupt')
      const session = createSpendBudgetSession(db, { env: TEST_ENV, now: clock })
      let fetched = 0
      const res = await classifyCapabilities(SAMPLE_ENDPOINT, {
        db,
        env: TEST_ENV,
        fetchFn: async () => { fetched++; return makeGeminiOkResponse({ capabilities: [{ slug: 'utilities', confidence: 0.9 }] }) },
        now: clock,
        budgetSession: session,
      })
      assert.equal(res.ok, false)
      assert.equal(res.reason, 'ledger_corrupt')
      assert.equal(fetched, 0)
      assert.equal(db.prepare('SELECT value FROM sync_state WHERE key = ?').get('gemini_spend_2026-06-15').value, '{corrupt')
    } finally {
      db.close()
    }
  })
})
