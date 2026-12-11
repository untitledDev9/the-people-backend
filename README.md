# The 5,000 People Project: API

Express + TypeScript + MongoDB (Mongoose) + Cloudinary + JWT (httpOnly cookie). This is the backend for the [client](../client) site (separate repository). All secrets live only here.

## Requirements

- Node.js 20+
- MongoDB ([Atlas](https://www.mongodb.com/atlas) free tier or local `mongod`)
- A [Cloudinary](https://cloudinary.com) account for photo and video uploads

## Setup

```bash
npm install
cp .env.example .env     # then fill it in
npm run create-admin -- you@example.com "a-long-strong-password"
npm run dev              # http://localhost:4000
```

### Environment variables

| Variable | Description |
| --- | --- |
| `PORT` | API port (default `4000`) |
| `CLIENT_ORIGIN` | Public URL(s) of the site, comma separated. Used for CORS and the CSRF origin check |
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | Random string, **32+ characters**. Generate: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `JWT_EXPIRES_IN` | Session length, default `7d` |
| `COOKIE_SAMESITE` | `lax` (default) or `none`, see Deployment |
| `COOKIE_DOMAIN` | Optional, e.g. `.example.com` when client and API are sibling subdomains |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | From the Cloudinary dashboard |

The server refuses to start if `MONGODB_URI` or `JWT_SECRET` is missing. Without Cloudinary it still runs, logs a warning, and uploads return a clear `503`.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Watch mode (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run typecheck` | Type-check only |
| `npm run create-admin -- <email> "<password>"` | Create or reset the admin (10+ char password, bcrypt hashed). There is no public sign-up |
| `npm run seed:demo` / `seed:demo:remove` | Add or remove 5 clearly labelled demo people (refuses to run in production). Add `-- --base=https://your-site.vercel.app` so their placeholder portraits load from your deployed site. They are real rows, so they appear wherever this database is used. Removing them leaves their numbers empty for your first real people |

## Participant numbering

- Each person owns one number (four digits in the UI, `0001`). It never changes while they exist, and nobody is ever renumbered.
- Deleting someone leaves their number **empty**. The next person you add fills the lowest empty number first; only when there are no empty numbers does a brand-new one get handed out. The admin shows the empty numbers and which one comes next (`GET /api/admin/slots`).
- A unique index on `participantNumber` plus a retry makes a duplicate number impossible, even with two saves at once.
- Bulk add sends the `participantNumber` the admin was shown. It is accepted only if it is still the next free number (otherwise `409 NUMBER_CHANGED`), so it cannot duplicate or skip one.
- Media is uploaded **before** a number is taken, so a failed upload never takes one.
- Names are not unique: several people can share one. Each is told apart by their number.

## Behind-the-scenes moments

Short clips and photos that are not tied to a participant and never take a number. Like profiles, they are public only when consent is confirmed. Public: `GET /api/moments`. Admin: `GET|POST /api/admin/moments`, `PATCH|DELETE /api/admin/moments/:id`.

## Uploads

Photos and videos go **straight from the browser to Cloudinary**, not through this server (videos are too big for Vercel/Render request limits). The server only signs the upload (`POST /api/admin/uploads/sign`, the API secret never leaves it) and later checks that the file reference it receives really is in our Cloudinary folder. Large files are sent in 6 MB chunks with retries. Limits are Cloudinary free-plan limits: 10 MB per image, 100 MB per video. Unattached uploads (cancelled or replaced) are removed via `POST /api/admin/uploads/discard`. Participant videos keep their original (in `videos/o/`), with a compressed copy made for the website. Moment videos up to 40 MB are compressed to an H.264 MP4 (at most 1280px) **before** they are stored, in `videos/c/`, and the original is not kept in Cloudinary, so keep your own copies. Larger videos are too big to compress on the way in on the free plan: the original is stored and a web-safe MP4 is made in the background.

## Social publishing

Participant videos can be queued for Instagram Reels, Facebook Reels, YouTube Shorts and X. **The platform integrations are not built yet.** The queue, scheduling, captions, retries and token storage are, so videos wait until an account can be connected.

- A newly uploaded participant video is queued automatically. It is only sent when the profile is published and consent is confirmed.
- The queue releases one video per interval (default 60 minutes). Each platform has its own status and retry.
- A post whose outcome is unknown is marked "needs review" and never retried automatically.
- The worker runs inside the API (`src/services/publishing/`) and keeps all its state in MongoDB.
- Free hosting sleeps when idle. Set `CRON_SECRET` and have a scheduler (for example cron-job.org) call `GET /api/cron/tick` every 5 minutes with the header `Authorization: Bearer <CRON_SECRET>`.

## Privacy and consent

- Public endpoints only return participants that are `isPublished` **and** `consentConfirmed`, and only approved public fields. Cloudinary IDs, consent flags and internal IDs are never exposed.
- Publishing without consent is blocked in the service layer and the Mongoose model. Withdrawing consent unpublishes.
- To honour a removal request: unpublish (hides immediately) or delete (also deletes Cloudinary media).
- Phone numbers, addresses and personal social handles are never stored.

## API

Public: `GET /api/participants` (`page, limit, q, sort, location, event`), `/api/participants/latest`, `/api/participants/filters`, `/api/participants/:number`, `/api/stats`, `/api/settings`, `/api/health`

Admin (cookie auth, plus an `X-Requested-With` header on writes): `POST /api/admin/auth/login`, `POST /auth/logout`, `GET /auth/me`, `GET /overview`, `GET|POST /participants`, `GET|PUT|DELETE /participants/:id`, `PATCH /participants/:id/publish`, `POST /participants/:id/returning`, `GET|PUT /settings`

## Security

- JWT in an `httpOnly`, `Secure` (production) cookie, never readable by JavaScript.
- CSRF defence: custom `X-Requested-With` header + allowed `Origin` check on state-changing admin requests, on top of `SameSite` cookies and a CORS allow-list.
- Helmet, Zod request validation, upload type/size checks, login rate limiting, central error handling.

## Deployment

1. Create a MongoDB Atlas cluster and allow the server's IP.
2. Host the API (Render, Railway, Fly.io, a VPS...) with the variables above set as environment variables. Build with `npm run build`, start with `npm start`. Set `CLIENT_ORIGIN` to the site URL.
3. Run `npm run create-admin` once against production.
4. Cookies across domains:
   - Same parent domain (`example.com` + `api.example.com`): `COOKIE_SAMESITE=lax`, `COOKIE_DOMAIN=.example.com`.
   - Different domains (`*.vercel.app` + `*.onrender.com`): `COOKIE_SAMESITE=none` (forces `Secure`, needs HTTPS).

## Structure

```
server.ts          entry point
src/app.ts         Express app
src/config/        env, MongoDB, Cloudinary
src/models/        Participant, Admin, Settings, Counter
src/routes/        public + admin routers
src/services/      participants, media, settings, stats
src/middleware/    auth + CSRF, uploads, error handler
src/validators/    Zod schemas
src/scripts/       createAdmin, seedDemo
```
