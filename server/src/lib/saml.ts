import { SAML, SamlConfig, CacheProvider, ValidateInResponseTo } from "@node-saml/node-saml";

/**
 * Creates a SAML instance for a specific IdentityProvider config.
 */
export function createSamlProvider(config: {
  cacheProvider: CacheProvider;
  entityId: string;
  ssoUrl: string;
  x509Certificate: string;
  callbackUrl: string;
  issuer: string;
}): SAML {
  const samlConfig: SamlConfig = {
    callbackUrl: config.callbackUrl,
    entryPoint: config.ssoUrl,
    issuer: config.issuer, // Our SP entity ID
    idpCert: config.x509Certificate,
    audience: config.issuer, // We expect the audience to be our SP entity ID
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: true,
    // Strict validation
    validateInResponseTo: ValidateInResponseTo.always,
    cacheProvider: config.cacheProvider,
    maxAssertionAgeMs: 300000,
    requestIdExpirationPeriodMs: 300000,
    disableRequestedAuthnContext: true,
    idpIssuer: config.entityId, // Must match the IdP's entity ID
  };

  return new SAML(samlConfig);
}
