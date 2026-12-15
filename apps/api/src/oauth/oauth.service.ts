import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { type Principal, actorOf } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { CredentialsCipher } from '../crypto/credentials-cipher.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { OAUTH_PROVIDERS, type OAuthProvider, type OAuthSourceType, clientCredentials, enabledProviders, isOAuthSourceType } from './providers.js';

const STATE_TTL_MS = 10 * 60 * 1000;
/** A connection the user never attached to a source is deleted after this long. */
const UNUSED_CONNECTION_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

interface State {
  /** Source type (provider). */
  t: OAuthSourceType;
  /** Organization and actor that started the flow; the callback must come from the same ones. */
  o: string;
  u: string;
  /** PKCE code verifier, when the provider uses PKCE. */
  v?: string;
  exp: number;
}

/** What is stored, encrypted, as the source's credential. The worker reads `token` and renews it with `refresh_token`. */
export interface OAuthSecret {
  oauth: true;
  token: string;
  refresh_token?: string;
  /** Seconds since the epoch. Absent when the token does not expire. */
  expires_at?: number;
  account?: string;
}

@Injectable()
export class OAuthService {
  constructor(
    private readonly cipher: CredentialsCipher,
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  list(): { source_type: OAuthSourceType; label: string }[] {
    return enabledProviders(this.config).map((p) => ({ source_type: p.sourceType, label: p.label }));
  }

  /** The address providers send the user back to. It is a page of the dashboard, so the user's session proves who they are. */
  redirectUri(): string {
    return `${this.config.OAUTH_REDIRECT_BASE_URL ?? ''}/oauth/callback`;
  }

  start(principal: Principal, sourceType: string): { authorize_url: string } {
    const provider = this.provider(sourceType);
    const client = clientCredentials(provider, this.config)!;
    const verifier = provider.pkce ? randomBytes(32).toString('base64url') : undefined;
    const state: State = {
      t: provider.sourceType,
      o: principal.organizationId,
      u: actorOf(principal),
      ...(verifier ? { v: verifier } : {}),
      exp: Date.now() + STATE_TTL_MS,
    };
    const url = new URL(provider.authorizeUrl);
    const params: Record<string, string> = {
      client_id: client.clientId,
      redirect_uri: this.redirectUri(),
      // Encrypted and authenticated, so it cannot be read or forged; it also carries the PKCE verifier safely.
      state: this.cipher.encrypt(JSON.stringify(state)),
      ...provider.authorizeParams,
    };
    if (provider.scopes.length) params['scope'] = provider.scopes.join(provider.scopeSeparator);
    if (verifier) {
      params['code_challenge'] = createHash('sha256').update(verifier).digest('base64url');
      params['code_challenge_method'] = 'S256';
    }
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return { authorize_url: url.toString() };
  }

  /**
   * Finishes the flow: checks the state belongs to this caller, trades the code for tokens and stores them as an
   * unattached credential. The dashboard then creates (or reconnects) a source with `oauth_credential_id`.
   */
  async complete(principal: Principal, code: string, rawState: string) {
    const state = this.readState(rawState);
    if (state.o !== principal.organizationId || state.u !== actorOf(principal)) {
      // Someone else started this flow (for example a link opened by a different signed-in user).
      throw ApiError.badRequest('This connection was started by a different user', undefined);
    }
    const provider = this.provider(state.t);
    const secret = await this.exchange(provider, code, state.v);
    await this.deleteUnused(principal.organizationId);
    const credential = await this.prisma.connectorCredential.create({
      data: {
        organizationId: principal.organizationId,
        provider: provider.sourceType,
        encryptedSecret: this.cipher.encrypt(JSON.stringify(secret)),
      },
    });
    return { credential_id: credential.id, source_type: provider.sourceType, account: secret.account ?? null };
  }

  /**
   * Asks the provider to invalidate a stored connection so the tokens are useless even if they leaked. Best effort:
   * Notion has no revoke call, and a provider that is down must not stop the user from disconnecting.
   * Returns whether the provider confirmed it.
   */
  async revoke(sourceType: string, encryptedSecret: string): Promise<boolean> {
    if (!isOAuthSourceType(sourceType)) return false;
    let secret: OAuthSecret;
    try {
      secret = JSON.parse(this.cipher.decrypt(encryptedSecret)) as OAuthSecret;
    } catch {
      return false;
    }
    if (secret.oauth !== true) return false;
    const provider = OAUTH_PROVIDERS[sourceType];
    const client = clientCredentials(provider, this.config);
    const init = { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error' as const };
    try {
      switch (sourceType) {
        case 'google_drive': {
          // Revoking the refresh token also invalidates the access tokens issued from it.
          const res = await fetch('https://oauth2.googleapis.com/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: secret.refresh_token ?? secret.token }).toString(),
            ...init,
          });
          return res.ok;
        }
        case 'slack': {
          const res = await fetch('https://slack.com/api/auth.revoke', { method: 'POST', headers: { Authorization: `Bearer ${secret.token}` }, ...init });
          return ((await res.json()) as { ok?: unknown }).ok === true;
        }
        case 'github': {
          if (!client) return false;
          const res = await fetch(`https://api.github.com/applications/${encodeURIComponent(client.clientId)}/grant`, {
            method: 'DELETE',
            headers: {
              Authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`,
              Accept: 'application/vnd.github+json',
              'Content-Type': 'application/json',
              'User-Agent': 'ingest-platform',
            },
            body: JSON.stringify({ access_token: secret.token }),
            ...init,
          });
          return res.status === 204;
        }
        default:
          return false;
      }
    } catch {
      return false;
    }
  }

  /** Connections whose flow finished but were never used are removed so tokens do not pile up. */
  private deleteUnused(organizationId: string) {
    return this.prisma.connectorCredential.deleteMany({
      where: { organizationId, sources: { none: {} }, createdAt: { lt: new Date(Date.now() - UNUSED_CONNECTION_MS) } },
    });
  }

  private provider(sourceType: string): OAuthProvider {
    if (!isOAuthSourceType(sourceType) || !enabledProviders(this.config).some((p) => p.sourceType === sourceType)) {
      throw ApiError.badRequest(`Connect is not set up for "${sourceType}"; enter its keys manually instead`);
    }
    return OAUTH_PROVIDERS[sourceType];
  }

  private readState(raw: string): State {
    let state: State;
    try {
      state = JSON.parse(this.cipher.decrypt(raw)) as State;
    } catch {
      throw ApiError.badRequest('This connection link is invalid; start again');
    }
    if (typeof state.exp !== 'number' || state.exp < Date.now()) {
      throw ApiError.badRequest('This connection link expired; start again');
    }
    return state;
  }

  private async exchange(provider: OAuthProvider, code: string, verifier: string | undefined): Promise<OAuthSecret> {
    const client = clientCredentials(provider, this.config)!;
    const fields: Record<string, string> = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri(),
    };
    if (verifier) fields['code_verifier'] = verifier;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (provider.clientAuth === 'basic') {
      headers['Authorization'] = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`;
    } else {
      fields['client_id'] = client.clientId;
      fields['client_secret'] = client.clientSecret;
    }
    let body: string;
    if (provider.tokenBody === 'json') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(fields);
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(fields).toString();
    }
    let data: Record<string, unknown>;
    try {
      const res = await fetch(provider.tokenUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error' });
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new ApiError(HttpStatus.BAD_GATEWAY, 'oauth_unreachable', `Could not reach ${provider.label}; try again`);
    }
    const token = data['access_token'];
    // Slack and GitHub answer 200 with an error field; Google and Notion use an error status.
    if (typeof token !== 'string' || !token || data['ok'] === false || data['error']) {
      throw ApiError.badRequest(`${provider.label} did not accept the connection; start again`);
    }
    const secret: OAuthSecret = { oauth: true, token };
    if (typeof data['refresh_token'] === 'string' && data['refresh_token']) secret.refresh_token = data['refresh_token'];
    if (typeof data['expires_in'] === 'number') secret.expires_at = Math.floor(Date.now() / 1000 + data['expires_in']);
    const account = await this.accountOf(provider, data, token);
    if (account) secret.account = account;
    return secret;
  }

  /** A short label for the connected account, shown so the user knows which one they picked. Best effort. */
  private async accountOf(provider: OAuthProvider, data: Record<string, unknown>, token: string): Promise<string | undefined> {
    const text = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 200) : undefined);
    switch (provider.sourceType) {
      case 'notion':
        return text(data['workspace_name']);
      case 'slack':
        return text((data['team'] as { name?: unknown } | undefined)?.name);
      case 'google_drive': {
        // The id token comes straight from Google over TLS in this response, so reading it needs no signature check.
        const idToken = text(data['id_token']);
        try {
          const payload = JSON.parse(Buffer.from(idToken?.split('.')[1] ?? '', 'base64url').toString('utf8')) as { email?: unknown };
          return text(payload.email);
        } catch {
          return undefined;
        }
      }
      case 'github':
        try {
          const res = await fetch('https://api.github.com/user', {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ingest-platform' },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            redirect: 'error',
          });
          return text(((await res.json()) as { login?: unknown }).login);
        } catch {
          return undefined;
        }
    }
  }
}
