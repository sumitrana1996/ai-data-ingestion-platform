import { QuotaService } from '../quotas/quota.service.js';
import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Logger, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CurrentPrincipal, RequireScope, UserOnly } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { ObjectStorage } from '../storage/object-storage.js';
import { CredentialsCipher } from '../crypto/credentials-cipher.js';
import type { ConnectorCredential, DataSource, Pipeline, Prisma } from '../generated/prisma/client.js';
import { ACTIVE_STATUSES, JobsService, toJobJson } from '../jobs/jobs.service.js';
import { OAuthService } from '../oauth/oauth.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { sourceWhere, viewerOf } from './source-access.js';

const fieldPath = /^[A-Za-z0-9_.\-[\]$]*$/;
const headerToken = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const forbiddenHeaders = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);
const identifier = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const schedule = z.number().int().min(5).max(7 * 24 * 60).nullable().optional();

const createBody = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('upload'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
  }),
  z.object({
    type: z.literal('s3'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    config: z.object({
      bucket: z.string().min(3).max(63),
      prefix: z.string().max(1024).default(''),
      region: z.string().min(1).max(32),
      /** Only for S3-compatible stores such as SeaweedFS or Cloudflare R2; leave unset for AWS. */
      endpoint: z.string().url().optional(),
    }),
    /** Omit to use the platform's own IAM role with a bucket policy granting access. */
    credential: z
      .object({ access_key_id: z.string().min(1), secret_access_key: z.string().min(1) })
      .optional(),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('postgres'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    config: z.object({
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1).max(65535).default(5432),
      database: z.string().min(1).max(63),
      schema: z.string().regex(identifier).default('public'),
      table: z.string().regex(identifier),
      id_column: z.string().regex(identifier),
      /** Columns whose text is indexed, in order. Each row becomes one searchable document. */
      text_columns: z.array(z.string().regex(identifier)).min(1).max(20),
      title_column: z.string().regex(identifier).optional(),
      sslmode: z.enum(['require', 'verify-ca', 'verify-full']).default('require'),
      /** Set a watermark column (a timestamp or increasing number that changes whenever a row does) to read only changed rows. */
      watermark_column: z.string().regex(identifier).optional(),
      sync_mode: z.enum(['full', 'incremental']).optional(),
      /** Incremental syncs cannot see deleted rows, so a full pass runs this often (hours) to catch them. */
      full_refresh_hours: z.number().int().min(1).max(168).default(24),
    }).refine((c) => c.sync_mode !== 'incremental' || !!c.watermark_column, { message: 'Incremental sync needs a watermark_column', path: ['watermark_column'] }),
    /** Use a read-only database user. */
    credential: z.object({ username: z.string().min(1), password: z.string().min(1) }),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('mysql'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    config: z.object({
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1).max(65535).default(3306),
      database: z.string().regex(identifier),
      table: z.string().regex(identifier),
      id_column: z.string().regex(identifier),
      text_columns: z.array(z.string().regex(identifier)).min(1).max(20),
      title_column: z.string().regex(identifier).optional(),
    }),
    /** Use a read-only database user. */
    credential: z.object({ username: z.string().min(1), password: z.string().min(1) }),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('notion'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    /** Notion indexes every page shared with the integration, so there is little to configure. */
    config: z.object({ max_pages: z.number().int().min(1).max(50_000).optional() }).default({}),
    /** An internal integration token from notion.so/my-integrations. */
    credential: z.object({ token: z.string().min(10) }).optional(),
    /** Instead of `credential`: a connection made with the Connect button (POST /v1/oauth/complete). */
    oauth_credential_id: uuid.optional(),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('confluence'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    /** The Confluence Cloud site address, for example https://acme.atlassian.net/wiki. */
    config: z.object({
      base_url: z.string().url().max(500),
      space_keys: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
      max_pages: z.number().int().min(1).max(50_000).optional(),
    }),
    /** The account email and an API token from id.atlassian.com. */
    credential: z.object({ email: z.string().email().max(320), api_token: z.string().min(8).max(500) }),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('google_drive'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    /** The folder to index; share it with the service account's email address. */
    config: z.object({
      folder_id: z.union([z.literal('root'), z.string().regex(/^[A-Za-z0-9_-]{5,100}$/)]),
      max_files: z.number().int().min(1).max(50_000).optional(),
    }),
    /** Only the two fields we use from a service account key file; its other fields are not stored. */
    credential: z.object({
      client_email: z.string().email().max(320),
      private_key: z.string().min(100).max(10_000).includes('PRIVATE KEY'),
    }).optional(),
    /** Instead of `credential`: a connection made with the Connect button (POST /v1/oauth/complete). */
    oauth_credential_id: uuid.optional(),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('slack'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    /** Without channel_ids, every channel the bot has been invited to is indexed. */
    config: z
      .object({
        channel_ids: z.array(z.string().regex(/^[CG][A-Z0-9]{2,20}$/)).max(500).optional(),
        days: z.number().int().min(1).max(365).optional(),
        max_messages: z.number().int().min(1).max(200_000).optional(),
      })
      .default({}),
    /** A bot token (xoxb-...) from the Slack app. */
    credential: z.object({ token: z.string().min(10).max(500) }).optional(),
    /** Instead of `credential`: a connection made with the Connect button (POST /v1/oauth/complete). */
    oauth_credential_id: uuid.optional(),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('github'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    config: z.object({
      repos: z.array(z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)).max(50),
      /** With an empty `repos`: index the repositories the connected account can read. */
      all_repos: z.boolean().optional(),
      include: z.array(z.enum(['docs', 'issues'])).min(1).max(2).optional(),
      /** For GitHub Enterprise Server, for example https://github.example.com/api/v3. */
      api_url: z.string().url().max(500).optional(),
      max_items: z.number().int().min(1).max(100_000).optional(),
    }).refine((c) => c.repos.length > 0 || c.all_repos === true, { message: 'Name at least one repository, or set all_repos', path: ['repos'] }),
    /** A personal access token with read access to the repositories. */
    credential: z.object({ token: z.string().min(10).max(500) }).optional(),
    /** Instead of `credential`: a connection made with the Connect button (POST /v1/oauth/complete). */
    oauth_credential_id: uuid.optional(),
    schedule_minutes: schedule,
  }),
  z.object({
    type: z.literal('rest'),
    project_id: uuid.optional(),
    name: z.string().trim().min(1).max(100),
    config: z.object({
      /** HTTPS endpoint returning JSON. Credentials go in `credential`, never in the URL. */
      url: z.string().url().max(2000).refine((u) => u.startsWith('https://'), 'URL must use https'),
      /** Dotted path to the list of records in the response; leave empty if the response is the list. */
      items_path: z.string().max(200).regex(fieldPath).default(''),
      id_field: z.string().regex(fieldPath).min(1),
      text_fields: z.array(z.string().regex(fieldPath).min(1)).min(1).max(20),
      title_field: z.string().regex(fieldPath).min(1).optional(),
      params: z.record(z.string().max(200), z.string().max(1000)).refine((p) => Object.keys(p).length <= 20).optional(),
      pagination: z
        .discriminatedUnion('type', [
          z.object({ type: z.literal('none') }),
          z.object({
            type: z.literal('page'),
            page_param: z.string().regex(headerToken).default('page'),
            start: z.number().int().min(0).max(1).default(1),
            size_param: z.string().regex(headerToken).optional(),
            size: z.number().int().min(1).max(1000).optional(),
          }),
          z.object({
            type: z.literal('cursor'),
            cursor_param: z.string().regex(headerToken).default('cursor'),
            next_cursor_path: z.string().regex(fieldPath).min(1),
          }),
        ])
        .default({ type: 'none' }),
    }),
    /** Optional: public APIs need none. */
    credential: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('bearer'), token: z.string().min(1) }),
        z.object({
          type: z.literal('header'),
          name: z.string().regex(headerToken).refine((n) => !forbiddenHeaders.has(n.toLowerCase())),
          value: z.string().min(1),
        }),
        z.object({ type: z.literal('basic'), username: z.string().min(1), password: z.string().min(1) }),
      ])
      .optional(),
    schedule_minutes: schedule,
  }),
]);

