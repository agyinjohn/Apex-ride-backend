import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query, StreamableFile } from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsString, Length } from 'class-validator';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { DocumentsService } from './documents.service';

class QueueDto {
  @IsOptional() @IsIn(['PENDING', 'APPROVED', 'REJECTED']) status?: 'PENDING' | 'APPROVED' | 'REJECTED';
}
class ReviewDto {
  @IsBoolean() approved: boolean;
  @IsOptional() @IsString() @Length(0, 300) reason?: string;
}

/** Document review for the admin site. */
@Roles('ADMIN')
@Controller('admin')
export class AdminDocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get('documents')
  queue(@Query() q: QueueDto) {
    return this.documents.queue(q.status ?? 'PENDING');
  }

  @Get('drivers/:id/documents')
  forDriver(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.documents.forAdmin(id);
  }

  @Get('documents/:id/file')
  async file(@Param('id', new ParseUUIDPipe()) id: string) {
    const d = await this.documents.fileById(id);
    return new StreamableFile(d.content, { type: d.mime, disposition: 'inline', length: d.content.length });
  }

  @Patch('documents/:id')
  review(@CurrentUser() admin: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: ReviewDto) {
    if (!body.approved && !body.reason?.trim()) throw new BadRequestException('Say why it was rejected, so the driver knows what to fix');
    return this.documents.review(admin.sub, id, body.approved, body.reason);
  }
}
