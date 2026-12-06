import { Module } from '@nestjs/common';
import { LedgerService } from './ledger.service';
import { PaymentsController } from './payments.controller';

@Module({ controllers: [PaymentsController], providers: [LedgerService], exports: [LedgerService] })
export class PaymentsModule {}
