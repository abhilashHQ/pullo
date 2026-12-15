import type { Tenant } from '@pullo/db';

declare global {
  namespace Express {
    interface Request {
      tenant: Tenant;
    }
  }
}
