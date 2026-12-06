# Apex Ride Backend

API, dispatch engine and realtime layer for Apex Ride, a ride-hailing and delivery platform for Ghana.

Companion apps:

- [Apex-Ride-customer](https://github.com/agyinjohn/Apex-Ride-customer): passenger app (Flutter)
- [Apex-Ride-rider](https://github.com/agyinjohn/Apex-Ride-rider): driver app (Flutter)
- [Apex-ride-admin-web](https://github.com/agyinjohn/Apex-ride-admin-web): operations dashboard (React)

## Architecture

```mermaid
flowchart LR
  P[Passenger app] -- REST + Socket.IO --> API
  D[Driver app] -- REST + Socket.IO\nGPS every 3-5 s --> API
  A[Admin web] -- REST + Socket.IO --> API
  subgraph API[NestJS modular monolith]
    AUTH[Auth / OTP]
    PRICE[Pricing and quotes]
    DISP[Dispatch]
    TRIPS[Trips state machine]
    PAY[Ledger and payments]
    RT[Realtime gateway]
  end
  API --> PG[(PostgreSQL\ntrips, users, ledger)]
  API --> R[(Redis\nlive locations, OTPs,\nlocks, pub/sub)]
  PAY -. webhook .- PS[Paystack MoMo]
  PRICE -. optional .- G[Google Directions]
```

It is a **modular monolith**: one deployable service with strict module boundaries. Each module can later move into its own service without rewriting, once traffic justifies it.

| Concern | Where it lives | Why |
|---|---|---|
| Trips, users, money | PostgreSQL | Transactions and constraints keep money and trip state consistent |
| Live driver positions | Redis GEO sets | Nearest-driver search in milliseconds; positions change every few seconds and do not need to be stored forever |
| Offers, driver locks, OTPs | Redis with TTLs | Expire automatically; work across several API instances |
| Realtime events | Socket.IO with the Redis adapter | Any API instance can push to any connected user |

### Request to drop-off

1. **Quote** `POST /quotes`: one route lookup, then one locked price per category (car, comfort, motorbike delivery, car delivery). Each quote expires in 5 minutes. The price shown is the price charged.
2. **Request** `POST /trips`: consumes the quote exactly once and creates the trip as `SEARCHING` (or `SCHEDULED`).
3. **Dispatch**: finds the nearest free drivers with `GEOSEARCH`, offers the trip to one driver at a time for 15 seconds, and widens the radius from 2 km to 4 km to 7 km. Gives up after 3 minutes (`NO_DRIVERS`).
4. **Accept**: an atomic Redis script claims the offer, and a conditional SQL update assigns the driver. Two drivers can never win the same trip.
5. **Trip**: arrival is checked against the driver's GPS (within 300 m). The trip starts only with the passenger's 4-digit PIN. Completion settles payment in the ledger.

### Trip state machine

```
SCHEDULED -> SEARCHING -> DRIVER_ASSIGNED -> DRIVER_ARRIVED -> IN_PROGRESS -> COMPLETED
                 |              |                  |
                 |              +------------------+--> SEARCHING (driver cancels)
                 +--> NO_DRIVERS
SCHEDULED / SEARCHING / DRIVER_ASSIGNED / DRIVER_ARRIVED --> CANCELLED (passenger)
```

Every transition is a single `UPDATE ... WHERE status IN (...)`, so concurrent requests cannot corrupt state. Each change is written to `trip_events`, an append-only audit trail. Partial unique indexes guarantee in the database that a passenger has at most one active trip and a driver at most one.

Admins can cancel any trip that is not completed (`POST /admin/trips/:id/cancel`), for example when a driver's phone dies mid-trip.

### Dispatch safety nets

| Situation | What happens |
|---|---|
| Driver declines, misses or cancels an offer | They are never offered that trip again (kept in Redis, so it survives restarts) |
| A driver accepts just as the offer times out | Dispatch waits for their result instead of offering the trip to someone else |
| Driver is unverified, suspended, already on a trip or owes too much commission | Skipped by dispatch |
| Driver goes offline with an offer on screen | The offer passes to the next driver at once |
| API instance restarts mid-search | Recovery job restarts matching within 20 seconds; gives up after 15 minutes |
| Assigned driver sends no GPS for 3 minutes before pickup | Trip goes back to searching and the driver is taken offline |
| Driver ends a trip more than 1 km from the drop-off | Flagged in the audit trail with the end position |

### Pricing

`fare = max(minimum, base + perKm x km + perMinute x min) x surge + bookingFee`, rounded up to a whole cedi.

- **Surge**: demand (distinct passengers asking for prices in the last 5 minutes in a ~1 km zone) against supply (free drivers within 3 km), capped at 2.0x. Refreshing the price never raises it.
- **Promotions**: automatic live offers or promo codes, applied after the fare, so the app can show the before and after price. Usage limits are enforced atomically when the trip is requested, and a cancelled trip gives its use back.
- **Route edits mid-trip** (add a stop, change drop-off) re-price at the original surge.
- Fares are admin-editable per category (`PUT /admin/pricing/:category`).

### Money

Amounts are integer **pesewas**. The ledger is **double-entry**: every transaction's entries sum to zero, and balances are derived from entries, never stored. `GET /admin/ledger/check` proves the books balance.

| Payment | Ledger entries on completion (20% commission) |
|---|---|
| Cash | driver wallet -commission, platform +commission (the driver owes commission) |
| Wallet | passenger wallet -fare, driver wallet +80%, platform +20% |
| MoMo | payment provider -fare, driver wallet +80%, platform +20% |

Wallet top-ups are credited only by the **signed Paystack webhook** (HMAC-SHA512 over the raw body), and processing is idempotent. A payment whose amount does not match is marked `FAILED` and never credited.

Cash trips leave drivers owing commission. Once a driver owes more than `DRIVER_MAX_DEBT` (default GH₵200), they stop getting offers and cannot go online until it is paid. `GET /drivers/me` returns `canGoOnline` and a list of `blockers` (`ADD_VEHICLE`, `AWAITING_VERIFICATION`, `COMMISSION_OWED`) so the driver app can say what to do next.

## Security

| Threat | Control |
|---|---|
| OTP brute force | 6-digit codes, hashed in Redis, 5-minute TTL, 5 attempts, then the code is burned |
| SMS bombing / cost abuse | 3 codes per number per 10 minutes |
| Suspended users keeping access | Suspension is checked on every request and socket connection, and open sockets are closed at once |
| Dev features left on in production | OTP echo, test payment confirmation and the demo PIN work only when `NODE_ENV` is exactly `development` or `test` |
| Price-request abuse | 30 quote requests per passenger per 5 minutes |
| Driver gaming | Changing vehicle or licence takes the driver offline until re-verified; not allowed during a trip |
| Account role confusion | A passenger number cannot sign in to the driver or admin app |
| IDOR on trips | Every trip read and write checks the caller is its passenger, driver or an admin; returns 404 otherwise |
| Driver privacy | Passengers get the driver's first name, never a phone number; calls go through a masked proxy number |
| Wrong car / impersonation | Trip starts only with the passenger's 4-digit pickup PIN |
| GPS spoofing | Jumps faster than 180 km/h are rejected and counted per driver |
| Fare tampering | The client sends only a `quoteId`; the price comes from the server-side quote |
| Payment fraud | Webhook signature check, amount check, idempotent references |
| Replayed quotes | Quotes are single use and expire after 5 minutes |
| Mass assignment | Global `ValidationPipe` with whitelist and `forbidNonWhitelisted` |
| Weak secrets | The API refuses to start outside development with a short or default `JWT_SECRET` |
| Database errors leaking | Constraint violations become clear 400/409 responses instead of 500s |
| Forensics | `trip_events` records who did what and when for every trip |

## Run it locally

Requirements: Node 20+, Docker (or local PostgreSQL 14+ and Redis 6.2+).

```bash
cp .env.example .env
docker compose up -d postgres redis
npm install
npm run db:migrate
npm run db:seed        # fares, live offer, admin +233200000000, 7 demo drivers
npm run dev            # API on http://localhost:3000
```

Sign in with any Ghana number. In development the OTP is returned in the response as `devCode`.

### Demo without real drivers

Set `DEMO_MODE=true` in `.env`, restart the API, then:

```bash
npm run simulate
```

Seven simulated drivers go online around Accra. They accept trips, drive to the pickup, start the trip and complete it, so you can demo the passenger app alone. Never enable `DEMO_MODE` in production.

### Tests

```bash
npm run e2e
```

It runs 55 end-to-end checks against the running API, covering auth hardening, quotes, dispatch, double-accept and double-request protection, privacy, PIN, route edits, ledger balance, wallet, webhooks, cancellation, promotions, suspension, admin validation and stuck-trip handling. Set `PAYSTACK_SECRET_KEY` to any value to include the signed-webhook check.

The OTP limit (3 codes per number per 10 minutes) also applies to the test's seeded driver and admin. To run the suite several times in a row, clear the counters first: `redis-cli --scan --pattern 'otp:*' | xargs redis-cli del`.

`GET /health` checks PostgreSQL and Redis and returns 503 if either is down, so it works as a load balancer readiness probe.

## API overview

| Method | Path | Who |
|---|---|---|
| POST | `/auth/otp/request`, `/auth/otp/verify` | public |
| GET/PATCH | `/me`, `/me/places`, `/me/recent-destinations` | any |
| POST | `/quotes` | passenger |
| POST | `/trips` | passenger |
| GET | `/trips/active`, `/trips?serviceType&from&to&before`, `/trips/:id` | passenger, driver |
| POST | `/trips/:id/cancel`, `/rate`, `/sos`, `/call` | passenger, driver |
| POST | `/trips/:id/route`, `/share` | passenger |
| POST | `/trips/:id/accept`, `/decline`, `/arrive`, `/start`, `/complete` | driver |
| GET | `/share/:token` | public |
| GET/POST | `/wallet`, `/wallet/topup` | passenger, driver |
| POST | `/payments/webhook/paystack` | Paystack (signed) |
| GET/PUT/POST | `/drivers/me`, `/vehicle`, `/online`, `/offline`, `/earnings` | driver |
| GET/PUT/PATCH/POST | `/admin/...` overview, live drivers, trips (and cancel), users, pricing, promotions, incidents, revenue, ledger check | admin |

Socket.IO (`auth: { token }`):

| Event | Direction | Payload |
|---|---|---|
| `driver:location` | driver to server | `{ lat, lng, heading }` |
| `trip:offer` | server to driver | trip summary, fare, distance to pickup, `expiresInS` |
| `trip:offer_expired` | server to driver | `{ tripId }` |
| `trip:updated` | server to passenger and driver | full trip view |
| `trip:driver_location` | server to passenger | `{ tripId, lat, lng, heading }` |
| `drivers:live`, `safety:sos` | server to admins | live map, SOS alerts |

## Roadmap

- Real SMS (Hubtel, Arkesel or mNotify) and Paystack MoMo charge at trip end
- Masked calling via a voice provider
- PostGIS service areas and H3 surge zones
- Push notifications (FCM) for offers when the driver app is in the background
- Driver document upload and KYC checks
- Cancellation fees and no-show handling
- Driver payouts and paying off commission owed (MoMo)
- Rate limiting at the edge (Cloudflare or Nginx) and per-user API limits
