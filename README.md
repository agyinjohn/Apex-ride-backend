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
    NOTIF[SMS and push]
  end
  API --> PG[(PostgreSQL\ntrips, users, ledger)]
  API --> R[(Redis\nlive locations, OTPs,\nlocks, pub/sub)]
  PAY -. webhook .- PS[Paystack MoMo]
  PRICE -. optional .- G[Google Directions]
  NOTIF -. OTP .- SMS[Hubtel / Arkesel / mNotify]
  NOTIF -. offers, trip updates .- FCM[Firebase Cloud Messaging]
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

**Chat.** Once a driver accepts, the passenger and driver can message each other until the trip ends (`POST /trips/:id/messages`, up to 500 characters, 20 a minute). Each message goes to the other side as a `trip:message` socket event and as a notification. `POST /trips/:id/messages/read` marks the other side's messages read and sends them `trip:messages_read`. Messages stay with the trip, and the admin trip detail shows them for support.

**Cancellations.** Cancelling is free until a driver accepts and for 2 minutes after. After that, and once the driver is at the pickup, it costs `CANCEL_FEE` (default GH₵5). It is free again if the driver has taken more than 15 minutes without arriving. A driver who has waited `NO_SHOW_WAIT_S` (default 5 minutes) at the pickup can report a no-show (`POST /trips/:id/no-show`), which charges the same fee. The fee comes off the passenger's balance, so they pay it by MoMo before their next booking (the same 402 `PAYMENT_DUE` flow as unpaid MoMo fares). The driver gets it less the 20% commission. The passenger trip view has `cancelFeeNow`, the driver's has `noShowAt`, and both have `cancellationFee` once cancelled.

**Deliveries** need `delivery: { recipientName, recipientPhone, note? }` in `POST /trips`. Each delivery gets a second 4-digit drop-off code. When the courier collects the parcel, the recipient gets an SMS with that code (and a tracking link if `SHARE_BASE_URL` is set). The courier finishes the delivery with `POST /trips/:id/complete { pin }`. The sender sees the code in the app; the courier never does, and loses the recipient's number once the trip ends.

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

### Address search

The passenger app searches addresses through the API, so the Google key never ships in the app:

- `GET /places/autocomplete?q=&lat=&lng=&session=` returns up to 8 suggestions near the passenger.
- `GET /places/:id?session=` returns the address and coordinates of the one they pick.
- `GET /places/reverse?lat=&lng=` names a point dropped on the map.

With `GOOGLE_MAPS_API_KEY` set, these use Google Places API (New), limited to Ghana and biased to the passenger's location, and Geocoding for map pins. Enable both APIs on the key and restrict it to them. The app sends one session token per search, so Google bills a search and the pick that ends it as one session. Results are cached in Redis: suggestions for a day, place coordinates for 30 days, pin names for a week. Each user can make 90 searches a minute.

Without a key, or if Google fails, search uses a built-in list of about 60 well-known places in Accra, Tema, Kumasi, Takoradi and Cape Coast (`src/maps/ghana-places.ts`), and the app falls back to its own short list when it is offline.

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
| MoMo | passenger wallet -fare, driver wallet +80%, platform +20%; the passenger then pays the amount due by MoMo (provider -amount, passenger wallet +amount) |

Wallet top-ups and driver fee payments are credited only when Paystack confirms them: the **signed webhook** (HMAC-SHA512 over the raw body) or the API's own verify call to Paystack. Processing is idempotent. A payment whose amount does not match is marked `FAILED` and never credited.

Cash trips leave drivers owing commission. Once a driver owes more than `DRIVER_MAX_DEBT` (default GH₵200), they stop getting offers and cannot go online until they pay it from the driver app (MoMo or card through Paystack). `GET /drivers/me` returns `canGoOnline` and a list of `blockers` (`ADD_VEHICLE`, `ADD_DOCUMENTS`, `AWAITING_VERIFICATION`, `COMMISSION_OWED`) so the driver app can say what to do next.

