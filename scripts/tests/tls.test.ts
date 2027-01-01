import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, it } from "vitest";
import tls from "node:tls";
import { DuckDBInstance } from "@duckdb/node-api";
import { loadTestEnv } from "./harness";

let env;

beforeAll(async () => {
  env = await loadTestEnv();
});

afterAll(() => {
  env?.dispose();
});

function createSelfSignedCert(cn = "evil.example.com") {
  const dir = mkdtempSync(join(tmpdir(), "dripview-tls-test-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
        "-days",
        "1",
        "-subj",
        `/CN=${cn}`,
      ],
      { cwd: dir, stdio: "pipe" }
    );
    return {
      key: readFileSync(join(dir, "key.pem")),
      cert: readFileSync(join(dir, "cert.pem")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createSelfSignedCaAndLeafCert(leafCn = "untrusted.example.com") {
  const dir = mkdtempSync(join(tmpdir(), "dripview-tls-chain-test-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "ca.key",
        "-out",
        "ca.crt",
        "-days",
        "1",
        "-subj",
        "/CN=Internal Test CA",
      ],
      { cwd: dir, stdio: "pipe" }
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "srv.key",
        "-out",
        "srv.csr",
        "-subj",
        `/CN=${leafCn}`,
      ],
      { cwd: dir, stdio: "pipe" }
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        "srv.csr",
        "-CA",
        "ca.crt",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        "srv.crt",
        "-days",
        "1",
      ],
      { cwd: dir, stdio: "pipe" }
    );
    return {
      key: readFileSync(join(dir, "srv.key")),
      cert: Buffer.concat([
        readFileSync(join(dir, "srv.crt")),
        Buffer.from("\n"),
        readFileSync(join(dir, "ca.crt")),
      ]),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function buildMysqlGreeting(advertiseSsl, authPlugin = "mysql_native_password") {
  const version = Buffer.from("8.0.36\0");
  const connId = Buffer.alloc(4);
  connId.writeUInt32LE(1, 0);
  const salt1 = Buffer.alloc(8, 0x41);
  const filler = Buffer.from([0x00]);
  const capLowVal = 0x0200 | 0x8000 | (advertiseSsl ? 0x0800 : 0);
  const capLow = Buffer.alloc(2);
  capLow.writeUInt16LE(capLowVal, 0);
  const charset = Buffer.from([0x21]);
  const status = Buffer.alloc(2);
  status.writeUInt16LE(0x0002, 0);
  const capHigh = Buffer.alloc(2);
  capHigh.writeUInt16LE(authPlugin ? 0x0008 : 0x0000, 0);
  const authLen = Buffer.from([authPlugin ? 21 : 0x00]);
  const reserved = Buffer.alloc(10, 0);
  const salt2 = Buffer.concat([Buffer.alloc(12, 0x42), Buffer.from([0x00])]);
  const parts = [
    Buffer.from([10]),
    version,
    connId,
    salt1,
    filler,
    capLow,
    charset,
    status,
    capHigh,
    authLen,
    reserved,
    salt2,
  ];
  if (authPlugin) {
    parts.push(Buffer.from(`${authPlugin}\0`));
  }
  const payload = Buffer.concat(parts);
  const hdr = Buffer.alloc(4);
  hdr.writeUIntLE(payload.length, 0, 3);
  hdr[3] = 0;
  return Buffer.concat([hdr, payload]);
}

async function startMockPgServer({ allowTls, key, cert }) {
  const events = {
    sawSslRequest: false,
    sawPlaintextStartup: false,
    tlsHandshakeSucceeded: false,
  };
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.setTimeout(5000, () => sock.destroy());
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    sock.once("data", (buf) => {
      if (buf.length === 8 && buf.readInt32BE(4) === 80877103) {
        events.sawSslRequest = true;
        if (!allowTls) {
          sock.write(Buffer.from("N"));
          sock.end();
          return;
        }
        sock.write(Buffer.from("S"));
        const tlsSock = new tls.TLSSocket(sock, { isServer: true, key, cert });
        sockets.add(tlsSock);
        tlsSock.setTimeout(5000, () => tlsSock.destroy());
        tlsSock.on("close", () => sockets.delete(tlsSock));
        tlsSock.on("error", () => tlsSock.destroy());
        tlsSock.on("secure", () => {
          events.tlsHandshakeSucceeded = true;
          tlsSock.end();
        });
      } else {
        events.sawPlaintextStartup = true;
        sock.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    port: addr.port,
    events,
    close: () => {
      for (const s of sockets) {
        s.destroy();
      }
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startMockMysqlServer({
  host = "127.0.0.1",
  advertiseSsl,
  authPlugin = "mysql_native_password",
  key,
  cert,
  replyAfterTlsAuth = false,
}) {
  const events = {
    connected: false,
    clientRequestedSsl: false,
    sawPlaintextAuth: false,
    tlsHandshakeSucceeded: false,
    sawPostTlsAuth: false,
  };
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.setTimeout(5000, () => sock.destroy());
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    events.connected = true;
    sock.write(buildMysqlGreeting(advertiseSsl, authPlugin));
    let rx = Buffer.alloc(0);
    const onPreTlsData = (chunk) => {
      rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);
      if (rx.length < 4) return;
      const packetLen = 4 + rx.readUIntLE(0, 3);
      if (rx.length < packetLen) return;
      sock.removeListener("data", onPreTlsData);
      if (packetLen < 8) {
        sock.end();
        return;
      }
      const clientFlags = rx.readUInt32LE(4);
      const wantsSsl = (clientFlags & 0x0800) !== 0;
      if (!wantsSsl) {
        events.sawPlaintextAuth = true;
        sock.end();
        return;
      }
      events.clientRequestedSsl = true;
      const trailing = rx.subarray(packetLen);
      const tlsUnderlying =
        trailing.length > 0
          ? (() => {
              const bridge = new Duplex({
                read() {
                  sock.resume();
                },
                write(data, enc, cb) {
                  sock.write(data, enc, cb);
                },
                final(cb) {
                  sock.end(cb);
                },
              });
              bridge.push(trailing);
              sock.on("data", (d) => {
                if (!bridge.push(d)) {
                  sock.pause();
                }
              });
              sock.on("end", () => bridge.push(null));
              sock.on("error", (err) => bridge.destroy(err));
              sock.on("close", () => {
                if (!bridge.destroyed) bridge.destroy();
              });
              return bridge;
            })()
          : sock;
      const tlsSock = new tls.TLSSocket(tlsUnderlying, {
        isServer: true,
        key,
        cert,
      });
      sockets.add(tlsSock);
      tlsSock.setTimeout(5000, () => tlsSock.destroy());
      tlsSock.on("close", () => sockets.delete(tlsSock));
      tlsSock.on("error", () => tlsSock.destroy());
      tlsSock.on("secure", () => {
        events.tlsHandshakeSucceeded = true;
        if (!replyAfterTlsAuth) {
          tlsSock.end();
          return;
        }
        tlsSock.once("data", () => {
          events.sawPostTlsAuth = true;
          const msg = Buffer.from("mock post-TLS auth reached");
          const payload = Buffer.concat([
            Buffer.from([0xff, 0x15, 0x04]),
            Buffer.from("#28000"),
            msg,
          ]);
          const hdr = Buffer.alloc(4);
          hdr.writeUIntLE(payload.length, 0, 3);
          hdr[3] = 2;
          tlsSock.write(Buffer.concat([hdr, payload]));
          tlsSock.end();
        });
      });
    };
    sock.on("data", onPreTlsData);
  });
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(0, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
  const addr = server.address();
  return {
    port: addr.port,
    events,
    close: () => {
      for (const s of sockets) {
        s.destroy();
      }
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function hasDuckDBExtension(extName) {
  const inst = await DuckDBInstance.create();
  const conn = await inst.connect();
  try {
    await conn.run(`LOAD ${extName}`);
    return true;
  } catch {
    return false;
  } finally {
    conn.disconnectSync();
    inst.closeSync();
  }
}

describe("DripView remote DB TLS & certificate-pinning hardening", () => {
  it("maps PostgreSQL and MySQL TLS modes cleanly and fails closed on unsupported or unknown modes", () => {
    const { resolveDuckDBRemoteTlsConfig } = env.exports.extensions;

    // PostgreSQL
    assert.deepEqual(
      resolveDuckDBRemoteTlsConfig({ dialect: "postgres", ssl: "require" }),
      {
        supported: true,
        sslMode: "require",
        secretClauses: ["SSLMODE 'verify-full'", "SSLROOTCERT 'system'"],
      }
    );
    // Missing ssl defaults to strict 'require'
    assert.deepEqual(
      resolveDuckDBRemoteTlsConfig({ dialect: "postgres", ssl: undefined }),
      {
        supported: true,
        sslMode: "require",
        secretClauses: ["SSLMODE 'verify-full'", "SSLROOTCERT 'system'"],
      }
    );
    assert.deepEqual(
      resolveDuckDBRemoteTlsConfig({ dialect: "postgres", ssl: "skip-verify" }),
      {
        supported: true,
        sslMode: "skip-verify",
        secretClauses: ["SSLMODE 'require'"],
      }
    );
    assert.deepEqual(
      resolveDuckDBRemoteTlsConfig({ dialect: "postgres", ssl: "disable" }),
      {
        supported: true,
        sslMode: "disable",
        secretClauses: ["SSLMODE 'disable'"],
      }
    );
    const pgPin = resolveDuckDBRemoteTlsConfig({
      dialect: "postgres",
      ssl: "pin-cert",
      sslCertFingerprint256: "AA:BB",
    });
    assert.equal(pgPin.supported, false);
    assert.equal(pgPin.allowNativeFallback, true);
    assert.match(pgPin.reason, /pin-cert|certificate pinning/i);

    // MySQL
    const mysqlReq = resolveDuckDBRemoteTlsConfig({
      dialect: "mysql",
      ssl: "require",
    });
    assert.equal(mysqlReq.supported, false);
    assert.equal(mysqlReq.allowNativeFallback, true);
    assert.match(mysqlReq.reason, /strict CA and hostname verification/i);

    // Missing ssl on MySQL also defaults to strict 'require' (fail closed / native fallback)
    const mysqlDefault = resolveDuckDBRemoteTlsConfig({
      dialect: "mysql",
      ssl: undefined,
    });
    assert.equal(mysqlDefault.supported, false);
    assert.equal(mysqlDefault.allowNativeFallback, true);

    const mysqlPin = resolveDuckDBRemoteTlsConfig({
      dialect: "mysql",
      ssl: "pin-cert",
      sslCertFingerprint256: "AA:BB",
    });
    assert.equal(mysqlPin.supported, false);
    assert.equal(mysqlPin.allowNativeFallback, true);
    assert.match(mysqlPin.reason, /pin-cert|certificate pinning/i);

    assert.deepEqual(
      resolveDuckDBRemoteTlsConfig({ dialect: "mysql", ssl: "skip-verify" }),
      {
        supported: true,
        sslMode: "skip-verify",
        secretClauses: ["SSL_MODE 'preferred'"],
      }
    );
    assert.deepEqual(
      resolveDuckDBRemoteTlsConfig({ dialect: "mysql", ssl: "disable" }),
      {
        supported: true,
        sslMode: "disable",
        secretClauses: ["SSL_MODE 'disabled'"],
      }
    );

    // Unknown TLS mode fails closed with allowNativeFallback=false
    const bogusPg = resolveDuckDBRemoteTlsConfig({
      dialect: "postgres",
      ssl: "bogus-mode",
    });
    assert.equal(bogusPg.supported, false);
    assert.equal(bogusPg.allowNativeFallback, false);
    assert.match(bogusPg.reason, /Unsupported TLS mode/);
  });

  it("routes pinned/unverifiable connections to DripDB native proxy in auto mode and fails closed in duckdb mode", async () => {
    const { createProviderForUri } = env.exports;
    const saved = {
      dialect: env.mockParams.dialect,
      ssl: env.mockParams.ssl,
      sslCertFingerprint256: env.mockParams.sslCertFingerprint256,
      remoteEngine: env.mockState.remoteEngine,
      allowCredentialDelivery: env.mockState.allowCredentialDelivery,
    };

    try {
      env.mockState.allowCredentialDelivery = true;
      const uri = env.mockVscode.Uri.parse("dripdb://mysql/conn-1");

      // 1. pin-cert in auto mode -> direct native DripDB proxy (no DuckDB ATTACH)
      env.mockParams.dialect = "postgres";
      env.mockParams.ssl = "pin-cert";
      env.mockParams.sslCertFingerprint256 = "00:11:22";
      env.mockState.remoteEngine = "auto";
      const pinnedAuto = await createProviderForUri(uri);
      assert.equal(pinnedAuto.engineKind, "native");
      pinnedAuto.dispose();

      // 2. pin-cert in duckdb mode -> fail closed
      env.mockState.remoteEngine = "duckdb";
      await assert.rejects(
        () => createProviderForUri(uri),
        /certificate pinning|pin-cert/i
      );

      // 3. MySQL strict require in auto mode -> direct native DripDB proxy
      env.mockParams.dialect = "mysql";
      env.mockParams.ssl = "require";
      delete env.mockParams.sslCertFingerprint256;
      env.mockState.remoteEngine = "auto";
      const mysqlAuto = await createProviderForUri(uri);
      assert.equal(mysqlAuto.engineKind, "native");
      mysqlAuto.dispose();

      // 4. MySQL strict require in duckdb mode -> fail closed
      env.mockState.remoteEngine = "duckdb";
      await assert.rejects(
        () => createProviderForUri(uri),
        /strict CA and hostname verification/i
      );

      // 5. Unknown SSL mode -> fails closed even in auto mode
      env.mockParams.ssl = "unknown-tls-mode";
      env.mockState.remoteEngine = "auto";
      await assert.rejects(
        () => createProviderForUri(uri),
        /Unsupported TLS mode/
      );
    } finally {
      env.mockParams.dialect = saved.dialect;
      env.mockParams.ssl = saved.ssl;
      if (saved.sslCertFingerprint256 === undefined) {
        delete env.mockParams.sslCertFingerprint256;
      } else {
        env.mockParams.sslCertFingerprint256 = saved.sslCertFingerprint256;
      }
      env.mockState.remoteEngine = saved.remoteEngine;
      env.mockState.allowCredentialDelivery = saved.allowCredentialDelivery;
    }
  });

  it("fails closed in attachRemoteWithSecret before contacting the server for pin-cert and MySQL require", async () => {
    const { attachRemoteWithSecret } = env.exports.extensions;
    const mockSrv = await startMockMysqlServer({ advertiseSsl: false });
    const inst = await DuckDBInstance.create();
    const conn = await inst.connect();
    const loaded = new Set();

    try {
      await assert.rejects(
        () =>
          attachRemoteWithSecret(
            conn,
            {
              id: "c1",
              name: "Pinned PG",
              dialect: "postgres",
              host: "127.0.0.1",
              port: mockSrv.port,
              database: "appdb",
              user: "ro",
              password: "pw",
              ssl: "pin-cert",
              sslCertFingerprint256: "AA:BB",
              defaultEnabled: true,
              readOnly: true,
            },
            "pg_pinned",
            "__test_pg_pinned",
            loaded
          ),
        /certificate pinning|pin-cert/i
      );

      await assert.rejects(
        () =>
          attachRemoteWithSecret(
            conn,
            {
              id: "c2",
              name: "Strict MySQL",
              dialect: "mysql",
              host: "127.0.0.1",
              port: mockSrv.port,
              database: "appdb",
              user: "ro",
              password: "pw",
              ssl: "require",
              defaultEnabled: true,
              readOnly: true,
            },
            "mysql_strict",
            "__test_mysql_strict",
            loaded
          ),
        /strict CA and hostname verification/i
      );

      // Must fail closed before any network traffic or secret creation
      assert.equal(mockSrv.events.connected, false);
      const secrets = (
        await conn.runAndReadAll("SELECT name FROM duckdb_secrets()")
      ).getRowObjectsJson();
      assert.equal(secrets.length, 0);
    } finally {
      conn.disconnectSync();
      inst.closeSync();
      await mockSrv.close();
    }
  });

  it("enforces PostgreSQL TLS modes against mock TCP/TLS servers without silent downgrade", async (ctx) => {
    if (!(await hasDuckDBExtension("postgres"))) {
      ctx.skip("DuckDB postgres extension not installed locally");
      return;
    }

    const { attachRemoteWithSecret } = env.exports.extensions;
    const { key, cert } = createSelfSignedCert("untrusted.example.com");

    const baseParams = (port, ssl) => ({
      id: "pg-test",
      name: "Mock PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port,
      database: "appdb",
      user: "ro",
      password: "pw",
      ssl,
      defaultEnabled: true,
      readOnly: true,
    });

    // 1. ssl='require' against plaintext server -> fails closed, never sends plaintext startup
    {
      const srv = await startMockPgServer({ allowTls: false });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(
          () =>
            attachRemoteWithSecret(
              conn,
              baseParams(srv.port, "require"),
              "pg_db",
              "__test_pg_req_plain",
              new Set()
            ),
          /server does not support SSL, but SSL was required/i
        );
        assert.equal(srv.events.sawSslRequest, true);
        assert.equal(srv.events.sawPlaintextStartup, false);
        // Secret cleaned up on failure
        const secrets = (
          await conn.runAndReadAll("SELECT name FROM duckdb_secrets()")
        ).getRowObjectsJson();
        assert.equal(secrets.length, 0);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }

    // 2. ssl='require' against self-signed TLS server -> fails closed on CA verification
    {
      const srv = await startMockPgServer({ allowTls: true, key, cert });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(
          () =>
            attachRemoteWithSecret(
              conn,
              baseParams(srv.port, "require"),
              "pg_db",
              "__test_pg_req_self",
              new Set()
            ),
          /certificate verify failed/i
        );
        assert.equal(srv.events.sawSslRequest, true);
        assert.equal(srv.events.tlsHandshakeSucceeded, false);
        assert.equal(srv.events.sawPlaintextStartup, false);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }

    // 3. ssl='skip-verify' against plaintext server -> fails closed (TLS still required)
    {
      const srv = await startMockPgServer({ allowTls: false });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(
          () =>
            attachRemoteWithSecret(
              conn,
              baseParams(srv.port, "skip-verify"),
              "pg_db",
              "__test_pg_skip_plain",
              new Set()
            ),
          /server does not support SSL, but SSL was required/i
        );
        assert.equal(srv.events.sawSslRequest, true);
        assert.equal(srv.events.sawPlaintextStartup, false);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }

    // 4. ssl='skip-verify' against self-signed TLS server -> negotiates TLS
    {
      const srv = await startMockPgServer({ allowTls: true, key, cert });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(() =>
          attachRemoteWithSecret(
            conn,
            baseParams(srv.port, "skip-verify"),
            "pg_db",
            "__test_pg_skip_self",
            new Set()
          )
        );
        assert.equal(srv.events.sawSslRequest, true);
        assert.equal(srv.events.tlsHandshakeSucceeded, true);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }

    // 5. ssl='disable' -> sends plaintext startup without SSLRequest
    {
      const srv = await startMockPgServer({ allowTls: true, key, cert });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(() =>
          attachRemoteWithSecret(
            conn,
            baseParams(srv.port, "disable"),
            "pg_db",
            "__test_pg_disable",
            new Set()
          )
        );
        assert.equal(srv.events.sawSslRequest, false);
        assert.equal(srv.events.sawPlaintextStartup, true);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }
  });

  it("enforces MySQL skip-verify and disable TLS modes against mock TCP/TLS servers", async (ctx) => {
    if (!(await hasDuckDBExtension("mysql"))) {
      ctx.skip("DuckDB mysql extension not installed locally");
      return;
    }

    const { attachRemoteWithSecret } = env.exports.extensions;
    const { key, cert } = createSelfSignedCert("untrusted.example.com");

    const baseParams = (port, ssl) => ({
      id: "mysql-test",
      name: "Mock MySQL",
      dialect: "mysql",
      host: "127.0.0.1",
      port,
      database: "appdb",
      user: "ro",
      password: "pw",
      ssl,
      defaultEnabled: true,
      readOnly: true,
    });

    // 1. ssl='skip-verify' against non-SSL server -> fails closed, never sends plaintext auth
    {
      const srv = await startMockMysqlServer({ advertiseSsl: false });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(
          () =>
            attachRemoteWithSecret(
              conn,
              baseParams(srv.port, "skip-verify"),
              "my_db",
              "__test_my_skip_plain",
              new Set()
            ),
          /SSL is required, but the server does not support it/i
        );
        assert.equal(srv.events.sawPlaintextAuth, false);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }

    // 2. ssl='skip-verify' against SSL server -> requests TLS
    {
      const srv = await startMockMysqlServer({ advertiseSsl: true, key, cert });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(() =>
          attachRemoteWithSecret(
            conn,
            baseParams(srv.port, "skip-verify"),
            "my_db",
            "__test_my_skip_tls",
            new Set()
          )
        );
        assert.equal(srv.events.clientRequestedSsl, true);
        assert.equal(srv.events.tlsHandshakeSucceeded, true);
        assert.equal(srv.events.sawPlaintextAuth, false);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }

    // 3. ssl='disable' against SSL-capable server -> connects without TLS
    {
      const srv = await startMockMysqlServer({ advertiseSsl: true, key, cert });
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(() =>
          attachRemoteWithSecret(
            conn,
            baseParams(srv.port, "disable"),
            "my_db",
            "__test_my_disable",
            new Set()
          )
        );
        assert.equal(srv.events.clientRequestedSsl, false);
        assert.equal(srv.events.sawPlaintextAuth, true);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }

    // 4. ssl='skip-verify' against non-local MySQL 8+ (caching_sha2_password) with self-signed CA chain & mismatched CN
    {
      const chainCert = createSelfSignedCaAndLeafCert("untrusted.example.com");
      let srv = null;
      try {
        srv = await startMockMysqlServer({
          host: "127.0.0.2",
          advertiseSsl: true,
          authPlugin: "caching_sha2_password",
          key: chainCert.key,
          cert: chainCert.cert,
          replyAfterTlsAuth: true,
        });
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : undefined;
        if (code === "EADDRNOTAVAIL" || code === "EACCES") {
          ctx.skip(`Cannot bind 127.0.0.2 in this environment (${code})`);
          return;
        }
        throw err;
      }
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await assert.rejects(
          () =>
            attachRemoteWithSecret(
              conn,
              {
                ...baseParams(srv.port, "skip-verify"),
                host: "127.0.0.2",
              },
              "my_db",
              "__test_my_skip_remote_chain",
              new Set()
            ),
          /mock post-TLS auth reached/
        );
        assert.equal(srv.events.clientRequestedSsl, true);
        assert.equal(srv.events.tlsHandshakeSucceeded, true);
        assert.equal(srv.events.sawPostTlsAuth, true);
        assert.equal(srv.events.sawPlaintextAuth, false);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
        await srv.close();
      }
    }
  });
});
