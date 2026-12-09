import type { SecureUploadsSignatureAndExpire } from '../../types/index';
import { isSecureTokenExpired } from '../../utils/isSecureTokenExpired';
import { redactSecrets } from '../../utils/redactSecrets';
import { controllerLogger } from '../controllerLogger';
import { lifetimeOf } from '../di/ControllerContainer';
import { inject } from '../di/inject';
import { TelemetryManager } from '../managers/TelemetryManager';
import { ConfigController } from './ConfigController';

/**
 * DOM-free secure-uploads engine — a faithful port of v1's `SecureUploadsManager`.
 *
 * Same resolver-vs-static precedence, same token caching with
 * expire-threshold-driven refresh, same warning/error/debug output (debug now
 * per-ctx gated via a scoped `logger`, keyed off this ctx's `debug` config).
 * Container-resolved: its `ConfigController` peer and
 * `TelemetryManager` (the never-throwing sink for a resolver that throws) are
 * `@inject`-ed, so it constructs zero-arg without a DOM and is unit testable in
 * isolation.
 */
export class SecureUploadsController {
  @inject(ConfigController) private readonly _config!: ConfigController;
  @inject(TelemetryManager) private readonly _telemetry!: TelemetryManager;
  private _secureToken: SecureUploadsSignatureAndExpire | null = null;

  // Per-ctx gated logger: the verbose tier prints only when THIS ctx's `debug`
  // config is on; ctx-name + gate resolve lazily at log time via the container
  // that built this instance.
  private readonly _log = controllerLogger(this, 'secure-uploads');

  public async getSecureToken(): Promise<SecureUploadsSignatureAndExpire | null> {
    const { secureSignature, secureExpire, secureUploadsSignatureResolver, secureUploadsExpireThreshold } =
      this._config.values;
    if ((secureSignature || secureExpire) && secureUploadsSignatureResolver) {
      this._log.warn(
        'Both secureSignature/secureExpire and secureUploadsSignatureResolver are set. secureUploadsSignatureResolver will be used.',
      );
    }

    if (secureUploadsSignatureResolver) {
      if (!this._secureToken || isSecureTokenExpired(this._secureToken, { threshold: secureUploadsExpireThreshold })) {
        try {
          if (!this._secureToken) {
            this._log.debug('Secure signature is not set yet.');
          } else {
            this._log.debug('Secure signature is expired. Resolving a new one...');
          }
          // Bound to the ctx: a resolver that settles after teardown neither reports nor caches anything.
          const result = await lifetimeOf(this).guard(Promise.resolve(secureUploadsSignatureResolver()));
          if (!result) {
            this._log.debug('Secure signature resolver returned nothing.');
            this._secureToken = null;
          } else if (!result.secureSignature || !result.secureExpire) {
            this._log.error('Secure signature resolver returned an invalid result:', redactSecrets(result));
            this._secureToken = null;
          } else {
            this._log.debug('Secure signature resolved:', redactSecrets(result));
            this._log.debug(
              'Secure signature will expire in',
              new Date(Number(result.secureExpire) * 1000).toISOString(),
            );
            this._secureToken = result;
          }
        } catch (err) {
          // Asks the lifetime, not the error: a resolver rejecting with its own AbortError still falls back.
          if (lifetimeOf(this).signal.aborted) throw err;
          this._log.error('Secure signature resolving failed. Falling back to the previous one.', err);
          this._telemetry.sendEventError(
            err,
            'secureUploadsSignatureResolver. Secure signature resolving failed. Falling back to the previous one.',
            'secure-signature',
          );
        }
      }

      return this._secureToken;
    }

    if (secureSignature && secureExpire) {
      this._log.debug(
        'Secure signature and expire are set. Using them...',
        redactSecrets({ secureSignature, secureExpire }),
      );

      return {
        secureSignature,
        secureExpire,
      };
    }

    return null;
  }

  public destroy(): void {
    this._secureToken = null;
  }
}
