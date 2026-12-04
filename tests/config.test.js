import test from "node:test";
import assert from "node:assert/strict";

import { getConfig } from "../src/config.js";

test("database TLS certificate verification defaults to true", () => {
  for (const value of [undefined, "", "   ", "invalid", "true"]) {
    assert.equal(
      getConfig({ DATABASE_SSL_REJECT_UNAUTHORIZED: value }).database.sslRejectUnauthorized,
      true,
    );
  }
});

test("database TLS certificate verification permits the explicit false opt-out", () => {
  assert.equal(
    getConfig({ DATABASE_SSL_REJECT_UNAUTHORIZED: "false" }).database.sslRejectUnauthorized,
    false,
  );
});

test("registration invite code defaults to empty when unset or blank", () => {
  assert.equal(getConfig({}).registrationInviteCode, "");
  assert.equal(getConfig({ REGISTRATION_INVITE_CODE: "   " }).registrationInviteCode, "");
});

test("registration invite code trims surrounding whitespace", () => {
  assert.equal(
    getConfig({ REGISTRATION_INVITE_CODE: "  test-invite-code  " }).registrationInviteCode,
    "test-invite-code",
  );
});
