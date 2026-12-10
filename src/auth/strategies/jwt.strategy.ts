import { ExtractJwt, Strategy } from 'passport-jwt';
import { JwtConfig } from '../../config';

/**
 * Bearer-token strategy. The algorithm is pinned so the token cannot choose how it is
 * verified; issuer and audience are checked when configured.
 */
export function createJwtStrategy({ secret, algorithm, issuer, audience }: JwtConfig): Strategy {
  return new Strategy(
    {
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: secret,
      algorithms: [algorithm],
      ...(issuer ? { issuer } : {}),
      ...(audience ? { audience } : {}),
    },
    (payload, done) => done(null, payload),
  );
}
