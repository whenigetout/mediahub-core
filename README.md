# MediaHub

MediaHub is a local-first media library app. It scans folders on your own machine, builds a
searchable index in SQLite, and serves a web UI where you can search, filter, and play the
actual video files from disk.

Nothing is uploaded anywhere: the API, the database, and video streaming all run on your
computer. There is no account, no cloud service, and no telemetry.

## What it does

- **Scans local folders** and indexes video files (`.mp4`, `.mkv`, `.avi`, `.wmv`, `.mov`, `.m4v`, `.ts`, `.webm`).
- **Reads sidecar metadata**: `.nfo` files (title, plot, year, runtime, studio, tags, actors) and artwork sitting next to the video (`<name>.jpg`, `poster.*`, `folder.*`, `cover.*`, or the first image in the folder).
- **Detects product codes** such as `ABP-123` from the NFO, filename, or folder name, then enriches the item from code-keyed metadata already in the database.
- **Searches and refines**: relevance-ranked text search plus filters (actress, studio, code, tags, excluded tags, year range, metadata status), five sort orders, and pagination.
- **Saves search presets** so a whole filter set can be restored with one click.
- **Answers natural-language queries** like "nursing themed with Mio after 2022 without comedy" using a local Ollama model when configured, or a built-in heuristic parser when it is not.
- **Streams video in the browser** with HTTP range requests, so seeking works, plus thumbnail endpoints for the result cards.
- **Fixes metadata from a dedicated editor**: filter by what is missing, edit any field, fetch metadata from JAV sources by the inferred product code, and merge actress, tag, or studio spellings across the whole library.
- **Downloads missing artwork** from whichever source has a cover and saves it beside the video, with every write opt-in and every overwrite confirmed.
- **Paces every request to the metadata sites**: one request at a time per source, a configurable gap, an automatic pause when a site answers 429/403, and a temporary fast mode that warns first.
- **Keeps non-JAV files out of the way**: mark them once and they disappear from search, suggestions, merging, and fetches without being deleted.

## Quick start (one click)

On Windows, double-click:

```
start-mediahub.bat
```

That single file:

1. Checks that Node.js 20.9+ and npm are available.
2. Runs `npm install` in `backend/` and `frontend/` when `node_modules` is missing (first run only; it can take a few minutes).
3. Starts the API on <http://localhost:4000> in a minimized window named *MediaHub Backend*.
4. Starts the web UI on <http://localhost:3000> in a minimized window named *MediaHub Frontend*.
5. Waits until both answer, then opens the app in your default browser.

It is safe to run repeatedly: if something is already answering on those ports, the launcher
reuses it instead of starting a second copy. To inspect your setup without installing or
starting anything, run `start-mediahub.bat --dry-run`.

To stop MediaHub, close the two windows named *MediaHub Backend* and *MediaHub Frontend*.

## First run: scan your library

1. Open <http://localhost:3000>.
2. In **Library Roots**, paste one absolute folder path per line:

   ```
   E:\Media\Library
   F:\Archive\Series
   ```

3. Press **Scan Library**. A progress bar shows files processed and the path currently being read; the rest of the UI stays usable during the scan.
4. When the scan finishes, the sidebar lists the saved roots, the last-scan summary, and any roots that were skipped (bad path, no permission, or not a folder).
5. Search, refine with the filters, save a preset, or try **Ask Naturally**.
6. Click a result card to play it in the player panel on the right.

Scans never modify your media files. They only read file names, sizes, timestamps, and NFO/artwork.

## Metadata editor