const SOURCE_TYPE = { upload: 'UPLOAD', s3: 'S3', postgres: 'POSTGRES', rest: 'REST', mysql: 'MYSQL', notion: 'NOTION', confluence: 'CONFLUENCE', google_drive: 'GOOGLE_DRIVE', slack: 'SLACK', github: 'GITHUB' } as const;

/** `delete_data`: also remove the indexed documents (and the source with them); otherwise they stay searchable. */
const disconnectBody = z.object({ delete_data: z.boolean().default(false) }).default({ delete_data: false });

const listQuery = z.object({ project_id: uuid.optional() });

/** Credential schema of each source type, taken from the create schema so both always agree. */
const credentialSchemas = new Map<string, z.ZodType>(
  createBody.options.flatMap((option) => {
    const shape = option.shape as Record<string, z.ZodType | undefined>;
    const type = (option.shape.type as z.ZodLiteral<string>).value;
    return shape['credential'] ? [[type, shape['credential']] as [string, z.ZodType]] : [];
  }),
);

/** Config schema of each source type, taken from the create schema so both always agree. */
const configSchemas = new Map<string, z.ZodType>(
  createBody.options.flatMap((option) => {
    const shape = option.shape as Record<string, z.ZodType | undefined>;
    const type = (option.shape.type as z.ZodLiteral<string>).value;
    return shape['config'] ? [[type, shape['config']] as [string, z.ZodType]] : [];
  }),
);

const updateBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** Minutes between scheduled syncs; null stops scheduled syncs. */
    schedule_minutes: z.number().int().min(5).max(7 * 24 * 60).nullable(),
    /** PAUSED stops scheduled and manual syncs; ACTIVE resumes them. */
    status: z.enum(['ACTIVE', 'PAUSED']),
    /** Replaces the whole configuration (bucket, table, URL and so on), in the same shape as when the source was created. */
    config: z.record(z.string(), z.unknown()),
    /** Replaces the stored credential, in the same shape as when the source was created. */
    credential: z.unknown(),
    /** Reconnect: replaces the stored credential with a new connection made with the Connect button, and resumes the source. */
    oauth_credential_id: uuid,
  })
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Send at least one field to change');

const accessBody = z
  .object({
    visibility: z.enum(['project', 'restricted']),
    /** Members who may retrieve a restricted source, besides owners and admins. Ignored for "project". */
    member_ids: z.array(uuid).max(500).default([]),
  })
  .strict();

type SourceWithPipeline = DataSource & { pipelines: Pipeline[]; credential?: ConnectorCredential | null };

/** How the source signs in, for the Connections tab. Reads the account label from the encrypted secret; never returns tokens. */
function connectionOf(s: SourceWithPipeline, cipher: CredentialsCipher) {
  if (!s.credential) return null;
  try {
    const secret = JSON.parse(cipher.decrypt(s.credential.encryptedSecret)) as { oauth?: boolean; account?: unknown };
    return secret.oauth === true
      ? { type: 'oauth' as const, account: typeof secret.account === 'string' ? secret.account : null }
      : { type: 'manual' as const, account: null };
  } catch {
    return null;
  }
}

/** Dashboard members see a source's name, type, health and schedule, not how it connects (hosts, buckets, URLs, account). */
function readOnlyView(principal: Principal): boolean {
  return principal.kind === 'user' && !principal.scopes.includes('sources:write');
}

function toSourceJson(s: SourceWithPipeline, cipher: CredentialsCipher, redact = false) {
  const pipeline = s.pipelines[0];
  return {
    id: s.id,
    project_id: s.projectId,
    type: s.type.toLowerCase(),
    name: s.name,
    config: redact ? {} : s.config,
    connector_version: s.connectorVersion,
    has_credential: s.credentialId !== null,
    connection: redact ? null : connectionOf(s, cipher),
    status: s.status,
    visibility: s.visibility.toLowerCase(),
    status_reason: s.statusReason,
    pipeline: pipeline
      ? { id: pipeline.id, schedule_minutes: pipeline.scheduleMinutes, next_run_at: pipeline.nextRunAt?.toISOString() ?? null }
      : null,
    created_at: s.createdAt.toISOString(),
  };
}

