import { execFileSync } from "child_process";
import path from "path";

it.each(["valid", "signature", "issuer", "audience", "nonce", "expired", "state"])("real OIDC grant with %s fixture", variant => {
  execFileSync(process.execPath, ["-r", "ts-node/register/transpile-only", path.resolve("test-support/oidc-fixture.cjs"), variant]);
});
