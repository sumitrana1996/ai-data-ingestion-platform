import type { AppConfig } from '../config.js';

/** The source types that can be connected with OAuth. Each is one provider app the operator registers once. */
export const OAUTH_SOURCE_TYPES = ['google_drive', 'notion', 'slack', 'github'] as const;
export type OAuthSourceType = (typeof OAUTH_SOURCE_TYPES)[number];

export interface OAuthProvider {
  sourceType: OAuthSourceType;
  label: string;
  /** Prefix of the <PREFIX>_OAUTH_CLIENT_ID / _SECRET environment variables. */
  envPrefix: 'GOOGLE' | 'NOTION' | 'SLACK' | 'GITHUB';
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  scopeSeparator: ' ' | ',';
  /** Extra query parameters on the authorize address. */
  authorizeParams: Record<string, string>;
  /** Notion wants the client id and secret as HTTP Basic; the others want them in the body. */
  clientAuth: 'basic' | 'body';
  /** Notion wants a JSON body; the others a form body. */
  tokenBody: 'json' | 'form';
  pkce: boolean;
}

export const OAUTH_PROVIDERS: Record<OAuthSourceType, OAuthProvider> = {
  google_drive: {
    sourceType: 'google_drive',
    label: 'Google',
    envPrefix: 'GOOGLE',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // Read-only Drive access, plus the email so the user can see which account is connected.
    scopes: ['https://www.googleapis.com/auth/drive.readonly', 'openid', 'email'],
    scopeSeparator: ' ',
    // offline + consent make Google return a refresh token every time, so syncs keep working past one hour.
    authorizeParams: { response_type: 'code', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' },
    clientAuth: 'body',
    tokenBody: 'form',
    pkce: true,
  },
  notion: {
    sourceType: 'notion',
    label: 'Notion',
    envPrefix: 'NOTION',
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    scopes: [],
    scopeSeparator: ' ',
    authorizeParams: { response_type: 'code', owner: 'user' },
    clientAuth: 'basic',
    tokenBody: 'json',
    pkce: false,
  },
  slack: {
    sourceType: 'slack',
    label: 'Slack',
    envPrefix: 'SLACK',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    scopes: ['channels:read', 'channels:history', 'groups:read', 'groups:history', 'users:read'],
    scopeSeparator: ',',
    authorizeParams: {},
    clientAuth: 'body',
    tokenBody: 'form',
    pkce: false,
  },
  github: {
    sourceType: 'github',
    label: 'GitHub',
    envPrefix: 'GITHUB',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    // OAuth apps cannot ask for read-only access to private repositories; `repo` is the narrowest scope that reads them.
    scopes: ['repo'],
    scopeSeparator: ' ',
    authorizeParams: {},
    clientAuth: 'body',
    tokenBody: 'form',
    pkce: false,
  },
};

export function isOAuthSourceType(value: string): value is OAuthSourceType {
  return (OAUTH_SOURCE_TYPES as readonly string[]).includes(value);
}

export function clientCredentials(
  provider: OAuthProvider,
  config: AppConfig,
): { clientId: string; clientSecret: string } | null {
  const id = config[`${provider.envPrefix}_OAUTH_CLIENT_ID`];
  const secret = config[`${provider.envPrefix}_OAUTH_CLIENT_SECRET`];
  return id && secret ? { clientId: id, clientSecret: secret } : null;
}

/** Providers the operator has configured, which only works when the redirect address is known too. */
export function enabledProviders(config: AppConfig): OAuthProvider[] {
  if (!config.OAUTH_REDIRECT_BASE_URL) return [];
  return OAUTH_SOURCE_TYPES.map((t) => OAUTH_PROVIDERS[t]).filter((p) => clientCredentials(p, config) !== null);
}
