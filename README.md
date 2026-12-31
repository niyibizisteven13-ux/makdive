# Makdive

Marking, made visible. Lecturers add an exam, its marking scheme and the students' scripts. Makdive marks each answer against each point of the scheme, then returns the original pages with ticks, crosses and comments beside every answer. The lecturer checks and approves.

Makdive is one small server and one web app. It shares nothing with any other product.

## What is in it

| Part | Where |
|---|---|
| Public site, privacy and terms | `server/routes/makdiveSite.ts` |
| Sign-in (email code, Google, passkeys) | `server/routes/authRoutes.ts`, `server/controllers`, `server/auth` |
| Exams: scheme, scripts, marking, review, release, export | `server/services/exams`, `server/routes/examRoutes.ts` |
| Handwriting recognition | `server/services/documents` |
| Student records: marks, grade, original and marked paper, PDFs | `server/services/records`, `server/routes/recordRoutes.ts` |
| Notebooks with cited search | `server/services/notebooks` |
| Connector for Claude and ChatGPT (MCP, OAuth 2.1) | `server/services/mcp`, `server/routes/mcpRoutes.ts` |
| Web app (dashboard, new exam, review, notebooks, connect) | `src/` |

Exams are deleted 30 days after their last change. Student records (saved when marks are approved) and notebooks are kept five years after their last change, or until the lecturer deletes them (see the privacy page, which must stay true to the code).

## Run it

Needs Node 22 and PostgreSQL.

```bash
cp .env.example .env        # fill in the secrets, ANTHROPIC_API_KEY and DATABASE_URL
npm install
npx prisma migrate deploy
npm run dev                 # server on :3000
npm run dev:web             # web app on :5173, proxied to the server
```

## Test and build

```bash
npm test                    # unit and route tests
npm run lint                # type check
npm run build               # dist/web (app) and dist/server.js
npm start
```

## Deploy

Run `node dist/server.js` under a process manager with the environment from `.env.example`, behind a reverse proxy that terminates HTTPS and forwards everything (including `/.well-known/*`, `/oauth/*`, `/mcp`, `/u/*`, `/n/*`, `/live/*`) to the server.

## The connector

Set `MCP_CONNECTOR_ENABLED=on` and `APP_BASE_URL` (or `MCP_PUBLIC_URL`) to the public address. In Claude or ChatGPT, add a custom connector at `<address>/mcp`, sign in, and choose Allow. See `docs/MAKDIVE_CONNECTOR.md`.

## Design

`design/makdive` holds the visual reference and the logo files (`design/makdive/icons`).

## Rules this repository keeps

- No real student data and no secrets in the repository.
- A test fails if any file mentions another product (`tests/standalone.test.ts`).
- No accuracy figure or customer number is shown until it has been measured.
