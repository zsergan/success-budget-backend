import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger, LoggerErrorInterceptor } from 'nestjs-pino';

import { AppModule } from './app.module';
import { configureApp, isSwaggerEnabled } from './app.config';
import type { EnvironmentVariables } from './config/env.validation';
import { DELETION_SESSION_SECURITY } from './modules/account-deletion/account-deletion.controller';
import { DELETION_TOKEN_HEADER } from './modules/account-deletion/account-deletion.constants';

async function bootstrap() {
  // bufferLogs holds Nest's own bootstrap-time log lines until useLogger()
  // below wires up pino, so they go through it too instead of the default
  // console logger.
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  // Surfaces the real stack trace/error class on the pino `err` property for
  // caught exceptions - without it pino-http logs a generic HttpException
  // wrapper instead of the actual error that was thrown.
  app.useGlobalInterceptors(new LoggerErrorInterceptor());
  app.enableShutdownHooks();
  configureApp(app);

  const configService = app.get<ConfigService<EnvironmentVariables, true>>(ConfigService);

  if (isSwaggerEnabled(configService)) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Success Budget API')
      .setDescription(
        'Budget tracking API for personal and shared spaces - transactions, categories, statistics and spending limits.',
      )
      .setVersion('1.0')
      .addBearerAuth()
      .addApiKey({ type: 'apiKey', in: 'header', name: DELETION_TOKEN_HEADER }, DELETION_SESSION_SECURITY)
      .build();
    const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, swaggerDocument);
  }

  const port = configService.get('PORT', { infer: true }) ?? 3000;
  // 0.0.0.0, not the default loopback-only binding - a container's health
  // check and any reverse proxy connect from outside this network
  // namespace, not from localhost inside it.
  await app.listen(port, '0.0.0.0');
}
bootstrap();
