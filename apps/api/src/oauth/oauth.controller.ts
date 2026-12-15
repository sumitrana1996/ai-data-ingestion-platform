import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CurrentPrincipal, RequireScope, UserOnly } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { RateLimit } from '../common/rate-limit.js';
import { parse } from '../common/validation.js';
import { OAuthService } from './oauth.service.js';

const resourcesQuery = z.object({ parent: z.string().max(100).optional() });
const completeBody = z.object({ code: z.string().min(1).max(2000), state: z.string().min(1).max(4000) });

/**
 * "Connect your account" for connectors. Only dashboard users take part: the provider sends the browser back to a
 * dashboard page, which calls `complete` with the user's own session, so a stolen link cannot attach an account.
 */
@Controller('v1/oauth')
export class OAuthController {
  constructor(
    private readonly oauth: OAuthService,
    private readonly audit: AuditService,
  ) {}

  /** The connectors that can be connected with one click on this deployment. */
  @Get('providers')
  @RequireScope('sources:read')
  providers() {
    return { data: this.oauth.list() };
  }

  /** What a connection that no source uses yet can reach, for the "choose what to index" step. */
  @Get('credentials/:id/resources')
  @UserOnly()
  @RateLimit(60)
  @RequireScope('sources:write')
  resources(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: unknown) {
    return this.oauth.listResources(principal, parse(z.string().uuid(), id), parse(resourcesQuery, query).parent);
  }

  /** Returns the provider's consent screen address for the browser to open. */
  @Post(':sourceType/start')
  @UserOnly()
  @RateLimit(30)
  @RequireScope('sources:write')
  start(@CurrentPrincipal() principal: Principal, @Param('sourceType') sourceType: string) {
    return this.oauth.start(principal, sourceType);
  }

  /** Trades the code the provider returned for tokens and keeps them encrypted until a source uses them. */
  @Post('complete')
  @UserOnly()
  @RateLimit(30)
  @RequireScope('sources:write')
  async complete(@CurrentPrincipal() principal: Principal, @Body() body: unknown) {
    const input = parse(completeBody, body);
    const result = await this.oauth.complete(principal, input.code, input.state);
    await this.audit.record(principal, 'source.oauth_connect', `credential:${result.credential_id}`, { type: result.source_type });
    return result;
  }
}
