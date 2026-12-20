# My Bag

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


## Coin launcher (`/admin`)

An admin-only page that launches a coin on **Raydium LaunchLab** from your own Phantom wallet. It is adapted from TrumpPad (`sshrader/trumppad`), LaunchLab only.

- Your wallet approves every transaction in the browser. The server never holds a key and never signs.
- Every `/api/admin/*` call needs `ADMIN_TOKEN`. The page itself is public but does nothing without the token. Twenty wrong tries from one address lock it for an hour.
- The browser builds the launch with the Raydium SDK, checks it (`launchpad/src/guard.js`: only this coin, and no more SOL than the first buy), dry-runs it, then asks the wallet to approve.
- Each coin's image and metadata are stored in Postgres and served from `/images/<id>.png` and `/metadata/<id>.json`, which is the link that goes on the chain. `PUBLIC_URL` must be your site's real https address.
- After a launch the server reads the transaction from the chain and lists the coin only if it really is a LaunchLab launch of that coin on this platform.

| Name | Meaning |
|---|---|
| `ADMIN_TOKEN` | Required. The password for `/admin`. 32 or more random characters. Without it the launcher is off. |
| `PUBLIC_URL` | Required. Your site's full https address, for example `https://your-app.up.railway.app`. |
| `CLUSTER` | `mainnet`, anything else is devnet. Leave it unset until a devnet launch has worked. |
| `DEVNET_RPC_URL` | A private devnet RPC. The public one limits sending and can refuse launches. |
| `SOLANA_RPC_URL` | Used for mainnet launches (already set for the dashboard). |
| `PLATFORM_ID` | Optional. Your own LaunchLab platform account. Without it launches use Raydium's platform. |

The browser code is bundled by `npm run build` (it also runs after `npm install`) into `dist/launch.js` and loaded only on `/admin`.

On the page:
- **After launch** opens the new coin on GMGN or Padre in a new tab (mainnet only; allow pop-ups). Your choice is remembered.
- **Fees** shows your LaunchLab creator fees and claims them with one approval. When `PLATFORM_ID` is set it also shows the platform fees and claims them (only the platform's wallet can).
- **Create your platform** appears while `PLATFORM_ID` is not set. Press it once per network, with the wallet that should earn the platform fee, then set `PLATFORM_ID` to the address it shows and redeploy.

Status: **not yet run against a live network.** Test on devnet first: connect Phantom set to devnet, press "Get 1 devnet SOL", launch with a first buy of 0, and check the coin on Solana Explorer before switching `CLUSTER` to `mainnet`.
