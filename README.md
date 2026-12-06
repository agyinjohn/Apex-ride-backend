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

Every transition is a single `UPDATE ... WHERE status IN (...)`, so concurrent requests cannot corrupt state. Each change is written to `trip_events`, an append-only audit trail.

### Pricing

`fare = max(minimum, base + perKm x km + perMinute x min) x surge + bookingFee`, rounded up to a whole cedi.

- **Surge**: demand (quote requests in the last 5 minutes in a ~1 km zone) against supply (free drivers within 3 km), capped at 2.0x.
- **Promotions**: automatic live offers or promo codes, applied after the fare, so the app can show the before and after price.
- **Route edits mid-trip** (add a stop, change drop-off) re-price at the original surge.
- Fares are admin-editable per category (`PUT /admin/pricing/:category`).

### Money

Amounts are integer **pesewas**. The ledger is **double-entry**: every transaction's entries sum to zero, and balances are derived from entries, never stored. `GET /admin/ledger/check` proves the books balance.

| Payment | Ledger entries on completion (20% commission) |
|---|---|
| Cash | driver wallet -commission, platform +commission (the driver owes commission) |
| Wallet | passenger wallet -fare, driver wallet +80%, platform +20% |
| MoMo | payment provider -fare, driver wallet +80%, platform +20% |

Wallet top-ups are credited only by the **signed Paystack webhook** (HMAC-SHA512 over the raw body), and processing is idempotent.

## Security

| Threat | Control |
|---|---|
| OTP brute force | 6-digit codes, hashed in Redis, 5-minute TTL, 5 attempts, then the code is burned |
| SMS bombing / cost abuse | 3 codes per number per 10 minutes |
| Account role confusion | A passenger number cannot sign in to the driver or admin app |
| IDOR on trips | Every trip read and write checks the caller is its passenger, driver or an admin; returns 404 otherwise |
| Driver privacy | Passengers get the driver's first name, never a phone number; calls go through a masked proxy number |
| Wrong car / impersonation | Trip starts only with the passenger's 4-digit pickup PIN |
| GPS spoofing | Jumps faster than 180 km/h are rejected and counted per driver |
| Fare tampering | The client sends only a `quoteId`; the price comes from the server-side quote |
| Payment fraud | Webhook signature check, amount check, idempotent references |
| Replayed quotes | Quotes are single use and expire after 5 minutes |
| Mass assignment | Global `ValidationPipe` with whitelist and `forbidNonWhitelisted` |
| Weak secrets | The API refuses to start in production with a short or default `JWT_SECRET` |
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

It runs 34 end-to-end checks against the running API, covering auth hardening, quotes, dispatch, double-accept protection, privacy, PIN, route edits, ledger balance, wallet, webhooks, cancellation and admin access.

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
| GET/PUT/PATCH | `/admin/...` overview, live drivers, trips, users, pricing, promotions, incidents, revenue, ledger check | admin |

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
- Rate limiting at the edge (Cloudflare or Nginx) and per-user API limits
