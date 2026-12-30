import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const APP_DATABASE_URL = process.env.DATABASE_URL_APP || 'postgres://v3c_app:app_124c068a4b48a4c2dfae18dd7a1f50832e2e8fd4ed3b2f4b@localhost:5433/v3c';
const AUTH_DATABASE_URL = process.env.DATABASE_URL_AUTH || 'postgres://v3c_auth:auth_c1eecdd6f86651200efce3526472b6bafe46bca6e09f4d14@localhost:5433/v3c';

// 1. Least-privileged client for standard application runtime operations (NOBYPASSRLS)
export const prismaApp = new PrismaClient({
  datasources: {
    db: { url: APP_DATABASE_URL }
  }
});

// 2. Least-privileged client for pre-authentication user and session lookups (NOBYPASSRLS)
export const prismaAuth = new PrismaClient({
  datasources: {
    db: { url: AUTH_DATABASE_URL }
  }
});

// 3. Fallback client during phased transition for unmigrated routes
const prisma = new PrismaClient();

export default prisma;