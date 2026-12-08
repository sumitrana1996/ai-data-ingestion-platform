import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Principal } from './principal.js';
import type { Scope } from './scopes.js';

export const IS_PUBLIC = 'auth:public';
export const REQUIRED_SCOPE = 'auth:scope';
export const USER_ONLY = 'auth:user-only';

/** Skips authentication. Only for health checks. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** The caller must hold this scope (from its API key, or from its role for users). */
export const RequireScope = (scope: Scope) => SetMetadata(REQUIRED_SCOPE, scope);

/** Only dashboard users may call this, never API keys (for example, minting keys). */
export const UserOnly = () => SetMetadata(USER_ONLY, true);

export const CurrentPrincipal = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): Principal =>
    ctx.switchToHttp().getRequest<{ principal: Principal }>().principal,
);
