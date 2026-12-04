import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';

import { getOrmConfig } from '@config/ormconfig';
import { envValidationSchema } from '@config/env.validation';
import { getLoggerConfig } from '@config/logger.config';
import { UsersModule } from '@modules/users/users.module';
import { CategoriesModule } from '@modules/categories/categories.module';
import { TransactionsModule } from '@modules/transactions/transactions.module';
import { CurrenciesModule } from '@modules/currencies/currencies.module';
import { ConfirmationCodesModule } from '@modules/confirmation-codes/confirmation-codes.module';
import { LimitsModule } from '@modules/limits/limits.module';
import { SpacesModule } from '@modules/spaces/spaces.module';
import { InvitePageModule } from '@modules/invite-page/invite-page.module';
import { DeleteAccountPageModule } from '@modules/delete-account-page/delete-account-page.module';
import { StatisticsModule } from '@modules/statistics/statistics.module';
import { HealthModule } from '@modules/health/health.module';
import { PasswordResetModule } from '@modules/password-reset/password-reset.module';
import { AccountDeletionModule } from '@modules/account-deletion/account-deletion.module';
import { RetiredRoutesModule } from '@modules/retired-routes/retired-routes.module';
import { JwtStrategy } from '@shared/strategies/jwt.strategy';
import { JwtAuthGuard } from '@shared/guards/jwt-auth.guard';
import { SchemaCheck } from './database/schema-check';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validationSchema: envValidationSchema }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: getLoggerConfig,
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: getOrmConfig,
    }),
    PassportModule,
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]),
    HealthModule,
    UsersModule,
    PasswordResetModule,
    AccountDeletionModule,
    CategoriesModule,
    TransactionsModule,
    CurrenciesModule,
    ConfirmationCodesModule,
    LimitsModule,
    SpacesModule,
    InvitePageModule,
    DeleteAccountPageModule,
    StatisticsModule,
    RetiredRoutesModule,
  ],
  controllers: [],
  providers: [
    SchemaCheck,
    JwtStrategy,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
  ],
})
export class AppModule {}
