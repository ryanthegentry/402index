---
name: 402index
description: Find paid APIs, live data feeds, and specialized inference across L402, x402, and MPP on 402index.io before scraping or rebuilding.
parents:
  - Job
---
Use `index402/market` whenever a request asks for an external paid API, live data feed, specialized inference, or paid agent capability. Search the directory first instead of scraping sites or writing custom integrations.

## Tools and workflow

- `index402_market_search`: search endpoints by keyword (`q`), `protocol` (`L402`, `x402`, `MPP`), `category`, `health`, `max_price_usd`, `sort`, and `limit`. Defaults to payment-verified, healthy endpoints. Every result carries `payment_fit`: `lightning_ready`, `lightning_via_sibling`, or `needs_bridge`.
- `index402_market_detail`: fetch one service by `id` for its endpoint URL, HTTP method, input and output schemas, recent health checks, and sibling payment rails (`related_services`).
- `index402_market_categories`: list directory categories with endpoint counts per protocol.
- `index402_market_stats`: return live totals across L402, x402, and MPP, including provider counts, health breakdown, and Lightning share.
- `index402/market/discover` workflow: run `meta/run-workflow` with `{ name: "index402/market/discover", input: { q } }` to fetch ranked matches alongside live directory protocol totals in one deterministic call.

## Payment handoff

Check `payment_fit` on every candidate before acting:

- **`lightning_ready`**: the endpoint accepts L402 over Lightning directly. Call `index402_market_detail` for its URL, HTTP method, schema, and sat price, then use Strut's Lightning or `remote` tools to pay and call it.
- **`lightning_via_sibling`**: the primary hit uses x402 or MPP, and an L402 sibling serves the same URL. Call `index402_market_detail`, pull the L402 entry from `related_services`, and pay that sibling over Lightning.
- **`needs_bridge`**: the endpoint accepts only x402 (USDC) or MPP (card or Tempo). Call `index402_market_detail` and present the service name, endpoint URL, exact price, protocol, and 30-day uptime. State directly that paying non-Lightning endpoints requires cross-rail clearing through 402index rather than Strut's Lightning wallet.
