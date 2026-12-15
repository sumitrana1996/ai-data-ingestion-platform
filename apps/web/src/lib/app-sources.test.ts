import { describe, expect, it } from 'vitest';
import { APP_SOURCES, buildAppSource, buildOAuthSource, isReadyOAuth, oauthFields, driveFolderId, isReady, parseServiceAccount, splitList } from './app-sources';

const byType = (t: string) => APP_SOURCES.find((a) => a.type === t)!;

describe('app sources', () => {
  it('builds a Notion source from a token', () => {
    expect(buildAppSource(byType('notion'), 'p1', ' Wiki ', { token: ' secret_abc ' })).toEqual({
      type: 'notion',
      project_id: 'p1',
      name: 'Wiki',
      config: {},
      credential: { token: 'secret_abc' },
      schedule_minutes: 1440,
    });
  });
  it('builds a Confluence source and splits space keys', () => {
    const values = { base_url: ' https://acme.atlassian.net/wiki ', email: 'a@b.co', api_token: 'tok', spaces: 'ENG, HR,, ' };
    expect(buildAppSource(byType('confluence'), 'p1', 'Wiki', values)).toMatchObject({
      type: 'confluence',
      config: { base_url: 'https://acme.atlassian.net/wiki', space_keys: ['ENG', 'HR'] },
      credential: { email: 'a@b.co', api_token: 'tok' },
    });
    const noSpaces = buildAppSource(byType('confluence'), 'p1', 'Wiki', { ...values, spaces: '' });
    expect(noSpaces.config).toEqual({ base_url: 'https://acme.atlassian.net/wiki' });
    expect(isReady(byType('confluence'), { ...values, spaces: '' })).toBe(true);
    expect(isReady(byType('confluence'), { ...values, email: '' })).toBe(false);
  });
  it('builds a Google Drive source from a folder link and a key file, keeping only two key fields', () => {
    const key = JSON.stringify({ client_email: 'bot@p.iam.gserviceaccount.com', private_key: 'PEM', token_uri: 'https://evil', project_id: 'x' });
    const values = { folder: 'https://drive.google.com/drive/folders/1AbC-dEf_gh?usp=sharing', key };
    const body = buildAppSource(byType('google_drive'), 'p1', 'Drive', values);
    expect(body.config).toEqual({ folder_id: '1AbC-dEf_gh' });
    expect(body.credential).toEqual({ client_email: 'bot@p.iam.gserviceaccount.com', private_key: 'PEM' });
    expect(isReady(byType('google_drive'), values)).toBe(true);
    expect(isReady(byType('google_drive'), { ...values, key: 'not json' })).toBe(false);
    expect(byType('google_drive').check?.({ ...values, key: '{"a":1}' })).toMatch(/service account/);
  });
  it('treats Drive home links as the whole drive and reads ids from ?id= links', () => {
    expect(driveFolderId('https://drive.google.com/drive/home')).toBe('root');
    expect(driveFolderId('https://drive.google.com/drive/u/0/my-drive')).toBe('root');
    expect(driveFolderId('https://drive.google.com/open?id=AbC_123')).toBe('AbC_123');
    expect(driveFolderId('')).toBe('');
  });

  it('parses folder ids and key files defensively', () => {
    expect(driveFolderId(' 1AbCdEf ')).toBe('1AbCdEf');
    expect(driveFolderId('https://drive.google.com/drive/u/0/folders/XYZ_123')).toBe('XYZ_123');
    expect(parseServiceAccount('[]')).toBeNull();
    expect(parseServiceAccount('null')).toBeNull();
    expect(parseServiceAccount('{"client_email": 1, "private_key": "k"}')).toBeNull();
  });
  it('builds a Slack source with optional channels and days', () => {
    const slack = byType('slack');
    expect(buildAppSource(slack, 'p1', 'Chat', { token: ' xoxb-123 ' }).config).toEqual({});
    const body = buildAppSource(slack, 'p1', 'Chat', { token: 'xoxb-123', channels: 'C0123ABCD, C0456EFGH', days: '14' });
    expect(body.config).toEqual({ channel_ids: ['C0123ABCD', 'C0456EFGH'], days: 14 });
    expect(body.credential).toEqual({ token: 'xoxb-123' });
    expect(isReady(slack, { token: 'xoxb-123', days: '0' })).toBe(false);
    expect(isReady(slack, { token: 'xoxb-123', days: '400' })).toBe(false);
    expect(isReady(slack, { token: 'xoxb-123', days: 'abc' })).toBe(false);
    expect(isReady(slack, { token: 'xoxb-123', days: '7' })).toBe(true);
    expect(isReady(slack, { token: '', days: '' })).toBe(false);
  });
  it('builds a GitHub source and validates repository names', () => {
    const github = byType('github');
    const body = buildAppSource(github, 'p1', 'Code', { repos: 'acme/app,\nacme/docs ', token: ' ghp_x ' });
    expect(body.config).toEqual({ repos: ['acme/app', 'acme/docs'] });
    expect(body.credential).toEqual({ token: 'ghp_x' });
    const enterprise = buildAppSource(github, 'p1', 'Code', { repos: 'a/b', token: 't', api_url: ' https://gh.example.com/api/v3 ' });
    expect(enterprise.config).toEqual({ repos: ['a/b'], api_url: 'https://gh.example.com/api/v3' });
    expect(isReady(github, { repos: 'acme/app', token: 'ghp_x' })).toBe(true);
    expect(isReady(github, { repos: 'not-a-repo', token: 'ghp_x' })).toBe(false);
    expect(isReady(github, { repos: 'a/b/c', token: 'ghp_x' })).toBe(false);
    expect(isReady(github, { repos: '', token: 'ghp_x' })).toBe(false);
  });
  it('splits lists on commas and whitespace', () => {
    expect(splitList(undefined)).toEqual([]);
    expect(splitList(' a, b\n c ,,')).toEqual(['a', 'b', 'c']);
  });
  it('is ready only when every required field is filled', () => {
    expect(isReady(byType('notion'), { token: '' })).toBe(false);
    expect(isReady(byType('notion'), { token: '  ' })).toBe(false);
    expect(isReady(byType('notion'), { token: 'secret_abc' })).toBe(true);
  });
  it('every connector has a unique type and at least one field', () => {
    expect(new Set(APP_SOURCES.map((a) => a.type)).size).toBe(APP_SOURCES.length);
    for (const a of APP_SOURCES) expect(a.fields.length).toBeGreaterThan(0);
  });
});

