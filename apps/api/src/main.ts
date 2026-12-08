import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { createApp } from './app.factory.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await createApp(config);
await app.listen(config.API_PORT, '0.0.0.0');
new Logger('Bootstrap').log(`API listening on port ${config.API_PORT}`);
