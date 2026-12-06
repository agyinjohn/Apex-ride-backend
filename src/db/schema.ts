// Apex Ride data model (Drizzle ORM, PostgreSQL).
// Money is stored as integer pesewas (GHS x 100) to avoid floating point errors.
// Live driver positions are NOT stored here: they live in Redis (see src/dispatch).
import {
  pgTable, pgEnum, uuid, text, integer, boolean, timestamp, doublePrecision,
  jsonb, uniqueIndex, index, primaryKey, unique, customType,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const roleEnum = pgEnum('role', ['PASSENGER', 'DRIVER', 'ADMIN']);
export const serviceTypeEnum = pgEnum('service_type', ['RIDE', 'DELIVERY']);
export const categoryEnum = pgEnum('ride_category', ['ECONOMY', 'COMFORT', 'MOTO_DELIVERY', 'CAR_DELIVERY']);
export const driverStatusEnum = pgEnum('driver_status', ['OFFLINE', 'ONLINE', 'ON_TRIP']);
export const tripStatusEnum = pgEnum('trip_status', [
  'SCHEDULED', 'SEARCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVED',
  'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_DRIVERS',
]);
export const paymentMethodEnum = pgEnum('payment_method', ['CASH', 'MOMO', 'WALLET']);
export const promotionKindEnum = pgEnum('promotion_kind', ['PERCENT', 'FIXED']);
export const ledgerAccountTypeEnum = pgEnum('ledger_account_type', [
  'PASSENGER_WALLET', 'DRIVER_WALLET', 'PLATFORM_REVENUE', 'PAYMENT_PROVIDER',
]);
export const paymentStatusEnum = pgEnum('payment_status', ['PENDING', 'SUCCESS', 'FAILED']);
export const payoutStatusEnum = pgEnum('payout_status', ['PENDING', 'PAID', 'FAILED']);
export const momoNetworkEnum = pgEnum('momo_network', ['MTN', 'TELECEL', 'AIRTELTIGO']);
export const documentTypeEnum = pgEnum('document_type', [
  'PROFILE_PHOTO', 'DRIVERS_LICENSE', 'GHANA_CARD', 'VEHICLE_REGISTRATION', 'ROADWORTHY', 'INSURANCE',
]);
export const documentStatusEnum = pgEnum('document_status', ['PENDING', 'APPROVED', 'REJECTED']);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  phone: text('phone').notNull().unique(),
  name: text('name'),
  email: text('email'),
  role: roleEnum('role').notNull().default('PASSENGER'),
  ratingSum: integer('rating_sum').notNull().default(0),
  ratingCount: integer('rating_count').notNull().default(0),
  identityVerified: boolean('identity_verified').notNull().default(false),
  suspended: boolean('suspended').notNull().default(false),
  createdAt: createdAt(),
});

export const savedPlaces = pgTable('saved_places', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  label: text('label').notNull(),
  address: text('address').notNull(),
  lat: doublePrecision('lat').notNull(),
  lng: doublePrecision('lng').notNull(),
  createdAt: createdAt(),
}, (t) => [index('saved_places_user_idx').on(t.userId)]);

export const drivers = pgTable('drivers', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  licenseNo: text('license_no'),
  verified: boolean('verified').notNull().default(false),
  status: driverStatusEnum('status').notNull().default('OFFLINE'),
  // Where cash-outs go: a Mobile Money wallet in the driver's name.
  payoutNetwork: momoNetworkEnum('payout_network'),
  payoutNumber: text('payout_number'),
  payoutName: text('payout_name'),
  paystackRecipient: text('paystack_recipient'), // transfer recipient code, reset when the details change
  createdAt: createdAt(),
});

export const vehicles = pgTable('vehicles', {
  id: uuid('id').primaryKey().defaultRandom(),
  driverId: uuid('driver_id').notNull().unique().references(() => drivers.userId, { onDelete: 'cascade' }),
  make: text('make').notNull(),
  model: text('model').notNull(),
  color: text('color').notNull(),
  plate: text('plate').notNull().unique(),
  category: categoryEnum('category').notNull(),
});

