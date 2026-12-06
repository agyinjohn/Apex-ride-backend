// Seeds fares, a live offer, an admin and demo drivers around Accra.
// Run with: npm run db:seed
import 'dotenv/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

const { pricingRules, promotions, users, drivers, vehicles } = schema;

// Fares in pesewas. Tune these against real market prices before launch.
const RULES: (typeof pricingRules.$inferInsert)[] = [
  { category: 'ECONOMY', serviceType: 'RIDE', displayName: 'Apex', description: 'Everyday rides', seats: 4, baseFare: 800, perKm: 250, perMinute: 35, minimumFare: 1500, bookingFee: 100, sortOrder: 1 },
  { category: 'COMFORT', serviceType: 'RIDE', displayName: 'Comfort', description: 'Newer cars, extra legroom', seats: 4, baseFare: 1000, perKm: 320, perMinute: 45, minimumFare: 2000, bookingFee: 100, sortOrder: 2 },
  { category: 'MOTO_DELIVERY', serviceType: 'DELIVERY', displayName: 'Send Motorbike', description: 'Small parcels, fastest', seats: 0, baseFare: 600, perKm: 180, perMinute: 20, minimumFare: 1200, bookingFee: 100, sortOrder: 3 },
  { category: 'CAR_DELIVERY', serviceType: 'DELIVERY', displayName: 'Send Car', description: 'Bigger parcels', seats: 0, baseFare: 900, perKm: 260, perMinute: 35, minimumFare: 1800, bookingFee: 100, sortOrder: 4 },
];

// Demo drivers spread around central Accra.
export const DEMO_DRIVERS = [
  { phone: '+233200000001', name: 'Kwame Mensah', make: 'Toyota', model: 'Corolla', color: 'Silver', plate: 'GR 4521-22', category: 'ECONOMY', lat: 5.5600, lng: -0.2050 },
  { phone: '+233200000002', name: 'Ama Owusu', make: 'Hyundai', model: 'Elantra', color: 'White', plate: 'GT 1180-23', category: 'ECONOMY', lat: 5.5720, lng: -0.1950 },
  { phone: '+233200000003', name: 'Yaw Boateng', make: 'Kia', model: 'Rio', color: 'Blue', plate: 'GE 7734-21', category: 'ECONOMY', lat: 5.5550, lng: -0.1820 },
  { phone: '+233200000004', name: 'Efua Asante', make: 'Toyota', model: 'Camry', color: 'Black', plate: 'GR 9902-24', category: 'COMFORT', lat: 5.5800, lng: -0.1700 },
  { phone: '+233200000005', name: 'Kofi Adjei', make: 'Honda', model: 'Accord', color: 'Grey', plate: 'GW 3310-23', category: 'COMFORT', lat: 5.6050, lng: -0.1870 },
  { phone: '+233200000006', name: 'Abena Darko', make: 'Haojue', model: 'HJ125', color: 'Red', plate: 'M-24-GR 5521', category: 'MOTO_DELIVERY', lat: 5.5650, lng: -0.2150 },
  { phone: '+233200000007', name: 'Kojo Asamoah', make: 'Suzuki', model: 'Swift', color: 'White', plate: 'GN 6620-22', category: 'CAR_DELIVERY', lat: 5.5900, lng: -0.2250 },
] as const;

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = drizzle(pool, { schema });

  for (const r of RULES) {
    await db.insert(pricingRules).values(r).onConflictDoUpdate({ target: pricingRules.category, set: r });
  }

  const existingOffer = await db.select().from(promotions);
  if (!existingOffer.length) {
    const now = new Date();
    await db.insert(promotions).values([
      { title: 'Live offer: save 20%', kind: 'PERCENT', value: 20, maxDiscount: 1500, autoApply: true, startsAt: now, endsAt: new Date(+now + 30 * 86400_000) },
      { code: 'APEXNEW', title: 'GH₵10 off your ride', kind: 'FIXED', value: 1000, autoApply: false, startsAt: now, endsAt: new Date(+now + 90 * 86400_000), usageLimit: 1000 },
    ]);
  }

  const adminPhone = process.env.SEED_ADMIN_PHONE ?? '+233200000000';
  await db.insert(users).values({ phone: adminPhone, name: 'Apex Admin', role: 'ADMIN' }).onConflictDoNothing();

  for (const d of DEMO_DRIVERS) {
    const [u] = await db.insert(users).values({ phone: d.phone, name: d.name, role: 'DRIVER', identityVerified: true, ratingSum: 49, ratingCount: 10 })
      .onConflictDoUpdate({ target: users.phone, set: { name: d.name } }).returning();
    await db.insert(drivers).values({ userId: u.id, verified: true, licenseNo: `DL-${d.phone.slice(-4)}` })
      .onConflictDoUpdate({ target: drivers.userId, set: { verified: true } });
    await db.insert(vehicles).values({ driverId: u.id, make: d.make, model: d.model, color: d.color, plate: d.plate, category: d.category })
      .onConflictDoNothing();
  }

  await pool.end();
  console.log(`Seeded fares, promotions, admin (${adminPhone}) and ${DEMO_DRIVERS.length} demo drivers`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
