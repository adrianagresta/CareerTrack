# CareerTrack

CareerTrack is a local-first job application tracker built with React, TypeScript,
Express, SQLite, and IndexedDB. It supports application and interview management,
status dashboards, offline editing, synchronization, account access controls,
resume storage, job-page PDF capture, and job-detail parsing.

## Features

- Application pipeline with status counts, search, filters, card and table views,
  bulk updates/deletion, and editable application details.
- Interview scheduling and notes associated with applications.
- Account authentication with seven-day session cookies.
- Application ownership and access grants between users; administrators can
  manage users and access.
- Local IndexedDB storage for offline use and background synchronization with
  the Express/SQLite backend.
- Puppeteer-based PDF capture for public HTTP(S) job pages.
- Job-page parsing through a local LM Studio OpenAI-compatible API.
- Resume file/name storage in browser local storage.

## Technology

| Area | Technologies |
| --- | --- |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS 4, Framer Motion, Lucide React |
| Local client storage | IndexedDB via `idb`; resume data in local storage |
| Backend | Node.js, Express |
| Server database | SQLite via `better-sqlite3` |
| Browser/PDF tools | Puppeteer |
| Job parsing | LM Studio OpenAI-compatible chat completions API |

## Prerequisites

- Node.js 18 or newer
- npm
- Chromium support required by Puppeteer
- Optional: LM Studio with a compatible model loaded for job-detail parsing

The job parser is currently configured for:

- Base URL: `http://127.0.0.1:1234/v1/chat/completions`
- Model: `qwen/qwen3.5-9b`

PDF capture and application parsing reject private, loopback, link-local,
reserved, and other non-public target addresses.

## Setup and development

1. Install dependencies:

   ```bash
   npm install
   ```

2. Start the development server:

   ```bash
   npm run dev
   ```

   The Express server starts on `http://0.0.0.0:3000` and runs Vite middleware
   in development mode. Open `http://localhost:3000`.

3. If job-detail parsing is needed, start LM Studio and load
   `qwen2.5-coder-7b-instruct`, with its local API server listening on port
   1234. The model name and endpoint are currently fixed in `server.ts`.

No environment file is required for the default local setup. `NODE_ENV=production`
uses the production Express static-server path instead of Vite middleware.

## First login

On first startup, if no user with login `appadmin` exists, the server creates:

- Login: `appadmin`
- Password: `Password123`

Change this default password immediately for any persistent or shared
installation through the Settings page. The existing database and account data
are in `career_track.db`.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run the Express/Vite development server |
| `npm run lint` | Run the root TypeScript check (`tsc --noEmit`) |
| `npm run build` | Build the frontend to `dist/` |
| `npm run build:server` | Compile `server.ts` to `dist/server.js` |
| `npm run preview` | Preview the Vite frontend build |
| `npm start` | Run `dist/server.js` with Node.js |

For a production build, run `npm run build` and `npm run build:server`, then
set `NODE_ENV=production` and run `npm start`. Because the compiled server and
frontend currently share `dist/`, verify the static asset layout if the
production server returns only API responses or blank pages.

## Data and synchronization

- `career_track.db` is the SQLite database opened relative to the process working
  directory.
- Applications, interviews, users, sessions, access grants, and sync metadata
  are maintained in SQLite.
- Browser changes are stored in IndexedDB and synchronized through `/api/sync`,
  push/pull, and snapshot endpoints.
- The UI performs background synchronization and also exposes manual sync,
  push-all, and pull-all operations.
- Offline changes remain in the browser until synchronization succeeds.
- SQLite and IndexedDB should be backed up or migrated carefully; application
  startup includes migrations for older database layouts.

The repository also contains database backup files and log output such as
`career_track.db.bak*` and `error.log`. These are runtime/local artifacts and
should not be treated as the source of application code.

## API overview

The Express server exposes authentication and account routes, access/user
management, application and interview CRUD, synchronization, PDF capture, and
job parsing. Key route groups include:

- `/api/auth/*` - login, session, and logout
- `/api/account` - account updates
- `/api/access/*` - access grants and accessible owners
- `/api/users/*` - user administration
- `/api/applications/*` - application CRUD, push/pull, and snapshots
- `/api/interviews/*` - interview CRUD
- `/api/sync` - incremental synchronization
- `/api/fetch-pdf` - public job-page PDF capture
- `/api/parse-job` - LM Studio-backed job parsing

## Security and deployment notes

- This project is designed for a trusted local/network environment. The default
  Express listen address is `0.0.0.0:3000`, not a production internet deployment.
- Authentication sessions are cookie-based and expire after seven days.
- Passwords are stored using scrypt.
- Change the default `appadmin` password and restrict network exposure before
  sharing the application on an untrusted network.
- Job-page fetching includes SSRF-oriented public-address checks, but the
  application does not by itself provide HTTPS termination, reverse-proxy
  hardening, or multi-host deployment configuration.
