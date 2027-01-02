# 402index CLI

Zero-dependency Node.js (`>= 20`) CLI for [402 Index](https://402index.io) — authenticate once, wire remote MCP (`https://402index.io/mcp`) + `SKILL.md` into your coding agents, discover/quote/route/invoke paid APIs across L402, x402, MPP, and managed canonical routes, and verify Ed25519 Merkle delivery receipts offline.

## Quick Start

```bash
npx 402index init
```

Or provision headlessly with an existing API key:

```bash
npx 402index init --api-key "$INDEX402_API_KEY" --client claude --yes
```

Supported `--client` targets: `claude`, `cursor`, `codex`, `hermes`, `opencode`, `openclaw`, `all`.

## Commands

- `402index init [--client <name|all>] [--yes] [--api-key <token>] [--invite <code>] [--no-browser] [--base-url <url>]`
- `402index search [<query>] [--capability <slug>] [--protocol l402|x402|mpp|reseller] [--privacy-tier green|yellow|red] [--max-usd <n>] [--limit <n>]`
- `402index quote (<capability-or-slug> | --service-id <id>) [--params '<json>' | --input '<text>'] [--max-usd <n>]`
- `402index route <canonical-slug> --params '<json>' [--max-usd <n>] [--idempotency-key <key>]` (`web-search`, `web-scrape`, `company-filings`, `compliance-check`, `crypto-market`, `doc-parse`)
- `402index invoke (<capability-or-slug> | --service-id <id>) [--params '<json>' | --input '<text>'] [--max-usd <n>] [--idempotency-key <key>]`
- `402index balance`
- `402index topup [--pack <pack_id> | --usd <int>] [--method lightning|bitcoin] [--wait] [--timeout <sec>] [--idempotency-key <key>]` (requires master account token `402a_*`, e.g. `INDEX402_API_KEY="402a_..."`)
- `402index topup status <order-id>` (requires master account token `402a_*`)
- `402index verify-receipt [<seq> | --file <path|->] [--public-key-id <hex64>] [--pubkey <pem-path>]`

## Security

- Credentials are stored only under `~/.402index/credentials.json` (`0700` directory, `0600` file, symlink-rejected, atomic write).
- Client config merges write only to user-home global configs (`0600` with `0600` `.402index.bak` backups), never to project-local directories.
- All requests enforce HTTPS (except loopback HTTP for local development) with `redirect: 'error'` and Bearer secret redaction.

## License

MIT
