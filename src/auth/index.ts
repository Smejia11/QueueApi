import passport from 'passport';
import { AppConfig } from '../config';
import { createJwtStrategy } from './strategies/jwt.strategy';

export const TYPES = { JWT: 'jwt', JWT_EXTERNAL: 'jwtExternal' } as const;

/** Own Passport instance per app: internal tokens and tokens issued to external services. */
export function createPassport({ tokens }: AppConfig) {
  const instance = new passport.Passport();
  instance.use(TYPES.JWT, createJwtStrategy(tokens.jwt, TYPES.JWT));
  instance.use(TYPES.JWT_EXTERNAL, createJwtStrategy(tokens.jwtExternal, TYPES.JWT_EXTERNAL));
  return instance;
}

export type PassportInstance = ReturnType<typeof createPassport>;
