import { ExtractJwt, Strategy } from 'passport-jwt';
import { JwtConfig } from '../../config';

/** The authenticated client: the token's claims plus the owner key of the jobs it creates. */
export interface AuthUser {
  sub: string;
  /** `<token type>:<sub>`, so an internal and an external token with the same sub are different clients. */
  owner: string;
  [claim: string]: unknown;
}

/**
 * Bearer-token strategy. The algorithm is pinned so the token cannot choose how it is
 * verified; issuer and audience are checked when configured. A token without a `sub`
 * is rejected: jobs belong to the client that created them, and `sub` identifies it.
 */
export function createJwtStrategy(
  { secret, algorithm, issuer, audience }: JwtConfig,
  tokenType: string,
): Strategy {
  return new Strategy(
    {
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: secret,
      algorithms: [algorithm],
      ...(issuer ? { issuer } : {}),
      ...(audience ? { audience } : {}),
    },
    (payload: Record<string, unknown>, done: (err: null, user: AuthUser | false, info?: object) => void) => {
      const { sub } = payload;
      if (typeof sub !== 'string' || sub === '')
        return done(null, false, { message: 'Token without subject' });
      done(null, { ...payload, sub, owner: `${tokenType}:${sub}` });
    },
  );
}
