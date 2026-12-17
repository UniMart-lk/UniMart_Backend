import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

// Prisma's default pool wait is 10 seconds. TiDB Cloud can briefly take longer
// to provide a connection during cold starts or traffic spikes, so allow a
// longer wait while keeping the timeout configurable per deployment.
function getDatabaseUrl() {
  const configuredUrl = process.env.DATABASE_URL;
  if (!configuredUrl) return undefined;

  const url = new URL(configuredUrl);
  if (!url.searchParams.has('pool_timeout')) {
    const poolTimeout = Number.parseInt(process.env.DATABASE_POOL_TIMEOUT || '30', 10);
    if (Number.isInteger(poolTimeout) && poolTimeout > 0) {
      url.searchParams.set('pool_timeout', String(poolTimeout));
    }
  }

  return url.toString();
}

const databaseUrl = getDatabaseUrl();
const prisma = new PrismaClient(
  databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined
);

export default prisma;