Open **Metadata Editor** in the top navigation (or <http://localhost:3000/metadata>). It is the
place to fix the files a scan could not fully identify, and to clean up names that drifted apart
over time.

The page has three tabs:

| Tab | What it is for |
| --- | --- |
| Browse and edit | Counts at the top double as filters: press *Missing Artwork*, *Missing Code*, *Likely not JAV* or any other count to jump straight to those files. Filter by any combination of missing fields, tick rows, and act on the selection in one click. The page shows 25 rows by default; the *Per page* box switches to 50, 100 or 200, and the choice is remembered. |
| Duplicates and merge | Group values that describe the same thing and rename them across the whole library in one action. |
| Fetch missing | Guess a product code from the file name or title, look it up on the JAV sites, review the result, then apply it — a slice of the library or every matching file. |

### The counts section

| Count | What it means |
| --- | --- |
| Missing Artwork | Files with no image beside them. The line under the number shows how many of those are fixable right now because the code is already known. |
| Missing Code | Files with no product code, so nothing can be looked up for them. |
| Likely not JAV | Files with no code at all. This is the list to work through when you want to separate your JAV library from everything else. |
| Marked not JAV | Files you have already marked. They are hidden from search, suggestions, merging, and every fetch. Pressing the count shows them so you can undo the marking. |

Every count is clickable and opens **Browse and edit** filtered to exactly that set.

### Codes first, everything else second

A file is treated as a JAV video when it has a product code — either stored, or readable from its
title or file name. That rule drives the whole editor:

- Codes are extracted from the NFO, file name, folder name, and title. Each suggestion carries a
  confidence score and a reason such as *"matches a code already in your database"* or *"found at
  the start of the file name"*. In the editor they appear as one-click chips above the code field,
  and a `*` marks a code your database already knows.
- **Extract codes** in the browse tab writes those suggestions onto the selected files in one go.
  It only writes onto files that have **no code in their metadata already** - a row that has a code
  is never touched, even when the file name suggests a different one. The button says so, the
  confirmation repeats it, and the result reports the split ("3 already had a code, 2 had no
  readable code"). It needs no network, and files without a readable code are skipped.
- The other two selection buttons are **Fetch all missing metadata** (look the code up and fill
  every empty field, artwork included) and **Fetch artwork** (download covers only). Both work on
  just the ticked rows and leave values that already exist alone unless overwrite is on.
- Lookups only run for files that have a code or a convincing guess. A file with no code and no
  guess is reported as `no-code` instead of being searched for, so nothing is ever matched against
  an unrelated movie.

### Artwork

Artwork is the fastest win in the editor, and it is deliberately separate from the text fields:

- **Fetch artwork** (in the editor, on a selection in the browse tab, or *Artwork only* in the fetch
  tab) downloads the cover and saves it next to the video as `<file name>.jpg`, exactly where a scan
  looks for artwork. The file on disk is the durable part, so a later rescan rediscovers it.
- On a browse selection, *Fetch artwork* runs in the background over the ticked rows and reports
  each outcome. By default it only touches files that have no artwork yet, and says how many were
  skipped because they already have one. Tick *Replace existing artwork and fields* to refetch those
  too.
- The cover comes from whichever source actually has one. r18.dev has the best titles and romanised
  cast but often no cover, while JavDB and JavBus always carry one, so the editor pulls the image
  from them even when the text fields came from r18.dev.
- Existing artwork is never replaced unless you switch on *Overwrite*. Without it, the run reports
  "This file already has artwork" for each file it skipped instead of quietly replacing files.
- Downloads are capped at 8 MB, must really be an image, and time out after `METADATA_TIMEOUT_MS`.
  A throttled site that answers with an HTML error page is rejected rather than saved as a ".jpg".

### Fixing a lot at once, safely

There are two ways to fix a lot at once, and both run in the background with progress and a cancel
button:

- From **Browse and edit**, tick rows and use the selection toolbar. *Fetch all missing metadata*
  fills every empty field (artwork included) for exactly those rows, *Fetch artwork* downloads
  covers only, and *Extract codes* writes the code already readable from the file name. The page
  stays usable while the job runs, and each row's outcome is listed as *saved*, *skipped*,
  *already has it*, *no code*, *not found* or *failed*.
- From **Fetch missing**, run over a slice (20 files by default) or **everything** that matches,
  review the proposals, then apply what looks right.

On a browse selection, existing values are kept unless *Replace existing artwork and fields* is
ticked. The confirmation dialog spells out how many selected rows already have artwork, and how many
have a stored code versus a code guess. Both jobs also state how long they will take at the current
pace, before and while they run, because the safe pace is genuinely slow: a 200-file artwork run is
measured in tens of minutes, not seconds.

In the fetch tab, before anything is written you choose what may be touched:

- *Artwork only*, *Code only*, or any set of individual fields.
- *Overwrite* stays off by default, so only empty fields are filled. Each row in the results list
  says what it *already has*, and the confirmation dialog repeats it as a list, for example
  "Title on 3 files" — that is the warning before anything is replaced.
- Tick the results you want and press *Apply N selected*, or apply all of them.

### Marking videos that are not JAV

If a file does not belong in a JAV library, mark it instead of deleting it:

- *Mark as not JAV* in the editor, or the bulk action on a selection. The row, its metadata, and its
  history stay in the database.
- Marked files disappear from search, type-ahead suggestions, natural-language search, duplicate
  merging, and every fetch. They are still visible when you ask for them: the *Not JAV videos*
  filter in the browse tab, or `includeExcluded=1` on the search API.
- The mark survives rescans, because the scanner never writes the flag.
- The **Likely not JAV** count is the practical way to build that list: filter to it, select the rows
  you agree about, and mark them in one action.

### Fetching metadata

A fetch is always two steps. Looking a code up never writes anything; the values only reach the
database when you press **Apply** or **Save**. In the editor, the configured sources are queried and
the answers are shown side by side, because they differ in useful ways:

| Source | Strengths | Notes |
| --- | --- | --- |
| `r18dev` | English titles and romanised actress names, which match how most rows are already stored | Sometimes behind bot protection; can answer 403 or 429. Reported as an error, never fatal. |
| `javdb` | English tags, maker, release date, duration, female cast | The site switches language by region, so titles and names may come back in Japanese. |
| `javbus` | Direct per-code pages with cast, genres, studio, runtime | Genres are in Chinese and the tag list is longer. |
| `jav321` | A DMM mirror: cast, genres, studio, runtime, release date, and a cover image from DMM's CDN | Values are Japanese. One search request returns the whole detail page. |

Because the sources disagree, **Apply** writes only the fields that are currently empty unless you
switch on *Overwrite*, and each proposal can be expanded to change the source or edit the values
first. That matters most for actress names: r18.dev returns them as `Saeko Matsushita`, while
JavDB and JavBus return `松下紗栄子`.

Codes are inferred from the NFO, file name, folder name, and title. Each guess carries a confidence
score, and a guess that matches a code already in your database ranks far above one that only looks
like a code. Files with no code anywhere (many amateur or non-JAV clips) are listed as `no-code`;
type a code into the editor to look those up by hand, or mark them as not JAV so they stop
appearing.

Configuration (all optional, in `backend/.env`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `METADATA_PROVIDERS` | `r18dev,javdb,javbus,jav321` | Which sources to use, in priority order. Drop one to skip it. |
| `METADATA_TIMEOUT_MS` | `12000` | Per-request timeout. |
| `METADATA_USER_AGENT` | a desktop Chrome string | Sent with every lookup. |
| `METADATA_JAVBUS_COOKIE` | `existmag=mag; age=verified; dv=1` | JavBus redirects to an age check without it. |
| `METADATA_JAVDB_COOKIE` | `over18=1; adult=1` | JavDB's age gate. |
| `METADATA_RATE_R18DEV_MS` | `3000` | Gap between requests to r18.dev. |
| `METADATA_RATE_JAVBUS_MS` | `5000` | Gap between requests to JavBus. |
| `METADATA_RATE_JAVDB_MS` | `9000` | Gap between requests to JavDB, which needs two per code. |
| `METADATA_RATE_JAV321_MS` | `5000` | Gap between requests to Jav321. |
| `METADATA_RATE_IMAGE_MS` | `1500` | Gap between cover downloads from the same host. |
| `METADATA_RATE_DEFAULT_MS` | `3000` | Gap for any source without its own setting. |
| `METADATA_COOLDOWN_MS` | `900000` | How long a source is paused after a 403/429/5xx. Doubles if it keeps happening. |
| `METADATA_BOOST_FACTOR` | `4` | Default speed-up for fast mode. |
| `METADATA_BOOST_MAX_MS` | `3600000` | Longest a fast-mode window may last. |
| `METADATA_BATCH_ALL_SOURCES` | `0` | `1` asks every source in batch runs instead of stopping at the first useful one. |

### Staying under the sites' radar

These sites ban an IP for a burst of requests, and a JavDB ban takes a long time to lift, so every
outbound request is paced:

- **One request per source at a time**, with a configurable gap between requests to the same source.
  The defaults are deliberately slow: `r18dev` 3s, `javbus` and `jav321` 5s, `javdb` 9s. JavDB needs
  a search plus a detail page, so one code there costs about 18s. Cover images are paced per host.
- **Batch runs stop at the first source that has what they need** instead of asking every site for
  every file, and artwork runs ask the cover-reliable sources first. A cover is usually one request.
- A source that answers **429, 403 or a 5xx**, or that resets the connection, is **paused**: 15
  minutes by default, doubling each time it happens again without a success in between. While a
  source is paused it is not contacted at all - the other sources are used, and the editor shows
  "paused until HH:MM" beside it. This is what turns a soft throttle into a short pause instead of a
  permanent ban.
- **Fast mode** ("Fetch faster for a while") divides every gap by 2, 4 or 8 for 5-15 minutes and
  then switches itself off. It asks for confirmation first, because it is exactly what gets an IP
  blocked. It never cancels a cooldown a site asked for, and there is a 250 ms floor per request
  even at 8x.

The editor shows the live pace and per-source state at the top, and every batch states how long it
will take ("one code 3s to 31s, 25 files 1 min to 13 min"). The range is honest: the fast end means
the first source had everything, the slow end means every source had to be asked.

Cooldowns live in memory: restarting the backend clears them, which is also the quickest way to
clear one by hand.

Lookups are cached in the `metadata_provider_cache` table for 30 days; **Refresh** in the editor
bypasses the cache for that one code.

### Merging names and tags

The same actress is often stored under several spellings, and the same is true of tags and studios.
**Duplicates and merge** scans the distinct values for a field and proposes groups, each with the
evidence for why they look like one thing and a suggested spelling to keep. Nothing merges until you
press the button, and you can pick a different target spelling, or edit it, first.

Suggestions are deliberately conservative:

- For **actresses** the scan groups identical words in a different order (`Kimijima Mio` vs
  `Mio Kimijima`), names that repeat themselves (`Julia Rocca Julia Rocca`), bracketed aliases,
  contained names (`Mio Kimijima` inside `Mio Kimijima Japan`), and spellings that differ by a
  letter or two on a shared word (`Mio Kimijima` vs `Mio Kimishima`).
- For **tags and studios** only exact word matches are grouped, because near-misses there are
  usually different things: `JUL Series`, `JUQ Series` and `JUX Series` are distinct labels and are
  never merged automatically.

Anything the scan does not suggest can be merged by hand: search the value list, click the spellings
to replace, type or click the spelling to keep, and merge. A merge also renames the corresponding
rows in the legacy code-keyed tables (`actress`, `studio`, `tag`), which is what keeps a later scan
from reintroducing the old spelling; switch that off with the checkbox if you only want the indexed
rows touched.

### What happens to your files

The editor never rewrites your videos and never writes `.nfo` sidecars. It only writes artwork
files, and only when you ask it to (next to the video, as `<file name>.jpg`, or over the artwork it
already replaced). Every metadata change is stored in `backend/mediahub.db`, marked as hand-edited,
and listed in `metadata_change_log`. Because rows carry `edited_fields`, a later **Scan Library**
keeps your values instead of overwriting them with whatever the NFO or the code tables say, while
still updating the fields you never touched.

## Manual setup (development)

To start each side yourself (or if you are on macOS/Linux), use two terminals:

```bash
# terminal 1 - API on http://localhost:4000
cd backend
npm install
npm run dev
```

```bash
# terminal 2 - web UI on http://localhost:3000
cd frontend
npm install
npm run dev
```

| Location | Command | Purpose |
| --- | --- | --- |
| `frontend/` | `npm run build` | Production build of the UI |
| `frontend/` | `npm start` | Serve the built UI |
| `frontend/` | `npm run lint` | ESLint |
| `backend/` | `npx tsc --noEmit` | Type-check the API |

> On Windows PowerShell, `npm` may fail with *"npm.ps1 cannot be loaded because running scripts is disabled on this system"*. Use `npm.cmd` instead, or run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once. The one-click launcher already avoids this.

## Configuration

Everything has a working default; configuration is optional.

### Backend (`backend/.env`)

The backend loads `backend/.env` at startup (real environment variables take precedence over file values). Copy `backend/.env.example` to `backend/.env` to get started.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4000` | Port for the Fastify API. The UI expects 4000 unless you also change the frontend values below. |
| `OLLAMA_SEARCH_MODEL` | *(unset)* | Model used for natural-language search, for example `qwen2.5:3b`. When unset, AI parsing is skipped and the heuristic parser handles those queries. |
| `OLLAMA_SEARCH_URL` | `http://127.0.0.1:11434/api/generate` | Ollama generate endpoint. The availability check derives `/api/tags` from it. |

### Frontend (`frontend/.env.local`)

| Variable | Default | Meaning |
| --- | --- | --- |
| `BACKEND_API_ORIGIN` | `http://localhost:4000` | Where the Next.js server-side proxy forwards JSON requests. |
| `NEXT_PUBLIC_BACKEND_ORIGIN` | `http://localhost:4000` | Base URL the browser uses for `<video>` and `<img>` media URLs. |

### Enabling natural-language search

1. Install [Ollama](https://ollama.com) and pull a small model: `ollama pull qwen2.5:3b`.
2. Make sure `ollama serve` is running.
3. Create `backend/.env` containing `OLLAMA_SEARCH_MODEL=qwen2.5:3b`.
4. Restart the backend. The sidebar status card switches to "AI Search Ready".

Steps 1-4 are optional. Without them, natural-language search still works through the
built-in parser in `backend/src/modules/library/library.nlp.ts`, which understands phrases
such as `with actress NAME`, `studio NAME`, `tag X`, `without Y`, `X themed`, `after 2020`,
and `from 2018 to 2022`.

## Architecture

Two independent Node applications on your machine, sharing one SQLite file:

```
Browser  ─────────────►  Next.js UI  (port 3000)
   │  /api/library/* (JSON, same origin)      │
   │                                          │  server-side fetch
   │                                          ▼
   │                              Fastify API  (port 4000)
   │                                          │
   │  <video>/<img> media requests            ▼
   └──────────────────────────────────►  SQLite: backend/mediahub.db
                                          + your media files on disk
```

**Why two apps?** The API owns the filesystem and the database; the UI only renders. Keeping
the scanning code behind its own process means long directory walks never block the web app,
and the API could serve other clients later.

**Why do JSON calls go through Next.js instead of straight to the API?** The UI feature code
calls same-origin paths like `/api/library/search`. Route handlers in
`frontend/src/app/api/library/**` proxy those to the backend, a small backend-for-frontend
layer. The browser therefore talks to a single origin for JSON and the API needs no CORS
configuration. Media URLs (`/thumbnail`, `/stream`) are used directly in `<img>`/`<video>`
tags, which do not require CORS at all.

**Backend layering** (`backend/src`):

- `server.ts` — loads `.env`, builds the app, listens on the port.
- `app.ts` — creates the Fastify instance, registers the DB plugin and the routes.
- `plugins/db.ts` — opens `mediahub.db`, creates/updates the schema, exposes it as `fastify.db`.
- `routes/index.ts` — mounts every module under the `/api` prefix.
- `modules/<domain>/` — one folder per feature area, each split into:
  - `*.controller.ts` — HTTP routes: query/body parsing, status codes, streaming.
  - `*.service.ts` — orchestration, including the in-memory scan job state machine.
  - `*.repository.ts` — all SQL. Prepared statements, parameterised everywhere.
  - `*.scanner.ts` and `*.nlp.ts` — the two worker pieces: directory walking plus NFO parsing, and natural-language query parsing.
  - `*.types.ts` — shared TypeScript types.

The `metadata` module follows the same shape and adds `metadata.providers.ts` (one function per
external site, each failing independently), `metadata.similarity.ts` (the duplicate-detection
rules), and `metadata.text.ts` (scrape-safe text helpers that never assume a string).

**Frontend layering** (`frontend/src`):

- `app/layout.tsx`, `app/page.tsx` — the App Router shell; the page just renders the feature.
- `app/api/library/**/route.ts` — thin proxy handlers to the backend.
- `features/home/HomePage.tsx` — one client component holding all UI state (query, filters, results, scan job, presets, status), with `useEffect` hooks for debounced search and scan polling.
- `features/home/components/…` — presentational pieces (`SearchBar`, `HomeFeed`, `VideoCard`), each with a small `index.ts` barrel file.
- `features/home/types.ts` — the API response types the UI consumes.

State lives in React component state only; there is no Redux/Zustand/React Query layer, and the
page refetches from the API directly.

## Tech stack

| Area | Choice | Notes |
| --- | --- | --- |
| Runtime | Node.js 20.9+ (developed on 22.x) | Next.js 16 requires 20.9 or newer. |
| Language | TypeScript 5.9 (backend), TypeScript 5 (frontend) | `strict` is enabled in the backend. |
| API framework | Fastify 5.8 + `fastify-plugin` 5 | Logging via Fastify's built-in logger. |
| Dev runner | `ts-node` (`npm run dev`) | The backend is not compiled for production yet; there is no `build`/`start` script. |
| Database | SQLite via `better-sqlite3` 12 | Synchronous, embedded, zero configuration. Raw SQL, no ORM. |
| UI framework | Next.js 16.1 (App Router) + React 19.2 | Server route handlers for the proxy, one client component for the app itself. |
| Styling | Tailwind CSS 4 and PostCSS are installed, but components currently use inline `style` objects | `app/globals.css` holds the base layer; moving to Tailwind classes is a natural next step. |
| Fonts | `next/font` (Geist / Geist Mono) | Loaded in `app/layout.tsx`. |
| Linting | ESLint 9 + `eslint-config-next` | `npm run lint` in `frontend/`. |
| Optional AI | Ollama over HTTP | A JSON-format prompt returns search parameters; otherwise the heuristic fallback runs. |

## Project layout

```
mediahub-core/
├─ start-mediahub.bat          # one-click Windows launcher
├─ backend/
│  ├─ .env.example             # copy to .env to configure
│  ├─ mediahub.db              # SQLite database (index, presets, legacy metadata)
│  ├─ .tmp-library/            # tiny dummy fixtures used to verify scanning
│  └─ src/
│     ├─ server.ts             # entry point
│     ├─ app.ts                # Fastify wiring
│     ├─ config/env.ts         # small .env loader
│     ├─ plugins/db.ts         # SQLite connection + schema
│     ├─ routes/index.ts       # /api route mounting
│     └─ modules/
│        ├─ library/           # scanning, search, presets, streaming, NLP
│        ├─ metadata/          # metadata editor: providers, merging, batch fetch
│        └─ video/             # legacy metadata endpoints
└─ frontend/
   └─ src/
      ├─ app/                  # App Router shell + /api/library proxy routes
      ├─ features/home/        # HomePage and presentational components
      ├─ features/metadata/    # Metadata editor page, tabs, and API client
      └─ features/shared/      # top navigation shared by every page
```

## API reference

Every route is served by the backend under `http://localhost:4000/api`. The frontend proxies
the JSON routes at the same paths, so `http://localhost:3000/api/library/search` works too.
`thumbnail` and `stream` are requested from port 4000 directly.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/library/status` | Backend and AI availability with human-readable messages. |
| `GET` | `/api/library/stats` | `totalItems`, `availableItems`, `missingMetadataItems`. |
| `GET` | `/api/library/roots` | Saved library folders (`id`, `path`). |
| `DELETE` | `/api/library/roots/:id` | Forget a root and mark its items unavailable. |
| `POST` | `/api/library/scan` | Start a scan. Body optional: `{ "roots": ["E:\\Media"] }`. Returns `202` with the job. |
| `GET` | `/api/library/scan/current` | Current or last scan job: status, counts, current path, summary, error. |
| `GET` | `/api/library/search` | Search. Query: `q`, `actress`, `studio`, `code`, `tag`, `includeTags`, `excludeTags`, `metadataStatus`, `yearFrom`, `yearTo`, `sort`, `limit`, `offset`, `includeExcluded`. Videos marked as not JAV are excluded unless `includeExcluded=1`. |
| `GET` | `/api/library/suggestions?q=` | Up to 10 type-ahead suggestions tagged `title`, `code`, `actress`, `tag`, or `studio`. |
| `POST` | `/api/library/natural-search` | Body `{ "input": "..." }` to receive parsed parameters, `aiUsed`, interpretation, warning, and results. |
| `GET` | `/api/library/presets` | Saved search presets. |
| `POST` | `/api/library/presets` | Create or update a preset (`{ name, params }`); the same name overwrites. |
| `DELETE` | `/api/library/presets/:id` | Delete a preset. |
| `GET` | `/api/library/items/:id` | One indexed item with its full metadata. |
| `GET` | `/api/library/items/:id/thumbnail` | Sidecar artwork bytes (`Cache-Control: no-store`). |
| `GET` | `/api/library/items/:id/stream` | Video bytes with `Accept-Ranges` and `206 Partial Content` support. |
| `GET` | `/api/videos`, `/api/videos/search?q=` | Legacy endpoints reading the older `jav_metadata` table; the current UI does not call them. |

The metadata editor uses its own group under the same prefix:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/metadata/summary` | Counts per missing field, configured providers, value totals, recent changes. |
| `GET` | `/api/metadata/items` | Browse. Query: `q`, `missing` (csv), `missingMode` (`any`/`all`), `status`, `sort`, `limit`, `offset`, `includeUnavailable`, `excluded` (`hide`/`only`/`include`), `possibleNonJav`. Each row carries `missingFields`, `inferredCodes`, and `isExcluded`. |
| `GET` | `/api/metadata/items/:id` | One item in editor shape. |
| `PATCH` | `/api/metadata/items/:id` | Update any subset of `title`, `code`, `studio`, `actresses`, `tags`, `plot`, `year`, `runtimeMinutes`. Marks the fields as hand-edited. |
| `POST` | `/api/metadata/exclude` | Body `{ itemIds, excluded, reason? }`. Marks videos as not JAV (or puts them back). |
| `POST` | `/api/metadata/apply-codes` | Body `{ itemIds? , all?, minConfidence?, overwriteExisting? }`. Writes the codes read from titles and file names. |
| `GET` | `/api/metadata/values?field=` | Distinct values with counts for `actress`, `tag`, or `studio`. |
| `GET` | `/api/metadata/duplicates?field=` | Suggested duplicate groups with evidence and a suggested target spelling. |
| `POST` | `/api/metadata/merge` | Body `{ field, sources[], target, includeLegacy }`. Renames across the library and the legacy tables. |
| `POST` | `/api/metadata/lookup` | Body `{ itemId?, code?, providers?, refresh? }`. Read-only lookup across providers. |
| `POST` | `/api/metadata/apply` | Body `{ itemId, candidate, overwriteExisting?, applyFields? }`. Writes one reviewed candidate. |
| `POST` | `/api/metadata/fetch` | Start a batch job. Body: `{ missingField?, all?, limit?, minConfidence?, includeUnavailable?, includeExcluded? }`. `all: true` ignores the limit. |
| `GET` | `/api/metadata/fetch/current` | Progress and proposals for the batch job. |
| `POST` | `/api/metadata/fetch/apply` | Apply reviewed proposals, optionally with per-item value overrides. |
| `POST` | `/api/metadata/fetch/cancel` | Stop the running batch job. |

## Data model

`backend/mediahub.db` is created and migrated by `backend/src/plugins/db.ts`.

**`library_root`** — one row per scanned folder: `id`, `path` (unique), timestamps.

**`library_item`** — one row per indexed video file, unique on `video_path`:

| Column | Meaning |
| --- | --- |
| `video_path`, `root_path`, `relative_path`, `filename` | Location, plus `file_size` and `modified_at`. |
| `title`, `code`, `studio`, `plot`, `year`, `runtime_minutes` | Metadata from the NFO sidecar and/or code-based enrichment. |
| `actresses`, `tags` | JSON arrays; `actress_text` and `tag_text` are lowercase flat copies used by `LIKE` filters. |
| `thumbnail_path`, `nfo_path` | Resolved sidecar files. |
| `search_text` | Denormalised lowercase haystack: filename + title + code + studio + actresses + tags + plot. |
| `metadata_status` | `partial` when a title or code exists, otherwise `missing`. |
| `is_available` | `1` while the file was seen in the most recent scan of its root, `0` once it disappears. |
| `last_scanned_at` | Drives the "recent" sort. |

Indexes exist on `code`, `metadata_status`, `root_path`, and `search_text`.

**`search_preset`** — `name` (unique), `params_json` (the saved filter set), timestamps.

**Metadata editor columns on `library_item`** — `is_manually_edited`, `edited_fields` (JSON array of
the field names you own), `metadata_source` (who wrote the current values: `manual`, `merge`, or a
provider id), and `manual_edited_at`. A scan keeps the fields listed in `edited_fields` and updates
everything else as usual.

**Marking videos as not JAV** — `is_excluded` (0/1) and `excluded_reason` on `library_item`. Excluded
rows keep all their data; searches, suggestions, merges, and fetch jobs simply skip them unless they
are asked for, and a scan never changes the flag.

**`metadata_change_log`** — one row per changed field: `item_id` (null for a library-wide merge),
`scope` (`item` or `merge`), `field`, `action` (`update`, `fetch`, `merge`), `old_value`,
`new_value`, `source`, `created_at`. This is what the editor calls *Recent edits*.

**`metadata_provider_cache`** — `code`, `provider`, `payload_json`, `fetched_at`. Lookups are reused
for 30 days so the same code is not re-fetched for every file that shares it.

The database that ships with this repository also contains older, code-keyed metadata tables
(`jav_metadata`, `actress`, `studio`, `tag`, `video_actress`, `video_tag`, plus the currently
unused `library`, `root_folder`, `media_file`, `metadata_job`, `sync_job`). The scanner reads
them to fill in title, studio, year, runtime, actresses, and tags when a detected code matches.
A metadata merge optionally renames the matching rows in `actress`, `studio`, and `tag`; nothing
else writes to them.

## How scanning works

1. `POST /api/library/scan` hands the requested roots to the service layer, which refuses to start a second scan while one is running and tracks progress in an in-memory job object.
2. The scanner counts video files first so the UI can show a percentage, then walks each root breadth-first.
3. For each video file it resolves a sibling `<name>.nfo` and a thumbnail (`<name>.jpg|jpeg|png|webp`, then `thumb|poster|folder|cover|landscape.*`, then any image in the folder).
4. The NFO is parsed as XML with small regex helpers for `title`/`originaltitle`, `plot`, `year`/`premiered`, `runtime`, `studio`, `tag`/`genre`, and `<actor><name>` blocks; CDATA sections are unwrapped.
5. A product code is detected with `\b([A-Z]{2,10}-?\d{2,5})\b` from the NFO, title, filename, or parent folder, then normalised (`ABP123` becomes `ABP-123`).
6. Rows are upserted by `video_path`, so re-scanning updates instead of duplicating. Before walking a root, all of its items are marked `is_available = 0`; files found during the walk flip back to `1`. That is how deleted or moved files drop out of the results while their history stays in the database.
7. The UI polls `/api/library/scan/current` every 700 ms while a scan is running.

## How search works

- Multi-word queries are normalised (lowercased; `-`, `_`, `/` collapsed to spaces) and every term must appear in `search_text`, giving AND semantics.
- Relevance is a scored `CASE` expression summed per term plus once for the full query: roughly exact code 120-160, exact title 80-110, title prefix 45-60, filename prefix 35, tag contains 36-55, actress contains 30-35, studio contains 20, generic text 8. Non-relevance sorts ignore the score.
- Facet filters add `LIKE` predicates on `actress_text`, `tag_text`, `studio`, `code`, `year` range, and `metadata_status`; `excludeTags` adds `NOT LIKE` predicates.
- Results are paginated (`limit` 1-100, default 24) and the response includes `total` so the UI can build the pager.
- Suggestions score candidates by exact match, prefix match, and term coverage, with small bonuses for tags and codes.
- If an AI-parsed query returns zero rows, the app retries once with tag expansion: it looks up stored tags that fuzzy-match the query terms and adds them as `includeTags`.

## Troubleshooting

**`npm.ps1 cannot be loaded because running scripts is disabled`** — a PowerShell execution-policy restriction, not an app bug. Use `npm.cmd` (the launcher does), or run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once.

**`npm install` fails while building `better-sqlite3`** — it is a native module. Current Node LTS releases get a prebuilt binary; if npm falls back to compiling it you need Python plus Visual Studio Build Tools with "Desktop development with C++". The simplest fix is to install a current Node LTS release, delete `node_modules`, and reinstall.

**The launcher says the backend never answered** — restore the minimized *MediaHub Backend* window and read the last lines. Usual causes: another program already holds port 4000, or a `PORT` environment variable points the API somewhere else. Check with `netstat -ano | findstr :4000`.

**The UI loads but shows "Backend Unavailable"** — the API is not reachable at `http://localhost:4000`. Start it, or point `BACKEND_API_ORIGIN` at wherever it runs.

**A scan finds nothing** — roots must be absolute folders that exist and are readable (`E:\Media`, not `Media\`). A removed root leaves its items marked unavailable, so they stay hidden from results until re-scanned.

**Cards show "No image"** — no artwork was found beside the file, or the item was indexed before the artwork existed. Re-scan after adding it.

**A site started blocking this computer (JavDB, JavBus)** — the app paces every request, but a ban already in place has to expire on the site's side. What to do: leave that source alone for a few hours or a day, drop it from `METADATA_PROVIDERS` in the meantime (the other sources are used automatically), and do not turn on fast mode. If a request still draws a ban response, the app pauses that source on its own for 15 minutes, doubling each time, instead of retrying. A JavDB ban is usually tied to your IP and can last hours; signing in with a JavDB account cookie via `METADATA_JAVDB_COOKIE` often restores access sooner.

**Some files will not play in the browser** — the API streams the original bytes with a per-extension content type, so playback depends on browser codec support (typically H.264/AAC in MP4). MKV/AVI files with other codecs may download or fail instead of playing.

**The metadata editor finds nothing for a code** — the sites throttle and geo-block. r18.dev often answers 403 or 429, and JavBus shows an age-check page if its cookie stops working. The editor lists each provider's message under the search box, and a source that answered 429/403 is shown as *paused until HH:MM* rather than being retried; the other sources were already tried automatically. Try another provider, wait for the pause to lift, reduce `METADATA_PROVIDERS`, or copy fresh cookies from a browser session into `METADATA_JAVBUS_COOKIE` / `METADATA_JAVDB_COOKIE`. Nothing is written unless you press Apply.

**A fetched title or actress came back in Japanese** — that is the source, not a bug. r18.dev returns English titles and romanised names; JavDB and JavBus return them in Japanese, and JavBus genres are Chinese. Expand a proposal in **Fetch missing**, or use the source dropdown in **Browse and edit**, to pick the wording you want before applying.

**Artwork is not being written** — check the message under the button. Common causes: the file already has artwork and *Overwrite* is off, the provider returned no cover for that code, or the folder next to the video is read-only. The download is also rejected when the site answers with an HTML page instead of an image.

**A video vanished from search** — it is probably marked as not JAV. Set the browse tab's *Not JAV videos* filter to *Only marked videos* to see them, then press *Keep in library*, or search with `includeExcluded=1`.

**AI search reports "Not Configured" or "Not Ready"** — expected until `OLLAMA_SEARCH_MODEL` is set in `backend/.env` and `ollama serve` is reachable. Heuristic parsing keeps working without it.

## Known limitations

- The indexer is read-only and offline; it never downloads metadata from the internet.
- The metadata editor is the only code that reaches the network, and only for a code you ask it to look up. A batch run is limited by how fast the sites answer; 20 files is a comfortable batch.
- Fetching a whole library is supported but not fast: the sites answer in about a second each, so 200 files take a few minutes. Start it, leave it running, and stop it with *Cancel* if you change your mind. Lookups already cached (30 days) return instantly.
- The editor writes artwork files next to your videos. Nothing else on disk is touched, and existing artwork needs *Overwrite* before it will be replaced.
- Duplicate suggestions are conservative on purpose: a near-miss is only offered when the values share a word, so noisier pairs and unrelated names have to be merged by hand. Everything offered is still a suggestion you confirm.
- The editor stores its changes in the database and never rewrites `.nfo` sidecars or media files. If you want the changes in the NFO, write them there yourself; the database keeps them either way.
- Fetched titles and cast come back in whatever language the source uses, so a merge after fetching may be needed when r18.dev (romanised) and JavDB/JavBus (Japanese) disagree.
- Scan progress lives in memory and is lost if the backend restarts mid-scan. Only the resulting index is persisted.
- Search uses `LIKE` scans over a denormalised column rather than SQLite FTS5. That is comfortable at a few thousand rows and would need revisiting around 100k+.
- There is no authentication and no multi-user data. The API binds to `127.0.0.1` only, but **`next dev` listens on all interfaces by default**, so the UI on port 3000 can be reachable from your local network. Run `npx next dev -H 127.0.0.1` if you want it loopback-only.
- No automated tests yet (`backend/package.json` still has the placeholder `test` script) and no production build pipeline for the API.
- Schema changes rely on idempotent `CREATE TABLE IF NOT EXISTS` and `PRAGMA` checks in `plugins/db.ts` rather than a versioned migration tool. The one legacy migration (detaching `library_item` from the old `media_file` table) still lives in that file.

## Repository hygiene

Two runtime artifacts are currently committed and will change as you use the app:

- `backend/mediahub.db` (~10 MB) holds your real index, including absolute file paths and whatever your NFO files contain. Before pushing this repository anywhere public, consider untracking it:

  ```bash
  git rm --cached backend/mediahub.db
  echo "backend/mediahub.db" >> .gitignore
  ```

- `backend/.tmp-library/` contains dummy fixtures (a 4-byte `.mp4`, a 3-byte `.jpg`, and one `.nfo`) that were used to verify scanning. Harmless, but not useful to other people.

## Where to change things

If you are learning the codebase, these are the highest-value seams:

| Goal | Start here |
| --- | --- |
| Add or change an API endpoint | `backend/src/modules/library/library.controller.ts` (route) → `library.service.ts` (orchestration) → `library.repository.ts` (SQL) |
| Change what gets indexed or how NFO is parsed | `backend/src/modules/library/library.scanner.ts` |
| Change search ranking or filters | `searchLibrary` in `backend/src/modules/library/library.repository.ts` |
| Change natural-language parsing | `backend/src/modules/library/library.nlp.ts` |
| Add a table or column | `initializeSchema` in `backend/src/plugins/db.ts` |
| Edit metadata in bulk, or change which fields a scan protects | `updateItemMetadata` and the `is_manually_edited` handling in `backend/src/modules/library/library.repository.ts` |
| Add or change a metadata source | `backend/src/modules/metadata/metadata.providers.ts` (one function per site) |
| Change how duplicates are grouped | `backend/src/modules/metadata/metadata.similarity.ts` |
| Change the batch fetch pipeline | `startFetchJob` and `applyFetchResults` in `backend/src/modules/metadata/metadata.service.ts` |
| Change how artwork is downloaded or saved | `backend/src/modules/metadata/metadata.artwork.ts` |
| Change how a non-JAV mark is honoured | the `is_excluded` predicates in `backend/src/modules/metadata/metadata.repository.ts` and `searchLibrary` in the library repository |
| Improve code extraction from titles | `backend/src/modules/metadata/metadata.codes.ts` |
| Change the UI | `frontend/src/features/home/HomePage.tsx` (state and layout) plus its `components/` folder |
| Change the metadata editor | `frontend/src/features/metadata/MetadataEditorPage.tsx` plus its `components/` folder |
| Call a new backend route from the UI | Add a proxy route under `frontend/src/app/api/library/…`, then fetch it from `HomePage.tsx` |

Everything is typed end to end in TypeScript, so `npx tsc --noEmit` in `backend/` and
`npm run lint` in `frontend/` are the fastest ways to catch mistakes.
# Cloud AI search

In the backend's local `.env`, set `AI_SEARCH_PROVIDER=openrouter`,
`OPENROUTER_API_KEY`, and `AI_SEARCH_MODEL` to an OpenRouter model that supports JSON mode.
For DeepSeek, set `AI_SEARCH_PROVIDER=deepseek` and `DEEPSEEK_API_KEY`.
DeepSeek defaults to `deepseek-v4-flash` when `AI_SEARCH_MODEL` is omitted.
Restart the backend and use **Ask Naturally**. This sends the entered query
to the selected provider. The app matches the returned concepts and filters
against local metadata. Keep API keys out of Git.
