import type { Tenant } from '@vouch/db';

declare global {
  namespace Express {
    interface Request {
      tenant: Tenant;
    }
  }
}