describe('connected accounts', () => {
  it('asks only for non-secret fields after connecting', () => {
    expect(oauthFields(byType('github')).map((f) => f.key)).toEqual(['repos', 'api_url']);
    expect(oauthFields(byType('notion'))).toEqual([]);
    expect(oauthFields(byType('google_drive')).map((f) => f.key)).toEqual(['folder']);
  });
  it('is ready without a token once the other required fields are filled', () => {
    expect(isReadyOAuth(byType('notion'), {})).toBe(true);
    expect(isReadyOAuth(byType('github'), {})).toBe(true);
    expect(isReadyOAuth(byType('github'), { repos: 'acme/docs' })).toBe(true);
    expect(isReadyOAuth(byType('github'), { repos: 'nope' })).toBe(false);
    expect(isReadyOAuth(byType('google_drive'), { folder: 'https://drive.google.com/drive/folders/abc123' })).toBe(true);
  });
  it('builds a source that refers to the connection and carries no secret', () => {
    expect(buildOAuthSource(byType('github'), 'p1', ' Docs ', { repos: 'acme/docs, acme/api' }, 'cred-1')).toEqual({
      type: 'github',
      project_id: 'p1',
      name: 'Docs',
      config: { repos: ['acme/docs', 'acme/api'] },
      oauth_credential_id: 'cred-1',
      schedule_minutes: 1440,
    });
  });

  it('lets a connected Drive or GitHub account omit the folder or repositories', () => {
    const drive = APP_SOURCES.find((a) => a.type === 'google_drive')!;
    const github = APP_SOURCES.find((a) => a.type === 'github')!;
    expect(isReadyOAuth(drive, {})).toBe(true);
    expect(isReadyOAuth(github, {})).toBe(true);
    expect(buildOAuthSource(drive, 'p1', 'D', {}, 'c1').config).toEqual({ folder_id: 'root' });
    expect(buildOAuthSource(github, 'p1', 'G', {}, 'c1').config).toEqual({ repos: [], all_repos: true });
  });
});
