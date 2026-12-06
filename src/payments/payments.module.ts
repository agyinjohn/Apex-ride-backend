import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { LedgerService } from './ledger.service';
import { PaystackService } from './paystack.service';
import { PaymentsController } from './payments.controller';

@Module({ imports: [RealtimeModule], controllers: [PaymentsController], providers: [LedgerService, PaystackService], exports: [LedgerService] })
export class PaymentsModule {}
