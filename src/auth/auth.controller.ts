import { Body, Controller, Post } from '@nestjs/common';
import { IsIn, IsString, Length } from 'class-validator';
import { Public } from '../common/auth';
import { AppKind, AuthService } from './auth.service';

class RequestOtpDto {
  @IsString() @Length(9, 16) phone: string;
}

class VerifyOtpDto {
  @IsString() @Length(9, 16) phone: string;
  @IsString() @Length(6, 6) code: string;
  @IsIn(['passenger', 'driver', 'admin']) app: AppKind;
}

@Public()
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('otp/request')
  request(@Body() dto: RequestOtpDto) {
    return this.auth.requestOtp(dto.phone);
  }

  @Post('otp/verify')
  verify(@Body() dto: VerifyOtpDto) {
    return this.auth.verifyOtp(dto.phone, dto.code, dto.app);
  }
}
