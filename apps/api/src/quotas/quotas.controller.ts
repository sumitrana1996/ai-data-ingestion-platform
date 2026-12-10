import { Controller, Get } from '@nestjs/common';
import { CurrentPrincipal, RequireScope } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { QuotaService } from './quota.service.js';

@Controller('v1/quotas')
export class QuotasController {
  constructor(private readonly quotas: QuotaService) {}

  /** The organization's limits and how much of each is used. A null limit means unlimited. */
  @Get()
  @RequireScope('usage:read')
  async summary(@CurrentPrincipal() principal: Principal) {
    return { quotas: await this.quotas.summary(principal.organizationId) };
  }
}
