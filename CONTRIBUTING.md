# Contributing to QuotaVane (`qvane`)

Thank you for contributing to QuotaVane! Every change must preserve QuotaVane's core safety and zero-dependency guarantees.

## Non-Negotiable Invariants

1. **Zero Runtime Dependencies** — Keep `dependencies` absent from `package.json`. Use Node.js `>= 22` built-ins only.
2. **Strictly Read-Only & Zero-Ban** — Never call chat/completion endpoints or `/v0/management/usage-queue`, never scrape browser cookies, never auto-poll in the background, and never inject quota data into LLM prompts/context.
3. **Privacy & Secret Safety** — Never accept secrets on CLI flags, never print secrets or raw emails by default, and keep config/cache files `0600`.
4. **Hardened Mini-PWA** — Keep `src/serve/pwa.ts` strictly `< 15 KB` raw with zero Service Worker and zero external CDNs or fonts.

## Local Development

```bash
npm install
npm run build && npm test
```

## Pull Request Checklist

- Keep changes small, focused, and strictly typed (`tsc` with zero errors).
- Add or update regression tests under `tests/` covering every bug fix or behavior change.
- Run `npm run build && npm test` and verify 100% pass before opening a PR.
- Never include `.env`, API keys, management tokens, or real unmasked emails in commits or PR descriptions.
