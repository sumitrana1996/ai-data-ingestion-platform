import 'reflect-metadata';
import { type INestApplication, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import type { AppConfig } from './config.js';

export async function createApp(
  config: AppConfig,
  configure?: (builder: ReturnType<typeof AppModule.register>) => void,
): Promise<INestApplication> {
  const module = AppModule.register(config);
  configure?.(module);
  const logger: LogLevel[] = config.NODE_ENV === 'test' ? ['error'] : ['log', 'warn', 'error'];
  const app = await NestFactory.create<NestExpressApplication>(module, { logger, bodyParser: false });
  // 6 MB so a memory export can be restored in one request. Every other JSON body is far smaller.
  app.useBodyParser('json', { limit: '6mb' });
  app.useBodyParser('urlencoded', { extended: true });
  app.enableShutdownHooks();
  // Behind a load balancer (AWS ALB) in production; trust it for client IPs.
  (app.getHttpAdapter().getInstance() as { set: (k: string, v: unknown) => void }).set('trust proxy', 1);
  return app;
}
