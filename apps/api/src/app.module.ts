import { type DynamicModule, MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { RateLimitGuard } from './common/rate-limit.js';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ApiKeysController } from './api-keys/api-keys.controller.js';
import { AuditService } from './audit/audit.service.js';
import { AuthGuard } from './auth/auth.guard.js';
import { ClerkSessionVerifier, SessionVerifier } from './auth/session-verifier.js';
import { ApiExceptionFilter } from './common/exception.filter.js';
import { requestId } from './common/request-id.middleware.js';
import { APP_CONFIG, type AppConfig } from './config.js';
import { DocumentsController } from './documents/documents.controller.js';
import { EmbeddingProvider, createEmbeddingProvider } from './embeddings/embedding-provider.js';
import { ObjectStorage, S3ObjectStorage } from './storage/object-storage.js';
import { McpController } from './mcp/mcp.controller.js';
import { McpService } from './mcp/mcp.service.js';
import { MemoryService } from './memory/memory.service.js';
import { MemoryOpsService } from './memory/memory-ops.service.js';
import { MemoryHygieneService } from './memory/memory-hygiene.service.js';
import { MemoryController } from './memory/memory.controller.js';
import { CHAT_PROVIDER, createChatProvider } from './memory/chat-provider.js';
import { SearchController } from './search/search.controller.js';
import { SearchService } from './search/search.service.js';
import { UsageController } from './usage/usage.controller.js';
import { MetricsController } from './metrics/metrics.controller.js';
import { requestTimer } from './metrics/metrics.middleware.js';
import { MetricsService } from './metrics/metrics.service.js';
import { QuotaService } from './quotas/quota.service.js';
import { QuotasController } from './quotas/quotas.controller.js';
import { UploadsController } from './sources/uploads.controller.js';
import { CredentialsCipher } from './crypto/credentials-cipher.js';
import { HealthController } from './health/health.controller.js';
import { JobsController } from './jobs/jobs.controller.js';
import { JobsService } from './jobs/jobs.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { ProjectAccess } from './projects/project-access.service.js';
import { AccountController } from './account/account.controller.js';
import { ProjectsController } from './projects/projects.controller.js';
import { OAuthController } from './oauth/oauth.controller.js';
import { OAuthService } from './oauth/oauth.service.js';
import { SourcesController } from './sources/sources.controller.js';

/**
 * One modular monolith for release 1. Split into Nest feature modules when a
 * module grows its own providers; the boundaries are already the folders.
 */
@Module({})
export class AppModule implements NestModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        AccountController,
        ProjectsController,
        ApiKeysController,
        SourcesController,
        OAuthController,
        UploadsController,
        JobsController,
        DocumentsController,
        SearchController,
        McpController,
        MemoryController,
        UsageController,
        QuotasController,
        MetricsController,
      ],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: SessionVerifier, useClass: ClerkSessionVerifier },
        { provide: EmbeddingProvider, useFactory: () => createEmbeddingProvider(config) },
        { provide: ObjectStorage, useFactory: () => new S3ObjectStorage(config) },
        SearchService,
        McpService,
        MemoryService,
        MemoryOpsService,
        MemoryHygieneService,
        { provide: CHAT_PROVIDER, useFactory: () => createChatProvider(config) },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        PrismaService,
        AuditService,
        CredentialsCipher,
        OAuthService,
        ProjectAccess,
        JobsService,
        QuotaService,
        MetricsService,
      ],
    };
  }

  constructor(private readonly metrics: MetricsService) {}

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(requestId, requestTimer(this.metrics)).forRoutes('*');
  }
}
