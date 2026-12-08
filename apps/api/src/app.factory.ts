import 'reflect-metadata';
import { type INestApplication, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import type { AppConfig } from './config.js';

export async function createApp(
  config: AppConfig,
  configure?: (builder: ReturnType<typeof AppModule.register>) => void,
): Promise<INestApplication> {
  const module = AppModule.register(config);
  configure?.(module);
  const logger: LogLevel[] = config.NODE_ENV === 'test' ? ['error'] : ['log', 'warn', 'error'];
  const app = await NestFactory.create(module, { logger, bodyParser: true });
  app.enableShutdownHooks();
  // Behind a load balancer (AWS ALB) in production; trust it for client IPs.
  (app.getHttpAdapter().getInstance() as { set: (k: string, v: unknown) => void }).set('trust proxy', 1);
  return app;
}