### Driver documents

Drivers upload six documents from the app: profile photo, driver's licence, Ghana Card, vehicle registration, roadworthy certificate and insurance. The licence, Ghana Card, roadworthy and insurance need their expiry date, which must be in the future.

- `POST /drivers/me/documents/:type` is a multipart upload: field `file` (JPEG, PNG, WebP or PDF, up to 5 MB) and `expiresAt`. The type is read from the file's first bytes, not its name. Uploading again replaces the file and sends it back for review.
- Files are stored in PostgreSQL (`driver_documents.content`), so there is no separate file store to run or secure. They are served only to the driver who uploaded them and to admins.
- Admins review them on the Verification page: `GET /admin/documents?status=PENDING`, `GET /admin/documents/:id/file`, `PATCH /admin/documents/:id` with `{ approved, reason }`. A rejection needs a reason, which the driver sees and gets as a push.
- The driver is verified automatically when all six are approved and in date. `PATCH /admin/drivers/:id/verify` still works for manual decisions.
- Replacing an approved document keeps the driver verified while the new one is checked, until the old one's expiry date (30 days for documents without one). Changing the number plate rejects the vehicle papers; changing the licence number rejects the licence.
- Every hour, a driver with an expired document is unverified, taken offline (a trip in progress finishes) and told which document to renew. Going online checks this too. Drivers get a reminder 14 days before a document expires.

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
| Driver privacy | Passengers get the driver's first name, never a phone number; calls go through the Apex number, so neither side sees the other's |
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

It runs 70 end-to-end checks against the running API, covering auth hardening, quotes, dispatch, double-accept and double-request protection, pending offers, privacy, PIN, route edits, ledger balance, wallet, driver fee payments, MoMo trip payment, driver cash-outs, push token registration, webhooks, cancellation, promotions, suspension, admin validation and stuck-trip handling. Set `PAYSTACK_SECRET_KEY` to any value to include the signed-webhook check.

```bash
npm test
```

Unit tests for the SMS providers, Firebase push (token signing, message format, removing dead tokens), trip notification wording and driver cash-outs. The network is stubbed, so they need no keys and no running API. The cash-out tests use the local database (run `npm run db:migrate` first) to check every money path: sent, refused, no answer then checked, never created, OTP required, reversed twice.

The OTP limit (3 codes per number per 10 minutes) also applies to the test's seeded driver and admin. To run the suite several times in a row, clear the counters first: `redis-cli --scan --pattern 'otp:*' | xargs redis-cli del`.

`GET /health` checks PostgreSQL and Redis and returns 503 if either is down, so it works as a load balancer readiness probe.

## Going live: SMS, push and payments

### SMS

Sign-in codes go out through one Ghanaian provider, chosen with `SMS_PROVIDER`:

| Provider | Settings |
|---|---|
| `hubtel` | `HUBTEL_CLIENT_ID`, `HUBTEL_CLIENT_SECRET` |
| `arkesel` | `ARKESEL_API_KEY` |
| `mnotify` | `MNOTIFY_API_KEY` |

All need `SMS_SENDER_ID`, the sender name the provider approved for you (at most 11 characters). Outside development the API refuses to start without a complete SMS setup. If the provider fails, the app shows "We could not send the SMS" and the error is logged without the phone number or code. Send yourself one code after setting up a provider: the request formats follow each provider's public API and are covered by unit tests, but have not been run against a live account.

### Push notifications