@Controller('v1/sources')
export class SourcesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly cipher: CredentialsCipher,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly storage: ObjectStorage,
    private readonly quotas: QuotaService,
    private readonly oauth: OAuthService,
    @Inject(APP_CONFIG) private readonly appConfig: AppConfig,
  ) {}

  @Post()
  @RequireScope('sources:write')
  async create(@CurrentPrincipal() principal: Principal, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const input = parse(createBody, body);
    const project = await this.access.resolve(principal, input.project_id);
    await this.quotas.assert(project.organizationId, 'sources');

    const source = await this.prisma.$transaction(async (tx) => {
      const oauthId = 'oauth_credential_id' in input ? input.oauth_credential_id : undefined;
      if (oauthId && input.type !== 'upload' && 'credential' in input && input.credential) {
        throw ApiError.badRequest('Send either credential or oauth_credential_id, not both');
      }
      if (['notion', 'google_drive', 'slack', 'github'].includes(input.type) && !oauthId && !('credential' in input && input.credential)) {
        throw ApiError.badRequest('Send a credential, or connect the account first and send oauth_credential_id');
      }
      const credential = oauthId
        ? await this.claimOAuthCredential(tx, project.organizationId, oauthId, input.type)
        : input.type !== 'upload' && input.credential
          ? await tx.connectorCredential.create({
              data: {
                organizationId: project.organizationId,
                provider: input.type,
                encryptedSecret: this.cipher.encrypt(JSON.stringify(input.credential)),
              },
            })
          : null;
      const scheduleMinutes = input.type === 'upload' ? null : (input.schedule_minutes ?? null);
      const sourceId = randomUUID();
      // Uploaded files live in the platform bucket under a per-source prefix; the worker syncs them like any S3 source.
      const uploadConfig = {
        bucket: this.storage.bucket,
        prefix: `uploads/${project.organizationId}/${sourceId}/`,
        region: this.appConfig.S3_REGION,
        ...(this.appConfig.S3_ENDPOINT ? { endpoint: this.appConfig.S3_ENDPOINT } : {}),
      };
      const created = await tx.dataSource.create({
        data: {
          id: sourceId,
          organizationId: project.organizationId,
          projectId: project.id,
          type: SOURCE_TYPE[input.type],
          name: input.name,
          config: input.type === 'upload' ? uploadConfig : input.config,
          credentialId: credential?.id,
          pipelines: {
            create: {
              organizationId: project.organizationId,
              name: 'default',
              scheduleMinutes,
              nextRunAt: scheduleMinutes ? new Date() : null,
            },
          },
        },
        include: { pipelines: true, credential: true },
      });
      await this.audit.record(principal, 'source.create', `source:${created.id}`, { type: input.type }, tx);
      return created;
    });
    res.status(201);
    return toSourceJson(source, this.cipher);
  }

  @Get()
  @RequireScope('sources:read')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: unknown) {
    const { project_id } = parse(listQuery, query);
    const where = { ...this.access.scope(principal), ...sourceWhere(viewerOf(principal)), ...(project_id ? { projectId: project_id } : {}) };
    if (principal.kind === 'api_key' && project_id && project_id !== principal.projectId) return { data: [] };
    const sources = await this.prisma.dataSource.findMany({
      where,
      include: { pipelines: true, credential: true },
      orderBy: { createdAt: 'asc' },
    });
    const redact = readOnlyView(principal);
    return { data: sources.map((s) => toSourceJson(s, this.cipher, redact)) };
  }

  @Get(':sourceId')
  @RequireScope('sources:read')
  async get(@CurrentPrincipal() principal: Principal, @Param('sourceId') sourceId: string) {
    return toSourceJson(await this.load(principal, sourceId), this.cipher, readOnlyView(principal));
  }

  /** Who can retrieve this source: everyone in the project, or only the listed members (owners and admins always can). */
  @Get(':sourceId/access')
  @UserOnly()
  @RequireScope('sources:write')
  async getAccess(@CurrentPrincipal() principal: Principal, @Param('sourceId') sourceId: string) {
    const source = await this.load(principal, sourceId);
    return this.accessJson(source.id, source.visibility, source.organizationId);
  }

  /** Replaces the access setting. Switching back to "project" keeps no member list. */
  @Put(':sourceId/access')
  @UserOnly()
  @RequireScope('sources:write')
  async setAccess(@CurrentPrincipal() principal: Principal, @Param('sourceId') sourceId: string, @Body() body: unknown) {
    const input = parse(accessBody, body);
    const source = await this.load(principal, sourceId);
    const memberIds = input.visibility === 'restricted' ? [...new Set(input.member_ids)] : [];
    if (memberIds.length) {
      const known = await this.prisma.membership.findMany({
        where: { organizationId: source.organizationId, userId: { in: memberIds } },
        select: { userId: true },
      });
      const found = new Set(known.map((m) => m.userId));
      const unknown = memberIds.filter((id) => !found.has(id));
      if (unknown.length) throw ApiError.badRequest(`Not members of this organization: ${unknown.join(', ')}`);
    }
    const visibility = input.visibility === 'restricted' ? 'RESTRICTED' : 'PROJECT';
    await this.prisma.$transaction(async (tx) => {
      await tx.dataSource.update({ where: { id: source.id }, data: { visibility } });
      await tx.sourceMember.deleteMany({ where: { sourceId: source.id, userId: { notIn: memberIds } } });
      if (memberIds.length) {
        await tx.sourceMember.createMany({
          data: memberIds.map((userId) => ({ organizationId: source.organizationId, sourceId: source.id, userId })),
          skipDuplicates: true,
        });
      }
      await this.audit.record(principal, 'source.access.update', `source:${source.id}`, { visibility, member_count: memberIds.length }, tx);
    });
    return this.accessJson(source.id, visibility, source.organizationId);
  }

  /** Starts a sync now. Send an Idempotency-Key header to make retries safe. */
  @Post(':sourceId/sync')
  @RequireScope('pipelines:run')
  async sync(
    @CurrentPrincipal() principal: Principal,
    @Param('sourceId') sourceId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (idempotencyKey !== undefined && !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
      throw ApiError.badRequest('Idempotency-Key must be 8 to 128 characters: letters, digits, . _ : -');
    }
    const source = await this.load(principal, sourceId);
    if (source.status === 'PAUSED') {
      throw ApiError.conflict('source_paused', 'Source is paused; fix its credentials or resume it first');
    }
    const pipeline = source.pipelines[0];
    if (!pipeline) throw ApiError.notFound('Pipeline');
    const { job, created } = await this.jobs.enqueue(
      principal,
      { ...pipeline, projectId: source.projectId },
      'MANUAL',
      idempotencyKey,
    );
    res.status(created ? 202 : 200);
    return toJobJson(job);
  }

  /**
   * Checks that the worker can reach and read this source with its saved configuration, without
   * indexing anything. Returns a job to poll: SUCCEEDED means it works, FAILED carries the reason.
   */
  @Post(':sourceId/test')
  @RequireScope('sources:write')
  async test(
    @CurrentPrincipal() principal: Principal,
    @Param('sourceId') sourceId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const source = await this.load(principal, sourceId);
    if (source.type === 'UPLOAD') {
      throw ApiError.badRequest('Upload sources have nothing to test');
    }
    const pipeline = source.pipelines[0];
    if (!pipeline) throw ApiError.notFound('Pipeline');
    const { job } = await this.jobs.enqueue(principal, { ...pipeline, projectId: source.projectId }, 'TEST', undefined);
    res.status(202);
    return toJobJson(job);
  }

  /**
   * Changes a source's name, schedule, status, settings or credential. Sending `config` replaces all of the
   * settings and restarts incremental sync from scratch; documents are reconciled by the next sync.
   */
  @Patch(':sourceId')
  @RequireScope('sources:write')
  async update(@CurrentPrincipal() principal: Principal, @Param('sourceId') sourceId: string, @Body() body: unknown) {
    const input = parse(updateBody, body);
    const source = await this.load(principal, sourceId);
    const pipeline = source.pipelines[0];
    if (!pipeline) throw ApiError.notFound('Pipeline');
    if (source.type === 'UPLOAD' && input.schedule_minutes) {
      throw ApiError.badRequest('Upload sources are synced when files are uploaded; they have no schedule');
    }
    let config: unknown;
    if (input.config !== undefined) {
      const schema = configSchemas.get(source.type.toLowerCase());
      if (!schema) throw ApiError.badRequest('Upload sources have no settings to change');
      config = parse(schema, input.config);
    }
    if (input.oauth_credential_id !== undefined && input.credential !== undefined) {
      throw ApiError.badRequest('Send either credential or oauth_credential_id, not both');
    }
    let credential: unknown;
    if (input.credential !== undefined) {
      const schema = credentialSchemas.get(source.type.toLowerCase());
      if (!schema) throw ApiError.badRequest('This source type has no credential');
      credential = parse(schema, input.credential);
    }

    await this.prisma.$transaction(async (tx) => {
      const data: Record<string, unknown> = {};
      if (input.name !== undefined) data['name'] = input.name;
      if (input.status !== undefined) {
        data['status'] = input.status;
        data['statusReason'] = input.status === 'PAUSED' ? 'Paused by a user' : null;
      }
      if (config !== undefined) {
        data['config'] = config;
        // Checkpoints (such as an incremental watermark) belong to the old settings, so the next sync starts afresh.
        await tx.sourceSyncState.deleteMany({ where: { sourceId: source.id } });
      }
      if (input.oauth_credential_id !== undefined) {
        const fresh = await this.claimOAuthCredential(tx, source.organizationId, input.oauth_credential_id, source.type.toLowerCase());
        data['credentialId'] = fresh.id;
        // The old connection is no longer used by anything.
        if (source.credentialId) await tx.connectorCredential.deleteMany({ where: { id: source.credentialId } });
        // A revoked connection pauses the source; a fresh one starts it again.
        if (source.status === 'PAUSED' && input.status === undefined) {
          data['status'] = 'ACTIVE';
          data['statusReason'] = null;
        }
      }
      if (credential !== undefined) {
        const encryptedSecret = this.cipher.encrypt(JSON.stringify(credential));
        if (source.credentialId) {
          await tx.connectorCredential.update({ where: { id: source.credentialId }, data: { encryptedSecret } });
        } else {
          const created = await tx.connectorCredential.create({
            data: { organizationId: source.organizationId, provider: source.type.toLowerCase(), encryptedSecret },
          });
          data['credentialId'] = created.id;
        }
      }
      if (Object.keys(data).length > 0) await tx.dataSource.update({ where: { id: source.id }, data });
      if (input.schedule_minutes !== undefined) {
        await tx.pipeline.update({
          where: { id: pipeline.id },
          data: { scheduleMinutes: input.schedule_minutes, nextRunAt: input.schedule_minutes ? new Date() : null },
        });
      }
      await this.audit.record(
        principal,
        'source.update',
        `source:${source.id}`,
        { fields: Object.keys(input), config_changed: config !== undefined, credential_replaced: credential !== undefined || input.oauth_credential_id !== undefined },
        tx,
      );
    });
    return toSourceJson(await this.load(principal, sourceId), this.cipher);
  }

  /**
   * Removes a source with its pipeline, jobs, documents, chunks and embeddings, its stored credential and,
   * for upload sources, the uploaded files. Running jobs are cancelled first.
   */
  @Delete(':sourceId')
  @HttpCode(204)
  @RequireScope('sources:write')
  async remove(@CurrentPrincipal() principal: Principal, @Param('sourceId') sourceId: string): Promise<void> {
    await this.destroy(principal, await this.load(principal, sourceId), 'source.delete');
  }

  /**
   * Removes a connector: the stored credential is deleted and, for connected accounts, the provider is asked to
   * revoke the token. Then either the source and all its indexed documents are deleted (`delete_data: true`), or the
   * source is paused and kept with its documents, which stay searchable until a new account is connected or the source is deleted.
   */
  @Post(':sourceId/disconnect')
  @RequireScope('sources:write')
  async disconnect(@CurrentPrincipal() principal: Principal, @Param('sourceId') sourceId: string, @Body() body: unknown) {
    const input = parse(disconnectBody, body ?? {});
    const source = await this.load(principal, sourceId);
    const revoked = source.credential ? await this.oauth.revoke(source.type.toLowerCase(), source.credential.encryptedSecret) : false;
    if (input.delete_data) {
      await this.destroy(principal, source, 'source.disconnect', { delete_data: true, revoked });
      return { deleted: true, revoked, source: null };
    }
    await this.prisma.$transaction(async (tx) => {
      await this.cancelJobs(tx, source);
      await tx.dataSource.update({ where: { id: source.id }, data: { status: 'PAUSED', statusReason: 'Disconnected by a user', credentialId: null } });
      if (source.credentialId) await tx.connectorCredential.deleteMany({ where: { id: source.credentialId } });
      await this.audit.record(principal, 'source.disconnect', `source:${source.id}`, { type: source.type.toLowerCase(), delete_data: false, revoked }, tx);
    });
    return { deleted: false, revoked, source: toSourceJson(await this.load(principal, sourceId), this.cipher) };
  }

  private cancelJobs(tx: Prisma.TransactionClient, source: SourceWithPipeline) {
    return tx.ingestionJob.updateMany({
      where: { pipelineId: { in: source.pipelines.map((p) => p.id) }, status: { in: [...ACTIVE_STATUSES] } },
      data: { status: 'CANCELLED', finishedAt: new Date(), leaseOwner: null, leaseUntil: null },
    });
  }

  private async destroy(principal: Principal, source: SourceWithPipeline, action: string, extra: Record<string, unknown> = {}): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.cancelJobs(tx, source);
      await tx.dataSource.delete({ where: { id: source.id } });
      if (source.credentialId) await tx.connectorCredential.deleteMany({ where: { id: source.credentialId } });
      await this.audit.record(principal, action, `source:${source.id}`, { type: source.type.toLowerCase(), ...extra }, tx);
    });
    if (source.type === 'UPLOAD') {
      const prefix = (source.config as { prefix?: string }).prefix;
      if (prefix) {
        try {
          await this.storage.deletePrefix(prefix);
        } catch (err) {
          // The source is already gone; leftover files are harmless but worth knowing about.
          new Logger('Sources').warn(`Could not delete uploaded files for ${source.id}: ${(err as Error).message}`);
        }
      }
    }
  }

  /** Takes a connection made with the Connect button (not yet used by any source) for the given source type. */
  private async claimOAuthCredential(tx: Prisma.TransactionClient, organizationId: string, id: string, type: string) {
    const found = await tx.connectorCredential.findFirst({
      where: { id, organizationId, provider: type, sources: { none: {} } },
    });
    if (!found) throw ApiError.badRequest('That connection was not found, has expired or is already used; connect again');
    return found;
  }

  private async accessJson(sourceId: string, visibility: 'PROJECT' | 'RESTRICTED', organizationId: string) {
    const rows = await this.prisma.sourceMember.findMany({
      where: { sourceId },
      include: { user: true },
      orderBy: { createdAt: 'asc' },
    });
    const roles = await this.prisma.membership.findMany({
      where: { organizationId, userId: { in: rows.map((r) => r.userId) } },
      select: { userId: true, role: true },
    });
    const roleOf = new Map(roles.map((r) => [r.userId, r.role.toLowerCase()]));
    return {
      source_id: sourceId,
      visibility: visibility.toLowerCase(),
      members: rows.map((r) => ({ user_id: r.userId, email: r.user.email, name: r.user.name, role: roleOf.get(r.userId) ?? null })),
    };
  }

  private async load(principal: Principal, sourceId: string): Promise<SourceWithPipeline> {
    const source = await this.prisma.dataSource.findFirst({
      where: { id: parse(uuid, sourceId), ...this.access.scope(principal), ...sourceWhere(viewerOf(principal)) },
      include: { pipelines: true, credential: true },
    });
    if (!source) throw ApiError.notFound('Source');
    return source;
  }
}
