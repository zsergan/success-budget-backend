import { Module } from '@nestjs/common';

import { MailModule } from '@modules/mail/mail.module';
import { UsersModule } from '@modules/users/users.module';
import { AccountDeletionController } from './account-deletion.controller';
import { AccountDeletionService } from './account-deletion.service';
import { AccountFinalizer } from './account-finalizer';
import { AccountDeletionWorker } from './account-deletion-worker';
import { AccountNotificationDelivery } from './account-notifications';

@Module({
  imports: [UsersModule, MailModule],
  controllers: [AccountDeletionController],
  providers: [AccountDeletionService, AccountFinalizer, AccountDeletionWorker, AccountNotificationDelivery],
})
export class AccountDeletionModule {}
