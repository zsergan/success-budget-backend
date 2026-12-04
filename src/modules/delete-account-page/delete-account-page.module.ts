import { Module } from '@nestjs/common';

import { DeleteAccountPageController } from './delete-account-page.controller';

@Module({
  controllers: [DeleteAccountPageController],
})
export class DeleteAccountPageModule {}
