import { type DynamicModule, MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ApiKeysController } from './api-keys/api-keys.controller.js';
import { AuditService } from './audit/audit.service.js';
import { AuthGuard } from './auth/auth.guard.js';
import { ClerkSessionVerifier, SessionVerifier } from './auth/session-verifier.js';
import { ApiExceptionFilter } from './common/exception.filter.js';
import { requestId } from './common/request-id.middleware.js';
import { APP_CONFIG, type AppConfig } from './config.js';
import { CredentialsCipher } from './crypto/credentials-cipher.js';
import { HealthController } from './health/health.controller.js';
import { JobsController } from './jobs/jobs.controller.js';
import { JobsService } from './jobs/jobs.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { ProjectAccess } from './projects/project-access.service.js';
import { ProjectsController } from './projects/projects.controller.js';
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
      controllers: [HealthController, ProjectsController, ApiKeysController, SourcesController, JobsController],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: SessionVerifier, useClass: ClerkSessionVerifier },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        PrismaService,
        AuditService,
        CredentialsCipher,
        ProjectAccess,
        JobsService,
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(requestId).forRoutes('*');
  }
}
