import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { Client } from "pg";

import { buildEnableRowLevelSecurityStatements, createPoolOptions, getPool } from "../src/db.js";
import { getConfig } from "../src/config.js";

const supabaseCa = readFileSync(
  new URL("../certs/supabase-prod-ca-2021.pem", import.meta.url),
  "utf8",
);

test("createPoolOptions strips sslmode from remote pooled database URLs", () => {
  const options = createPoolOptions(
    "postgres://user:password@pooler.example.com:5432/postgres?sslmode=require&pooler=example",
  );

  const parsed = new URL(options.connectionString);

  assert.equal(parsed.searchParams.has("sslmode"), false);
  assert.equal(parsed.searchParams.get("pooler"), "example");
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
  assert.equal(options.max, 5);
});

test("createPoolOptions leaves local database URLs untouched", () => {
  const options = createPoolOptions(
    "postgres://postgres:postgres@127.0.0.1:5432/bug_reporter?sslmode=disable",
  );

  assert.equal(
    options.connectionString,
    "postgres://postgres:postgres@127.0.0.1:5432/bug_reporter?sslmode=disable",
  );
  assert.equal(options.ssl, undefined);
  assert.equal(options.max, 5);
});

test("createPoolOptions enforces TLS verification when configured", () => {
  const options = createPoolOptions(
    "postgres://user:password@db.example.com:5432/postgres",
    { sslRejectUnauthorized: true, sslCa: "-----BEGIN CERTIFICATE-----" },
  );

  assert.equal(options.ssl.rejectUnauthorized, true);
  assert.equal(options.ssl.ca, "-----BEGIN CERTIFICATE-----");
});

test("createPoolOptions verifies Supabase pooler and direct hosts with the bundled CA by default", () => {
  for (const hostname of [
    "aws-0-us-east-1.pooler.supabase.com",
    "db.example.supabase.co",
    "DB.EXAMPLE.SUPABASE.COM",
  ]) {
    const options = createPoolOptions(
      `postgres://user:password@${hostname}:6543/postgres?sslmode=require`,
      getConfig({}).database,
    );

    assert.deepEqual(options.ssl, { rejectUnauthorized: true, ca: supabaseCa });
    assert.deepEqual(new Client(options).ssl, options.ssl);
  }
  assert.equal(
    new X509Certificate(supabaseCa).fingerprint256,
    "80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA",
  );
});

test("DATABASE_SSL_CA replaces the bundled Supabase CA", () => {
  const options = createPoolOptions(
    "postgres://user:password@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
    getConfig({ DATABASE_SSL_CA: "custom-ca" }).database,
  );

  assert.deepEqual(options.ssl, { rejectUnauthorized: true, ca: "custom-ca" });
});

test("createPoolOptions uses the default CA store for non-Supabase remote hosts", () => {
  for (const hostname of ["db.example.com", "supabase.com.attacker.example", "evilsupabase.co"]) {
    const options = createPoolOptions(`postgres://user:password@${hostname}/postgres`);
    assert.deepEqual(options.ssl, { rejectUnauthorized: true });
  }
});

test("DATABASE_SSL_REJECT_UNAUTHORIZED=false explicitly disables verification", () => {
  const options = createPoolOptions(
    "postgres://user:password@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
    getConfig({ DATABASE_SSL_REJECT_UNAUTHORIZED: "false" }).database,
  );

  assert.deepEqual(options.ssl, { rejectUnauthorized: false, ca: supabaseCa });
});

test("remote URL TLS parameters cannot override verification or the bundled CA in pg", () => {
  for (const query of [
    "ssl=no-verify",
    "ssl=0",
    "sslmode=disable",
    "sslmode=no-verify&uselibpqcompat=true",
    "sslcert=missing-cert&sslkey=missing-key&sslrootcert=missing-ca",
  ]) {
    const options = createPoolOptions(
      `postgres://user:password@aws-0-us-east-1.pooler.supabase.com:6543/postgres?${query}`,
    );
    // Construction exercises pg's own URL precedence without opening a socket.
    assert.deepEqual(new Client(options).ssl, { rejectUnauthorized: true, ca: supabaseCa });
  }
});