// Admin-editable fare table, one row per category.
export const pricingRules = pgTable('pricing_rules', {
  category: categoryEnum('category').primaryKey(),
  serviceType: serviceTypeEnum('service_type').notNull(),
  displayName: text('display_name').notNull(),
  description: text('description').notNull(),
  seats: integer('seats').notNull().default(4),
  baseFare: integer('base_fare').notNull(),
  perKm: integer('per_km').notNull(),
  perMinute: integer('per_minute').notNull(),
  minimumFare: integer('minimum_fare').notNull(),
  bookingFee: integer('booking_fee').notNull().default(0),
  active: boolean('active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
});

export const promotions = pgTable('promotions', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').unique(), // null = automatic "live offer"
  title: text('title').notNull(),
  kind: promotionKindEnum('kind').notNull(),
  value: integer('value').notNull(), // percent (0-100) or pesewas
  maxDiscount: integer('max_discount'),
  autoApply: boolean('auto_apply').notNull().default(false),
  startsAt: ts('starts_at').notNull(),
  endsAt: ts('ends_at').notNull(),
  usageLimit: integer('usage_limit'),
  usedCount: integer('used_count').notNull().default(0),
  active: boolean('active').notNull().default(true),
  createdAt: createdAt(),
});

export type StopInput = { address: string; lat: number; lng: number };

// A price the passenger was shown. A trip must reference an unexpired, unused quote,
// so the price charged is the price shown (upfront pricing).
export const quotes = pgTable('quotes', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  category: categoryEnum('category').notNull(),
  serviceType: serviceTypeEnum('service_type').notNull(),
  pickupAddress: text('pickup_address').notNull(),
  pickupLat: doublePrecision('pickup_lat').notNull(),
  pickupLng: doublePrecision('pickup_lng').notNull(),
  dropoffAddress: text('dropoff_address').notNull(),
  dropoffLat: doublePrecision('dropoff_lat').notNull(),
  dropoffLng: doublePrecision('dropoff_lng').notNull(),
  stops: jsonb('stops').$type<StopInput[]>().notNull().default([]),
  distanceM: integer('distance_m').notNull(),
  durationS: integer('duration_s').notNull(),
  polyline: text('polyline'),
  fareBeforePromo: integer('fare_before_promo').notNull(),
  surgeMultiplier: doublePrecision('surge_multiplier').notNull().default(1),
  discount: integer('discount').notNull().default(0),
  total: integer('total').notNull(),
  promotionId: uuid('promotion_id'),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: createdAt(),
}, (t) => [index('quotes_user_idx').on(t.userId, t.createdAt)]);

