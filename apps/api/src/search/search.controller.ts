import { QuotaService } from '../quotas/quota.service.js';
import { RateLimit } from '../common/rate-limit.js';
import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, RequireScope } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { SearchService } from './search.service.js';
import { Inject } from '@nestjs/common';
import { CHAT_PROVIDER, type ChatProvider } from '../memory/chat-provider.js';
import { viewerOf } from '../sources/source-access.js';
import { ANSWER_SYSTEM, buildAnswerPrompt, citedNumbers } from './answer.js';

const body = z.object({
  query: z.string().trim().min(1).max(2000),
  top_k: z.number().int().min(1).max(20).default(5),
  project_id: uuid.optional(),
  filters: z
    .object({
      source_ids: z.array(uuid).max(20).optional(),
      source_types: z.array(z.enum(['upload', 's3', 'postgres', 'rest', 'mysql', 'notion', 'confluence', 'google_drive', 'slack', 'github'])).max(10).optional(),
    })
    .optional(),
});

const chatBody = z.object({
  query: z.string().trim().min(1).max(2000),
  project_id: uuid.optional(),
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) })).max(6).default([]),
});

@Controller('v1/search')
export class SearchController {
  constructor(
    private readonly access: ProjectAccess,
    private readonly search: SearchService,
    private readonly prisma: PrismaService,
    private readonly quotas: QuotaService,
    @Inject(CHAT_PROVIDER) private readonly chat: ChatProvider | null,
  ) {}

  @RateLimit(120)
  @Post()
  @HttpCode(200)
  @RequireScope('search:query')
  async query(@CurrentPrincipal() principal: Principal, @Body() raw: unknown, @Req() req: Request) {
    const input = parse(body, raw);
    const project = await this.access.resolve(principal, input.project_id);
    await this.quotas.assert(project.organizationId, 'searches_per_month');
    const results = await this.search.search({
      organizationId: project.organizationId,
      projectId: project.id,
      query: input.query,
      topK: input.top_k,
      viewer: viewerOf(principal),
      sourceIds: input.filters?.source_ids,
      sourceTypes: input.filters?.source_types?.map((t) => ({ upload: 'UPLOAD', s3: 'S3', postgres: 'POSTGRES', rest: 'REST', mysql: 'MYSQL', notion: 'NOTION', confluence: 'CONFLUENCE', google_drive: 'GOOGLE_DRIVE', slack: 'SLACK', github: 'GITHUB' } as const)[t]),
    });
    await this.prisma.usageRecord.create({
      data: {
        organizationId: project.organizationId,
        projectId: project.id,
        metric: 'searches',
        quantity: 1n,
        idempotencyKey: `search:${getRequestId(req)}`,
      },
    });
    return { request_id: getRequestId(req), results };
  }

  /**
   * Chat search: runs hybrid search over the whole project (no source choice) and, when a chat model is
   * configured, writes an answer that cites the passages. Without one it returns just the passages.
   */
  @RateLimit(60)
  @Post('chat')
  @HttpCode(200)
  @RequireScope('search:query')
  async chatSearch(@CurrentPrincipal() principal: Principal, @Body() raw: unknown, @Req() req: Request) {
    const input = parse(chatBody, raw);
    const project = await this.access.resolve(principal, input.project_id);
    await this.quotas.assert(project.organizationId, 'searches_per_month');
    const hits = await this.search.search({ organizationId: project.organizationId, projectId: project.id, query: input.query, topK: 6, viewer: viewerOf(principal) });
    let answer: string | null = null;
    if (this.chat && hits.length > 0) {
      try {
        answer = await this.chat.complete(ANSWER_SYSTEM, buildAnswerPrompt(input.query, hits, input.history));
      } catch {
        answer = null; // fall back to showing the passages
      }
    }
    const cited = answer ? citedNumbers(answer, hits.length) : [];
    await this.prisma.usageRecord.create({
      data: {
        organizationId: project.organizationId,
        projectId: project.id,
        metric: 'searches',
        quantity: 1n,
        idempotencyKey: `search:${getRequestId(req)}`,
      },
    });
    return {
      request_id: getRequestId(req),
      mode: answer ? 'answer' : 'passages',
      answer,
      cited,
      results: hits,
    };
  }
}
