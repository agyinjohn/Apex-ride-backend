import { Global, Module } from '@nestjs/common';
import { DevicesController } from './devices.controller';
import { PushService } from './push.service';
import { SmsService } from './sms.service';

@Global()
@Module({ controllers: [DevicesController], providers: [SmsService, PushService], exports: [SmsService, PushService] })
export class NotificationsModule {}
