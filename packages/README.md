# `index402/market` — Strut Package for 402 Index

Zero-config Strut package giving Jamie and Strut workflows live search over 106,000+ paid HTTP 402 endpoints across **L402** (Lightning), **x402** (USDC), and **MPP** (Tempo/Stripe) on [402index.io](https://402index.io).

## Install in Stadeum / Strut

Paste into Stadeum's **Packages** screen (or `POST /packages/install`):

```text
git+https://github.com/ryanthegentry/402index@master#packages/strut
```

Zero required secrets. Every outbound call stays pinned to `https://402index.io/api/v1/*`.

## What's Inside ([`packages/strut/`](./strut/))

- **4 agent steps** (granted automatically to `job.tools`):
  - `index402/market/search` — search verified paid APIs by query, protocol (`L402`, `x402`, `MPP`), category, max USD price, and health, tagging each hit as `lightning_ready`, `lightning_via_sibling`, or `needs_bridge`.
  - `index402/market/detail` — inspect endpoint URL, HTTP method, pricing, uptime history, input/output schemas, `l402_format`, and sibling payment rails.
  - `index402/market/categories` — browse categories and endpoint counts.
  - `index402/market/stats` — live directory totals and Lightning vs. cross-rail share.
- **1 clickable workflow (`index402/market/discover`)** — deterministic, zero-token workflow running `search` and `stats` in parallel.
- **1 Concept page (`concepts/402index.md`)** — parented under `Job`, teaching Jamie when to search `402index.io`, how to inspect L402 endpoints, and how to flag non-Lightning services.

*(This README lives one level above `packages/strut/` because Strut's package validator strictly forbids non-manifest files inside a package root.)*
