import rateLimit from 'express-rate-limit';
import { AppConfig } from '../config';

/** Some load balancers send req.ip as "ip:port"; the port is removed so one client keeps one counter. */
export function clientKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  return ipv4WithPort ? ipv4WithPort[1] : ip;
}

export const createRateLimiter = ({ rateLimit: { windowMs, max } }: AppConfig) =>
  rateLimit({
    windowMs,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => clientKey(req.ip),
  });
