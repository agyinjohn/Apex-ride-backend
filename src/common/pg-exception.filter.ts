import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

/** Postgres errors worth translating into client errors instead of a 500. */
const PG_CODES: Record<string, { status: number; message: string }> = {
  '23505': { status: HttpStatus.CONFLICT, message: 'This already exists' },
  '23503': { status: HttpStatus.BAD_REQUEST, message: 'A referenced record does not exist' },
  '22P02': { status: HttpStatus.BAD_REQUEST, message: 'Invalid value' },
  '23514': { status: HttpStatus.BAD_REQUEST, message: 'Invalid value' },
};

/** Messages for specific unique constraints, so clients get a useful reason. */
const CONSTRAINT_MESSAGES: Record<string, string> = {
  vehicles_plate_unique: 'This number plate is already registered to another driver',
  promotions_code_unique: 'A promotion with this code already exists',
  payouts_one_pending_uq: 'You already have a cash-out on the way. Wait for it to finish.',
  trips_one_active_per_passenger: 'You already have a trip in progress',
  trips_one_active_per_driver: 'You already have an active trip',
};

/** Finds the Postgres error, which drizzle may wrap in its own error as `cause`. */
function pgError(err: unknown): { code: string; constraint?: string } | null {
  let e: any = err;
  for (let i = 0; e && i < 3; i++, e = e.cause) {
    if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && e.severity) return e;
  }
  return null;
}

@Catch()
export class AllExceptionsFilter extends BaseExceptionFilter {
  private readonly log = new Logger('Exceptions');

  catch(err: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http' || err instanceof HttpException) return super.catch(err, host);
    const pg = pgError(err);
    const mapped = pg && PG_CODES[pg.code];
    if (pg && mapped) {
      const message = (pg.constraint && CONSTRAINT_MESSAGES[pg.constraint]) || mapped.message;
      return super.catch(new HttpException({ statusCode: mapped.status, message }, mapped.status), host);
    }
    this.log.error((err as Error)?.stack ?? String(err));
    return super.catch(err, host);
  }
}
