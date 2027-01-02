---
name: 402index
description: Discover, quote, route, and invoke paid APIs via 402 Index — one account, 100k+ endpoints across L402, x402, MPP, and managed canonical failover routes, with verifiable Ed25519 Merkle delivery receipts. Use when an agent needs web search, web scraping, company filings, compliance checks, crypto market data, image generation, or any paid API capability.
metadata:
  version: "2.0.0"
  homepage: https://402index.io
---

# 402 Index — Paid APIs for Agents (Zero Wallet Setup)

402 Index connects agents to paid APIs across **L402** (Lightning), **x402** (USDC), **MPP** (Tempo/Stripe), and **managed canonical failover routes** through a single account and API key — with hard spend caps and offline-verifiable Ed25519 Merkle delivery receipts.

**Console & Keys:** https://402index.io/console
**Remote MCP:** `https://402index.io/mcp`
**REST API Base:** `https://402index.io/v1`

## Quick Start (One Command)

Authenticate once and wire remote MCP + this skill into your coding agent (`claude`, `cursor`, `codex`, `hermes`, `opencode`, `openclaw`):

```bash
npx 402index init
```

- Runs RFC 8628 device authorization in your browser and stores credentials at `~/.402index/credentials.json` (`0600`).
- Merges `https://402index.io/mcp` into your detected user-home agent config(s) non-destructively (never project-local files) and installs `SKILL.md`.
- For headless agents or CI, supply a key directly:

```bash
npx 402index init --api-key "$INDEX402_API_KEY" --client claude --yes
```

## Remote MCP (`https://402index.io/mcp`)

Once `npx 402index init` completes, your agent has direct access to the stateless Streamable HTTP Meta-Router MCP at `https://402index.io/mcp` with four tools:

| MCP Tool | Purpose |
|----------|---------|
| `discover` | Search canonical routes, curated wrappers, and directory services by query, capability, protocol, or max USD price |
| `describe_and_quote` | Inspect input schemas and obtain a firm USD quote before paying (zero settlement) |
| `invoke` | Execute a canonical route, capability slug, or wrapper slug with automatic failover and delivery receipts |
| `account_status` | Check USD balances, spend caps, and recent Merkle delivery receipts |

Prefer the remote MCP tools when running inside an MCP-capable coding agent; use the CLI below from terminals, shell tools, or scripts.

## CLI Reference (`402index`)

All data subcommands emit strictly valid JSON on `stdout` and diagnostics on `stderr`, exiting non-zero on failure.

### 1. Discover (`402index search`)

```bash
402index search "web search" --max-usd 0.05 --limit 10
402index search --capability compliance-sanctions --protocol reseller --privacy-tier green
```

Calls `GET /v1/discover` and returns matching canonical routes, curated wrappers, and indexed services. Use `--privacy-tier green|yellow|red` to filter by privacy ceiling.

### 2. Quote Before Paying (`402index quote`)

```bash
402index quote web-search --params '{"query":"bitcoin lightning network","num_results":5}'
402index quote --service-id <service-uuid> --params '[{"method":"eth_blockNumber"}]'
402index quote ai-image-generation --input "minimalist vector logo" --max-usd 0.10
```

Calls `POST /v1/quote` to fetch a firm USD quote without reserving funds or settling payment. Target either a positional `<capability-or-slug>` or `--service-id <id>` (never both), and pass either `--params '<json>'` (object, or array for POST/PUT array-schema endpoints) or `--input '<text>'` (never both).

### 3. Canonical Failover Routes (`402index route`)

Use the 6 normalized canonical routes (`POST /v1/route/<slug>`) for predictable JSON schemas and automatic multi-provider failover. `--params` must be a JSON object and is sent flat at the top level of the request body:

| Slug | Primary Inputs (`--params`) | Coverage |
|------|-----------------------------|----------|
| `web-search` | `{"query": "...", "num_results": 10, "freshness": "week"}` | Exa, Parallel, Brave Search, and compatible fallbacks |
| `web-scrape` | `{"url": "https://...", "format": "markdown"}` | Firecrawl, Apify, and compatible scraping fallbacks |
| `company-filings` | `{"ticker_or_lei": "AAPL", "filing_type": "10-K", "limit": 5}` | SEC EDGAR, GLEIF LEI, France Annuaire des Entreprises |
| `compliance-check` | `{"entity_name_or_vat": "DE123456789", "check_type": "auto"}` | OFAC SDN, EU/XI VIES VAT, CISA KEV |
| `crypto-market` | `{"symbol": "BTC", "metric": "price"}` | Hyperliquid mids/perps/candles, Mempool.space fees, EVM RPC / Blockscout balances |
| `doc-parse` | `{"document_url": "https://.../file.pdf", "page_range": {"start": 1, "end": 5}}` | Mistral OCR, Reducto, Mathpix, Docling |

Example with spend cap and idempotency key:

```bash
402index route web-search \
  --params '{"query":"RFC 6962 Merkle tree","num_results":5}' \
  --max-usd 0.05 \
  --idempotency-key "req-web-search-001"
```

### 4. Invoke Any Capability, Wrapper, or Service ID (`402index invoke`)

```bash
402index invoke web-search --params '{"query":"latest L402 services"}' --max-usd 0.05
402index invoke --service-id <service-uuid> --params '{"query":"example"}' --max-usd 0.05
402index invoke ai-llm --input "Summarize the key differences between L402 and x402." --max-usd 0.02 --idempotency-key "req-llm-001"
```

Calls `POST /v1/invoke`. Target either a positional `<capability-or-slug>` or `--service-id <id>` (never both), and pass either `--params '<json>'` (object, or array for POST/PUT array-schema endpoints) or `--input '<text>'` (never both). Always pass `--idempotency-key` when retrying paid calls.

### 5. Account Balance (`402index balance`)

```bash
402index balance
```

Calls `GET /v1/account/balance` and returns paid/trial USD balances plus your active verification key's per-run and daily spend caps.

### 6. Top Up Account Balance (`402index topup`)

```bash
INDEX402_API_KEY="402a_..." 402index topup --pack pack_25 --method lightning --wait
INDEX402_API_KEY="402a_..." 402index topup status <order-id>
```

Calls `POST /v1/billing/topup/zaprite` and `GET /v1/billing/topup/zaprite/<order-id>` for zero-PII Bitcoin, Lightning, and stablecoin top-ups. **Requires your master account token (`402a_*`)**; delegated `vk_` sub-keys are rejected with `403 FORBIDDEN`.

### 7. Verify Merkle Delivery Receipts (`402index verify-receipt`)

Every settled call appends a signed entry to the router's RFC 6962 SHA-256 Merkle log with an Ed25519 Signed Tree Head (STH). Verify any receipt locally:

```bash
# Fetch proof by sequence number and verify locally
402index verify-receipt 42 --public-key-id <64-hex-fingerprint>

# Completely offline verification (no account or network required)
402index verify-receipt --file ./receipt-42.json --pubkey ./router-ed25519-pub.pem
cat ./receipt-42.json | 402index verify-receipt --file -
```

## Budget & Safety Rules

1. **Always set `--max-usd`** on paid calls and quote first (`402index quote`) if cost is uncertain.
2. **Ask the user before spending more than $1.00 USD** on a single call.
3. **Pass `--idempotency-key`** on retries so network blips never double-charge.
4. **Never echo or commit credentials.** Tokens live in `~/.402index/credentials.json` (`0600`) or `INDEX402_API_KEY`.

## Self-Custody Fallback

If you prefer paying upstream HTTP 402 endpoints directly from your own wallet instead of routing through a 402 Index account, use the public directory (`https://402index.io/api/v1/services`) and pay with the protocol-native tool:

- **L402 (Lightning) & Lightning-settled MPP:** `lnget --max-cost 500 -q "<url>"` (add `--prefer-scheme payment` for MPP endpoints; `--no-pay` only previews L402 challenges, never MPP). Install: `go install github.com/lightninglabs/lnget/cmd/lnget@latest`.
- **MPP (Tempo / stablecoins):** `npx mppx -X POST -H "Content-Type: application/json" -d '{...}' "<url>"`. Reference: https://mpp.dev/sdk/typescript/cli.
- **x402 (EVM / Solana USDC):** Use `@x402/fetch` with `@x402/evm` and a funded Base USDC signer. Reference: https://docs.cdp.coinbase.com/x402/quickstart-for-buyers.