test("createPoolOptions selects TLS and its CA for pg's effective host", () => {
  const remote = new Client(createPoolOptions(
    "postgres://user:password@localhost/postgres?host=aws-0-us-east-1.pooler.supabase.com&ssl=0",
  ));
  assert.equal(remote.host, "aws-0-us-east-1.pooler.supabase.com");
  assert.deepEqual(remote.ssl, { rejectUnauthorized: true, ca: supabaseCa });

  const otherRemote = new Client(createPoolOptions(
    "postgres://user:password@db.example.supabase.co/postgres?host=db.example.com",
  ));
  assert.deepEqual(otherRemote.ssl, { rejectUnauthorized: true });

  const local = createPoolOptions(
    "postgres://user:password@db.example.com/postgres?host=127.0.0.1",
  );
  assert.equal(local.ssl, undefined);
});

test("createPoolOptions verifies the last host when local precedes Supabase", () => {
  const options = createPoolOptions(
    "postgres://user:password@localhost/postgres?host=localhost&host=db.example.supabase.co",
  );
  const client = new Client(options);

  assert.equal(client.host, "db.example.supabase.co");
  assert.deepEqual(options.ssl, { rejectUnauthorized: true, ca: supabaseCa });
  assert.deepEqual(client.ssl, options.ssl);
});

test("createPoolOptions leaves the last host local when Supabase precedes it", () => {
  const options = createPoolOptions(
    "postgres://user:password@db.example.supabase.co/postgres?host=db.example.supabase.co&host=localhost",
  );
  const client = new Client(options);

  assert.equal(client.host, "localhost");
  assert.equal(options.ssl, undefined);
  assert.equal(client.ssl, false);
});

test("createPoolOptions falls back to the URL hostname when the last host is empty", () => {
  for (const hostname of ["db.example.supabase.co", "localhost", "[::1]"]) {
    const options = createPoolOptions(
      `postgres://user:password@${hostname}/postgres?host=ignored.example.com&host=`,
    );
    const client = new Client(options);

    assert.equal(client.host, hostname.replace(/^\[(.+)\]$/, "$1"));
    if (hostname === "localhost") {
      assert.equal(options.ssl, undefined);
      assert.equal(client.ssl, false);
    } else {
      const expected = hostname.endsWith(".supabase.co")
        ? { rejectUnauthorized: true, ca: supabaseCa }
        : { rejectUnauthorized: true };
      assert.deepEqual(options.ssl, expected);
      assert.deepEqual(client.ssl, expected);
    }
  }
});

test("remote URL direct TLS negotiation cannot drop the bundled CA in pg", () => {
  const options = createPoolOptions(
    "postgres://user:password@db.example.supabase.co/postgres?sslnegotiation=direct",
  );
  const client = new Client(options);

  assert.equal(new URL(options.connectionString).searchParams.has("sslnegotiation"), false);
  assert.deepEqual(client.ssl, { rejectUnauthorized: true, ca: supabaseCa });
});

test("getPool warns once per insecure pool creation and never for verified TLS", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const store = globalThis.__bugReporterDbStore;
  const pools = [];
  t.after(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    store.pool = null;
    store.connectionUrl = "";
    store.schemaReady = null;
  });
  const config = getConfig({
    DATABASE_URL: "postgres://user:password@db.example.com/postgres",
    DATABASE_SSL_REJECT_UNAUTHORIZED: "false",
  });
  const first = getPool(config);
  pools.push(first);
  assert.equal(getPool(config), first);
  assert.equal(warning.mock.callCount(), 1);
  assert.match(warning.mock.calls[0].arguments[0], /DATABASE_SSL_REJECT_UNAUTHORIZED=false/);
  assert.doesNotMatch(warning.mock.calls[0].arguments[0], /user:password/);

  config.database.url += "2";
  pools.push(getPool(config));
  assert.equal(warning.mock.callCount(), 2);

  config.database.url += "3";
  config.database.sslRejectUnauthorized = true;
  pools.push(getPool(config));
  assert.equal(warning.mock.callCount(), 2);
});

test("buildEnableRowLevelSecurityStatements protects all app tables in public schema", () => {
  assert.deepEqual(buildEnableRowLevelSecurityStatements(), [
    'ALTER TABLE "public"."users" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "public"."sessions" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "public"."password_reset_tokens" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "public"."bug_reports" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "public"."admin_audit_log" ENABLE ROW LEVEL SECURITY;',
  ]);
});

test("buildEnableRowLevelSecurityStatements rejects unsafe identifiers", () => {
  assert.throws(
    () => buildEnableRowLevelSecurityStatements(["users; DROP TABLE users"]),
    /Unsafe SQL identifier/,
  );
});
