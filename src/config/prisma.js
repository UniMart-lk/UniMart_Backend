import { PrismaClient } from '@prisma/client';

// Prisma's default 10 second pool wait is too short for transient cold starts
// on the serverless MySQL database. Keep an explicit DATABASE_URL setting if
// one is already supplied by the deployment environment.
function getDatabaseUrl() {
  const configuredUrl = process.env.DATABASE_URL;
  if (!configuredUrl) return undefined;

  const url = new URL(configuredUrl);
  if (!url.searchParams.has('pool_timeout')) {
    url.searchParams.set('pool_timeout', '30');
  }

  return url.toString();
}

const databaseUrl = getDatabaseUrl();
const prisma = new PrismaClient(
  databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined
);

export default prisma;
