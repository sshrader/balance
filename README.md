# Balance

Multi-wallet Solana portfolio dashboard.

- Add wallets by pasting an address, bulk-importing a list, or pressing **Connect Phantom** (one Phantom account at a time; switch accounts in Phantom and press it again to add more).
- Live SOL candlestick chart (10 second ticks) with a **My portfolio** mode that rebuilds your real SOL, USDC and USDT balances from transaction history, summed across wallets.
- **Markets** view: fear and greed, dominance, a market-cap heatmap and top movers. **News** view: headlines from CoinDesk, Cointelegraph and Decrypt. A ticker bar sits under the header. The server fetches these once and caches them, so free API limits are not an issue.
- Optional username and short password so your wallet list is saved and loads on any device. Without an account the list stays in that browser only.
- Wallet addresses are public. The app never asks for, or touches, private keys or seed phrases, and never signs anything.

## Deploy on Railway

1. **New Project, Deploy from GitHub repo**, pick `sshrader/balance`.
2. In the same project press **New, Database, Add PostgreSQL**.
3. Open the app service, **Variables**, and add:

| Variable | Value | Required |
| --- | --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (change `Postgres` if you renamed the database service) | yes |
| `SESSION_SECRET` | a random string of 32+ characters, for example the output of `openssl rand -hex 32` | yes |
| `NODE_ENV` | `production` (makes the login cookie HTTPS-only) | yes |
| `SOLANA_RPC_URL` | your RPC URL from Helius, QuickNode or Alchemy | recommended |
| `RPC_CONCURRENCY` / `RPC_BATCH` | how many requests run at once (default 3) and how many transactions go in one request (default 10). Lower them if your RPC plan rate limits you | optional |
| `COINGECKO_API_KEY` | a free CoinGecko Demo API key, for steadier market data | optional |

`railway.json` in this repo sets the start command and the `/health` check automatically. `PORT` is set by Railway. Tables are created automatically on first start.

4. **Settings, Networking, Generate Domain** to get your public URL.

Without `SOLANA_RPC_URL` the app uses the free public Solana endpoint, which is rate limited and makes the portfolio history load slowly. The RPC key stays on the server: the browser only talks to `/api/rpc`, which forwards four read-only calls (`getBalance`, `getTokenAccountsByOwner`, `getSignaturesForAddress`, `getTransaction`).

## Run locally

```
npm install
export DATABASE_URL=postgres://user:pass@localhost:5432/balance
export SESSION_SECRET=$(openssl rand -hex 32)
npm start
```

## Notes

- Passwords are hashed with scrypt. Logins are rate limited per username and per IP. Short passwords (4+ characters) are allowed on purpose, so use one you do not reuse elsewhere.
- Up to 25 wallets per list.
- Portfolio history needs a signed-in account and only works for wallets in that account's saved list, so strangers cannot spend your RPC credits.
- Portfolio history is built on the server: each transaction is fetched once and stored in Postgres (`tx_cache` table), so after the first build it loads instantly on every device. It covers about 11 months or 2,000 transactions per wallet. It counts SOL, wrapped SOL, USDC and USDT. Staked SOL and other tokens are not included, so swapping into them shows as a drop.
- Market data comes from CoinGecko and alternative.me, news from public RSS feeds (headlines and links only).
- Chart library: [Lightweight Charts](https://github.com/tradingview/lightweight-charts) 4.1.3 (Apache-2.0), vendored in `public/vendor/`.
