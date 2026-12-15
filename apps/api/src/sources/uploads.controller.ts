import { RateLimit } from '../common/rate-limit.js';
import { sourceWhere, viewerOf } from './source-access.js';
import { Controller, HttpCode, Inject, Param, Post, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { AuditService } from '../audit/audit.service.js';
import { CurrentPrincipal, RequireScope } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { isSupported, safeFilename, SUPPORTED_EXTENSIONS } from '../documents/filenames.js';
import { JobsService, toJobJson } from '../jobs/jobs.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { ObjectStorage } from '../storage/object-storage.js';

/** Hard cap enforced while the request streams in. The configured MAX_FILE_MB applies on top, per file. */
const HARD_FILE_LIMIT = 100 * 1024 * 1024;
const MAX_FILES_PER_REQUEST = 10;

type Upload = { originalname: string; buffer: Buffer; size: number; mimetype: string };

@Controller('v1/sources/:sourceId/files')
export class UploadsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly storage: ObjectStorage,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Stores files for an upload source and queues a sync that indexes them. Uploading a file with
   * an existing name replaces it (the old version is kept in history).
   */
  @RateLimit(30)
  @Post()
  @HttpCode(202)
  @RequireScope('sources:write')
  @UseInterceptors(FilesInterceptor('files', MAX_FILES_PER_REQUEST, { limits: { fileSize: HARD_FILE_LIMIT } }))
  async upload(
    @CurrentPrincipal() principal: Principal,
    @Param('sourceId') sourceId: string,
    @UploadedFiles() files: Upload[] | undefined,
  ) {
    const source = await this.prisma.dataSource.findFirst({
      where: { id: parse(uuid, sourceId), ...this.access.scope(principal), ...sourceWhere(viewerOf(principal)) },
      include: { pipelines: true },
    });
    if (!source) throw ApiError.notFound('Source');
    if (source.type !== 'UPLOAD') {
      throw ApiError.conflict('not_an_upload_source', 'Files can only be uploaded to a source of type "upload"');
    }
    if (!files?.length) throw ApiError.badRequest('Send at least one file in the "files" form field');

    const prefix = (source.config as { prefix: string }).prefix;
    const limit = this.config.MAX_FILE_MB * 1024 * 1024;
    const accepted: { filename: string; key: string; size: number; mimetype: string; buffer: Buffer }[] = [];
    for (const file of files) {
      const filename = safeFilename(file.originalname);
      if (!filename) throw ApiError.badRequest(`"${file.originalname}" is not a usable file name`);
      if (!isSupported(filename)) {
        throw new ApiError(415, 'unsupported_format', `"${filename}" is not supported. Supported types: ${SUPPORTED_EXTENSIONS.join(', ')}`);
      }
      if (file.size > limit) {
        throw new ApiError(413, 'file_too_large', `"${filename}" is larger than ${this.config.MAX_FILE_MB} MB`);
      }
      if (file.size === 0) throw ApiError.badRequest(`"${filename}" is empty`);
      accepted.push({ filename, key: `${prefix}${filename}`, size: file.size, mimetype: file.mimetype, buffer: file.buffer });
    }
    if (new Set(accepted.map((f) => f.key)).size !== accepted.length) {
      throw ApiError.badRequest('Two of the files have the same name');
    }

    for (const file of accepted) await this.storage.put(file.key, file.buffer, file.mimetype);
    await this.audit.record(principal, 'source.upload', `source:${source.id}`, {
      files: accepted.map((f) => ({ name: f.filename, size: f.size })),
    });

    const pipeline = source.pipelines[0];
    if (!pipeline) throw ApiError.notFound('Pipeline');
    let job = null;
    let alreadyRunning: string | null = null;
    try {
      job = (await this.jobs.enqueue(principal, { ...pipeline, projectId: source.projectId }, 'MANUAL', undefined)).job;
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'job_already_active') throw err;
      alreadyRunning = (err.details as { job_id: string }).job_id;
    }
    return {
      uploaded: accepted.map((f) => ({ filename: f.filename, size: f.size })),
      job: job ? toJobJson(job) : null,
      // A sync that was already running may have listed the bucket before these files arrived.
      // Call POST /v1/sources/{id}/sync again once it finishes to pick them up.
      resync_needed: alreadyRunning !== null,
      running_job_id: alreadyRunning,
    };
  }
}
