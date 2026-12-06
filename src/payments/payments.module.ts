import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { LedgerService } from './ledger.service';
import { PayoutsController } from './payouts.controller';
import { PayoutsService } from './payouts.service';
import { PaystackService } from './paystack.service';
import { PaymentsController } from './payments.controller';

@Module({ imports: [RealtimeModule], controllers: [PaymentsController, PayoutsController], providers: [LedgerService, PaystackService, PayoutsService], exports: [LedgerService] })
export class PaymentsModule {}
