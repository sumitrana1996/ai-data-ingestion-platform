# Connect your account (OAuth) for connectors

Instead of pasting keys, a user clicks **Connect** on Google Drive, Notion, Slack or GitHub, signs in on the provider's own page and approves read access. The platform stores the resulting tokens encrypted (the same AES-256-GCM cipher as every other credential), and the worker renews expiring tokens by itself. Manual keys keep working for every connector, and for the others (Confluence, S3, databases, REST) they are the only way.

## What you must create (one app per provider, once)

A provider shows a Connect button only when **both** of its values are set. Register this redirect URL with each provider: `<OAUTH_REDIRECT_BASE_URL>/oauth/callback`, for example `https://43-204-114-200.sslip.io/oauth/callback` on staging (a free sslip.io address; it changes if the instance restarts, so update the redirect URL in every provider and `OAUTH_REDIRECT_BASE_URL` then). For local development use `http://localhost:3001/oauth/callback`.

| Provider | Create at | Settings | Environment variables |
| --- | --- | --- | --- |
| Google Drive | Google Cloud console, APIs & Services: enable the Drive API, set up the OAuth consent screen, create an **OAuth client ID** of type *Web application* | Authorized redirect URI as above. Scopes: `drive.readonly`, `openid`, `email`. While the app is in *Testing*, add users as test users (refresh tokens then expire after 7 days); publish it for real use. `drive.readonly` is a restricted scope, so Google requires a verification review for public use | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` |
| Notion | notion.so/my-integrations: new **public** integration | Redirect URI as above. Capabilities: read content | `NOTION_OAUTH_CLIENT_ID`, `NOTION_OAUTH_CLIENT_SECRET` |
| Slack | api.slack.com/apps: new app | OAuth & Permissions: redirect URL as above, bot scopes `channels:read`, `channels:history`, `groups:read`, `groups:history`, `users:read`. To let any workspace install it, turn on *Manage distribution*. The bot must still be invited to each channel to index | `SLACK_OAUTH_CLIENT_ID`, `SLACK_OAUTH_CLIENT_SECRET` |
| GitHub | github.com/settings/developers: new **OAuth App** | Authorization callback URL as above. The app asks for the `repo` scope, because OAuth Apps cannot request read-only access to private repositories (the token can read and write). Users who want read-only access can still use a fine-grained token manually | `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` |

Set on the **API and the worker** (the worker uses the client id and secret to renew tokens): the eight `*_OAUTH_CLIENT_*` variables. Set on the **API only**: `OAUTH_REDIRECT_BASE_URL`. `docker-compose.yml` and `.env.example` already pass them through.

## After you press Connect

Connecting only proves who you are; nothing is indexed until a **source** exists. When the provider sends you back, the dashboard creates the source for you, named after the provider and account, and the first sync starts straight away, then repeats daily. Drive indexes your whole My Drive and GitHub every repository the account can read (up to 50). To narrow either, use "Use a key or token instead" and name a folder or repositories. If Drive still shows no documents, check that the **Google Drive API** is enabled in the same Google Cloud project as the OAuth client.

## How it works

1. The dashboard calls `POST /v1/oauth/<type>/start`; the API returns the provider's consent address, with an encrypted, expiring (10 minutes) `state` that records the organization and user, plus a PKCE challenge for Google.
2. The provider redirects the browser to `<OAUTH_REDIRECT_BASE_URL>/oauth/callback?code=...&state=...`, a dashboard page. Because it runs in the user's own signed-in session, it calls `POST /v1/oauth/complete`; the API refuses a state started by a different user, so a forged link cannot attach someone else's account.
3. The API exchanges the code for tokens and keeps them as an unattached credential (deleted after an hour if unused). The dashboard then creates the source with `oauth_credential_id` instead of `credential`.
4. The stored secret is `{"oauth": true, "token", "refresh_token"?, "expires_at"?, "account"?}`. Before a job runs, the worker renews a token that expires within 10 minutes (under a row lock, so single-use refresh tokens are not spent twice) and saves the new secret. Notion tokens and GitHub or Slack tokens without token rotation do not expire.
5. If the provider refuses renewal (access revoked), the job fails with `oauth_reconnect_needed`, the source is paused and the dashboard shows **Reconnect**, which repeats steps 1 to 3 and resumes the source (`PATCH /v1/sources/:id` with `oauth_credential_id`).

Tokens are never returned by the API; sources report only `connection: {type: "oauth" | "manual", account}`. Deleting a source deletes its stored tokens (the provider-side grant is not revoked; users can remove the app from their provider account settings).
