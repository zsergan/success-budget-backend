import { Module } from '@nestjs/common';

import { UsersModule } from '@modules/users/users.module';
import { AccountDeletionController } from './account-deletion.controller';
import { AccountDeletionService } from './account-deletion.service';
import { AccountFinalizer } from './account-finalizer';
import { AccountDeletionWorker } from './account-deletion-worker';

@Module({
  imports: [UsersModule],
  controllers: [AccountDeletionController],
  providers: [AccountDeletionService, AccountFinalizer, AccountDeletionWorker],
})
export class AccountDeletionModule {}
