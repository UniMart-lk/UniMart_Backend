// Imported first by the rental tests, before anything from src/ loads .env.
// Points Prisma at an unreachable local address, so a query that a test forgot to replace with an in-memory
// stand-in fails instead of reaching the shared TiDB database. dotenv and Prisma never override a variable that
// is already set, so this value wins over DATABASE_URL in .env for this test process only.
process.env.DATABASE_URL = 'mysql://offline:offline@127.0.0.1:1/unimart_offline_tests';
