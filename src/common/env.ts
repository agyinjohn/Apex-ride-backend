/**
 * Development-only features (OTP echo, payment dev-confirm, demo PIN bypass) are enabled
 * only when NODE_ENV is explicitly "development" or "test". A missing NODE_ENV counts as
 * production, so a misconfigured server never hands out free money or codes.
 */
export function isDevEnv(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

export function envInt(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] != null ? v : fallback;
}