1. Create a Firebase project and add the Android and iOS apps of both the passenger and the driver app (see each app's README).
2. In Firebase console, Project settings, Service accounts, generate a private key.
3. Give the API that JSON as `FCM_SERVICE_ACCOUNT` (inline) or `FCM_SERVICE_ACCOUNT_FILE` (path). Keep it secret.

The apps register their token with `POST /me/devices` after sign-in and remove it on sign-out. Tokens Firebase reports as uninstalled are deleted.

| Who | When |
|---|---|
| Driver | New trip request (expires with the offer), passenger or support cancelled, trip reassigned after losing contact, trips paused because a cash trip took the fees owed over the limit, fee payment received |
| Passenger | Driver assigned, driver arrived, parcel on its way, trip complete, finding another driver, scheduled ride starting, no drivers, support cancelled, wallet topped up |

Each status change notifies once, even with several API instances. A driver who opens the app from an offer notification gets it from `GET /drivers/me/offer`.

### Masked calls

Passengers and drivers call each other through one Apex number, so neither sees the other's real number.

1. The app calls `POST /trips/:id/call`, which returns `proxyNumber` (the Apex number) and a 5-digit `code` for this side of the trip. Calls are only open while the driver is on the way, waiting or driving.
2. The person calls the Apex number. The voice provider asks `POST /voice/<provider>/inbound`.
3. If the caller's number belongs to someone on an active trip, they are put straight through to the other side, with the Apex number shown as the caller ID. Calls are capped at 10 minutes and are not recorded.
4. Calling from a number Apex doesn't know (a second SIM, a borrowed phone), they are asked for the code from the app, then connected the same way.

Each call is logged in the trip's audit trail. Setup:

- `VOICE_PROVIDER`: `africastalking` (works with Ghana numbers) or `twilio`.
- `VOICE_NUMBER`: the number you rent from the provider, in `+233…` form.
- `VOICE_WEBHOOK_TOKEN`: a long random value; set the number's voice callback URL to `PUBLIC_API_URL/voice/<provider>/inbound?token=<VOICE_WEBHOOK_TOKEN>`.
- `PUBLIC_API_URL`: the API's public HTTPS address, used for the code prompt's callback.
- `TWILIO_AUTH_TOKEN` (Twilio only): turns on Twilio's request signature check as well.

The server refuses to start with a provider set and these missing. Without a provider, `proxyNumber` is `null` and the apps offer chat instead.

### Payments (Paystack)

Set `PAYSTACK_SECRET_KEY` and `PAYSTACK_PLACEHOLDER_EMAIL_DOMAIN`, and point the Paystack webhook to `https://<your API>/payments/webhook/paystack`.

- Passengers top up their wallet (GH₵5 to GH₵5,000).
- Drivers pay the Apex fees they owe from cash trips, up to the amount owed. Paying brings them back under `DRIVER_MAX_DEBT` so they get offers again.
- MoMo trips: at drop-off the fare is charged to the passenger's Apex balance (any credit there is used first). The trip view returns `amountDue`, and `POST /payments/outstanding` opens a checkout for it. Until it is paid, `POST /trips` answers 402 with `code: PAYMENT_DUE` and `amountDue`. The driver is credited at drop-off either way; unpaid MoMo fares are the platform's risk.

### Driver cash-outs (Paystack Transfers)

Drivers earn a positive balance from wallet and MoMo trips and cash it out to their own MoMo wallet:

1. `PUT /drivers/me/payout-account` with `network` (`MTN`, `TELECEL`, `AIRTELTIGO`), `number` and the name on the wallet.
2. `POST /drivers/me/payouts` with an amount from `PAYOUT_MIN` (default GH₵10) up to the balance. One cash-out at a time.

The balance is debited when the driver asks. Then:
- If Paystack refuses the transfer, the money goes straight back.
- If Paystack does not answer, the cash-out stays pending (the money may have gone). Every 2 minutes the API asks Paystack about cash-outs pending for more than 3 minutes, and refunds one only when Paystack confirms the transfer never existed (after 15 minutes).
- `transfer.success`, `transfer.failed` and `transfer.reversed` webhooks settle it too; a reversal after payment refunds the driver. Every outcome is applied once.

In Paystack: turn on Transfers, **turn off the transfer OTP** (Settings, Preferences), fund the Paystack balance, and send transfer events to the same webhook URL. Mobile Money bank codes come from Paystack's own list (`GET /bank?currency=GHS&type=mobile_money`), and account numbers are sent in local form (`024…`). In development without Paystack, cash-outs are marked paid at once.

`GET /admin/payouts?status=` lists cash-outs for operations, `GET /admin/money` gives totals, `GET /admin/unpaid-fares` lists passengers who owe for MoMo trips, and `POST /admin/payouts/:reference/check` asks Paystack about one pending cash-out now (the admin Money page uses all four).

`POST /wallet/topup` returns a Paystack `checkoutUrl` (MoMo or card). The app opens it, then polls `GET /payments/:reference`, which asks Paystack about pending payments, so the wallet updates even if the webhook is late. Money is credited once, only for the exact amount requested, whichever arrives first. The app also gets a `wallet:updated` socket event.

Paystack needs an email for every customer and riders sign in by phone, so customers without an email are sent as `<phone digits>@PAYSTACK_PLACEHOLDER_EMAIL_DOMAIN`. Use a domain you control.

In development without these settings, `checkoutUrl` is `null` and the apps offer a simulated payment instead (`POST /payments/dev/confirm/:reference`).

## API overview

| Method | Path | Who |
|---|---|---|
| POST | `/auth/otp/request`, `/auth/otp/verify` | public |
| GET/PATCH | `/me`, `/me/places`, `/me/recent-destinations` | any |
| GET | `/places/autocomplete`, `/places/reverse`, `/places/:id` | any signed-in user (address search) |
| POST | `/quotes` | passenger |
| POST | `/trips` | passenger |
| GET | `/trips/active`, `/trips?serviceType&from&to&before`, `/trips/:id` | passenger, driver |
| POST | `/trips/:id/cancel`, `/rate`, `/sos`, `/call` | passenger, driver |
| GET/POST | `/trips/:id/messages`, `POST /trips/:id/messages/read` | passenger, driver (in-trip chat) |
| POST | `/trips/:id/route`, `/share` | passenger |
| GET | `/trips/scheduled` | passenger (upcoming scheduled rides) |
| POST | `/trips/:id/reschedule` | passenger (new time, same price) |
| POST | `/trips/:id/accept`, `/decline`, `/arrive`, `/start`, `/complete`, `/no-show` | driver |
| GET | `/share/:token` | public |
| GET/POST | `/wallet`, `/wallet/topup`, `/payments/:reference` | passenger, driver |
| POST | `/payments/outstanding` | passenger (pay MoMo trips) |
| GET/PUT/POST | `/drivers/me/payouts`, `/drivers/me/payout-account` | driver (cash-outs) |
| POST | `/payments/webhook/paystack` | Paystack (signed) |
| POST/DELETE | `/me/devices` | passenger, driver (push tokens) |
| GET/PUT/POST | `/drivers/me`, `/vehicle`, `/online`, `/offline`, `/earnings`, `/offer` | driver |
| GET/POST | `/drivers/me/documents`, `/drivers/me/documents/:type`, `/drivers/me/documents/:type/file` | driver (documents) |
| GET/PUT/PATCH/POST | `/admin/...` overview, live drivers, trips (and cancel), users, pricing, promotions, incidents, revenue, ledger check, money, documents | admin |

Socket.IO (`auth: { token }`):

| Event | Direction | Payload |
|---|---|---|
| `driver:location` | driver to server | `{ lat, lng, heading }` |
| `trip:offer` | server to driver | trip summary, fare, distance to pickup, `expiresInS` |
| `trip:offer_expired` | server to driver | `{ tripId }` |
| `trip:updated` | server to passenger and driver | full trip view |
| `trip:driver_location` | server to passenger | `{ tripId, lat, lng, heading }` |
| `wallet:updated` | server to passenger or driver | `{ reference, amount, balance }` |
| `drivers:live`, `safety:sos` | server to admins | live map, SOS alerts |

## Roadmap

- PostGIS service areas and H3 surge zones
- Automatic ID checks against the NIA Ghana Card database and DVLA records
- Rate limiting at the edge (Cloudflare or Nginx) and per-user API limits