export const trips = pgTable('trips', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull().unique(),
  passengerId: uuid('passenger_id').notNull().references(() => users.id),
  driverId: uuid('driver_id').references(() => users.id),
  category: categoryEnum('category').notNull(),
  serviceType: serviceTypeEnum('service_type').notNull(),
  status: tripStatusEnum('status').notNull(),
  paymentMethod: paymentMethodEnum('payment_method').notNull(),
  quoteId: uuid('quote_id').notNull().unique().references(() => quotes.id),
  quotedFare: integer('quoted_fare').notNull(),
  discount: integer('discount').notNull().default(0),
  finalFare: integer('final_fare'),
  commission: integer('commission'),
  pickupAddress: text('pickup_address').notNull(),
  pickupLat: doublePrecision('pickup_lat').notNull(),
  pickupLng: doublePrecision('pickup_lng').notNull(),
  dropoffAddress: text('dropoff_address').notNull(),
  dropoffLat: doublePrecision('dropoff_lat').notNull(),
  dropoffLng: doublePrecision('dropoff_lng').notNull(),
  distanceM: integer('distance_m').notNull(),
  durationS: integer('duration_s').notNull(),
  polyline: text('polyline'),
  scheduledFor: ts('scheduled_for'),
  requestedAt: ts('requested_at').notNull().defaultNow(),
  assignedAt: ts('assigned_at'),
  arrivedAt: ts('arrived_at'),
  startedAt: ts('started_at'),
  completedAt: ts('completed_at'),
  cancelledAt: ts('cancelled_at'),
  cancelledBy: roleEnum('cancelled_by'),
  cancelReason: text('cancel_reason'),
  cancellationFee: integer('cancellation_fee').notNull().default(0), // charged for a late cancel or no-show
  shareToken: text('share_token').unique(),
  shareExpiresAt: ts('share_expires_at'),
  pickupPin: text('pickup_pin').notNull(), // 4 digits the passenger gives the driver at pickup
  // Deliveries: who receives the parcel, and the code they give the driver at drop-off.
  recipientName: text('recipient_name'),
  recipientPhone: text('recipient_phone'),
  deliveryNote: text('delivery_note'), // what the parcel is, how to hand it over
  dropoffPin: text('dropoff_pin'),
  version: integer('version').notNull().default(0), // optimistic concurrency for state changes
}, (t) => [
  index('trips_passenger_idx').on(t.passengerId, t.requestedAt),
  index('trips_driver_idx').on(t.driverId, t.requestedAt),
  index('trips_status_sched_idx').on(t.status, t.scheduledFor),
  // The database itself guarantees one active trip per passenger and per driver,
  // whatever races happen between API instances.
  uniqueIndex('trips_one_active_per_passenger').on(t.passengerId)
    .where(sql`status in ('SEARCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS')`),
  uniqueIndex('trips_one_active_per_driver').on(t.driverId)
    .where(sql`status in ('DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS')`),
]);

export const tripStops = pgTable('trip_stops', {
  tripId: uuid('trip_id').notNull().references(() => trips.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  address: text('address').notNull(),
  lat: doublePrecision('lat').notNull(),
  lng: doublePrecision('lng').notNull(),
  reachedAt: ts('reached_at'),
}, (t) => [primaryKey({ columns: [t.tripId, t.seq] })]);

// Append-only audit trail of everything that happened to a trip.
// Used for support, disputes and forensic investigation.
/** In-trip chat between the passenger and the assigned driver. Kept for safety reviews. */
export const tripMessages = pgTable('trip_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  tripId: uuid('trip_id').notNull().references(() => trips.id, { onDelete: 'cascade' }),
  senderId: uuid('sender_id').notNull().references(() => users.id),
  senderRole: roleEnum('sender_role').notNull(),
  body: text('body').notNull(),
  readAt: ts('read_at'), // when the other side opened the chat
  createdAt: createdAt(),
}, (t) => [index('trip_messages_trip_idx').on(t.tripId, t.createdAt)]);

// A driver's papers, one current file per type: uploading again replaces the file and sends it back for review.
// Files live in the database (max 5 MB each) so there is no separate storage to run.
export const driverDocuments = pgTable('driver_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  driverId: uuid('driver_id').notNull().references(() => drivers.userId, { onDelete: 'cascade' }),
  type: documentTypeEnum('type').notNull(),
  status: documentStatusEnum('status').notNull().default('PENDING'),
  mime: text('mime').notNull(),
  size: integer('size').notNull(),
  content: bytea('content').notNull(),
  expiresAt: ts('expires_at'),
  // When a driver replaces an approved document, the old one keeps them verified until this time.
  graceUntil: ts('grace_until'),
  rejectReason: text('reject_reason'),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  reviewedAt: ts('reviewed_at'),
  uploadedAt: ts('uploaded_at').notNull().defaultNow(),
}, (t) => [uniqueIndex('driver_documents_driver_type_idx').on(t.driverId, t.type), index('driver_documents_status_idx').on(t.status)]);

export const tripEvents = pgTable('trip_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  tripId: uuid('trip_id').notNull().references(() => trips.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  actorId: uuid('actor_id'),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
}, (t) => [index('trip_events_trip_idx').on(t.tripId, t.createdAt)]);

