// In-memory HTTPS provider responses; all unexpected requests throw.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const oidc = require("openid-client");
const { createOidcClient } = require("../src/lib/oidc");
const issuer = "https://synthetic.invalid";
const clientId = "fixture-client";
const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const wrong = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
let variant;
global.fetch = async (url, options) => {
  switch (String(url)) {
    case issuer + "/.well-known/openid-configuration":
      return Response.json({ issuer, token_endpoint: issuer + "/token", jwks_uri: issuer + "/jwks", authorization_endpoint: issuer + "/auth" });
    case issuer + "/jwks":
      return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), alg: "RS256", kid: "fixture" }] });
    case issuer + "/token": {
      assert.equal(new URLSearchParams(options.body).get("code_verifier"), "verifier");
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub: "subject", aud: clientId, iss: issuer, nonce: "nonce", iat: now, exp: now + 60 };
      Object.assign(claims, { issuer: { iss: issuer + "/other" }, audience: { aud: "wrong" }, nonce: { nonce: "wrong" }, expired: { exp: now - 120 } }[variant]);
      const token = jwt.sign(claims, variant === "signature" ? wrong.privateKey : pair.privateKey, { algorithm: "RS256", keyid: "fixture" });
      return Response.json({ access_token: "synthetic", token_type: "Bearer", id_token: token });
    }
    default: throw new Error("Unexpected fixture URL");
  }
};
(async () => {
  variant = process.argv[2];
  const client = await createOidcClient({ issuer, clientId, clientSecret: "synthetic" });
  const grant = () => oidc.authorizationCodeGrant(client, new URL("https://app.invalid/callback?code=code&state=state"),
    { expectedState: variant === "state" ? "wrong" : "state", expectedNonce: "nonce", pkceCodeVerifier: "verifier" });
  if (variant === "valid") assert.equal((await grant()).claims().sub, "subject");
  else await assert.rejects(grant);
})().catch(error => { console.error(error); process.exitCode = 1; });