export const ratings = pgTable('ratings', {
  id: uuid('id').primaryKey().defaultRandom(),
  tripId: uuid('trip_id').notNull().references(() => trips.id, { onDelete: 'cascade' }),
  fromUserId: uuid('from_user_id').notNull().references(() => users.id),
  toUserId: uuid('to_user_id').notNull().references(() => users.id),
  stars: integer('stars').notNull(),
  comment: text('comment'),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('ratings_trip_from_uq').on(t.tripId, t.fromUserId)]);

// Double-entry ledger. Every transaction's entries sum to zero.
// An account's balance is the sum of its entries.
export const ledgerAccounts = pgTable('ledger_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id'), // null for platform-level accounts
  type: ledgerAccountTypeEnum('type').notNull(),
  currency: text('currency').notNull().default('GHS'),
  createdAt: createdAt(),
  // NULLS NOT DISTINCT: platform accounts (owner null) must be unique per type too.
}, (t) => [unique('ledger_accounts_owner_type_uq').on(t.ownerId, t.type).nullsNotDistinct()]);

export const ledgerTransactions = pgTable('ledger_transactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  reference: text('reference').notNull().unique(), // idempotency key, e.g. "trip:<id>:settle"
  description: text('description').notNull(),
  tripId: uuid('trip_id'),
  createdAt: createdAt(),
});

export const ledgerEntries = pgTable('ledger_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  transactionId: uuid('transaction_id').notNull().references(() => ledgerTransactions.id),
  accountId: uuid('account_id').notNull().references(() => ledgerAccounts.id),
  amount: integer('amount').notNull(), // signed pesewas
  createdAt: createdAt(),
}, (t) => [index('ledger_entries_account_idx').on(t.accountId)]);

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  provider: text('provider').notNull(),
  reference: text('reference').notNull().unique(),
  amount: integer('amount').notNull(),
  purpose: text('purpose').notNull(),
  tripId: uuid('trip_id').references(() => trips.id), // for TRIP_FARE: the MoMo trip being paid
  status: paymentStatusEnum('status').notNull().default('PENDING'),
  createdAt: createdAt(),
});

/** Driver cash-outs to Mobile Money (Paystack transfers). The ledger is debited when requested. */
export const payouts = pgTable('payouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  driverId: uuid('driver_id').notNull().references(() => drivers.userId),
  amount: integer('amount').notNull(),
  reference: text('reference').notNull().unique(),
  network: momoNetworkEnum('network').notNull(),
  number: text('number').notNull(),
  status: payoutStatusEnum('status').notNull().default('PENDING'),
  transferCode: text('transfer_code'),
  failureReason: text('failure_reason'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
}, (t) => [
  index('payouts_driver_idx').on(t.driverId),
  // At most one cash-out in flight per driver.
  uniqueIndex('payouts_one_pending_uq').on(t.driverId).where(sql`status = 'PENDING'`),
]);

export const safetyIncidents = pgTable('safety_incidents', {
  id: uuid('id').primaryKey().defaultRandom(),
  tripId: uuid('trip_id').notNull().references(() => trips.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  type: text('type').notNull(),
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  resolved: boolean('resolved').notNull().default(false),
  createdAt: createdAt(),
}, (t) => [index('safety_open_idx').on(t.resolved, t.createdAt)]);

export type User = typeof users.$inferSelect;
export type Trip = typeof trips.$inferSelect;
export type Quote = typeof quotes.$inferSelect;
export type PricingRule = typeof pricingRules.$inferSelect;
export type Promotion = typeof promotions.$inferSelect;
export type TripStatus = (typeof tripStatusEnum.enumValues)[number];
export type RideCategory = (typeof categoryEnum.enumValues)[number];
export type Role = (typeof roleEnum.enumValues)[number];

/** Firebase Cloud Messaging tokens, one row per app install. `app` says which app it is (passenger or driver). */
export const deviceTokens = pgTable('device_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  app: roleEnum('app').notNull(),
  platform: text('platform').notNull(),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
}, (t) => [index('device_tokens_user_idx').on(t.userId)]);
