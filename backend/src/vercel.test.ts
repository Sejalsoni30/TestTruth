import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import handler from './vercel.js';
import { disconnectDB } from './config/db.js';
import { getWritableTempRoot } from './config/env.js';

async function sendHttpRequest(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: any; contentType: string }> {
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Server must listen on an ephemeral port');
  const port = address.port;

  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const contentType = response.headers.get('content-type') || '';
  const text = await response.text();
  const json = contentType.includes('application/json') ? JSON.parse(text) : { raw: text };
  return { status: response.status, json, contentType };
}

describe('Vercel serverless API handler & environment hardening', () => {
  let server: http.Server | null = null;
  let mongod: MongoMemoryServer | null = null;

  const originalVercel = process.env.VERCEL;
  const originalMongoUri = process.env.MONGO_URI;

  after(async () => {
    if (originalVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = originalVercel;

    if (originalMongoUri === undefined) delete process.env.MONGO_URI;
    else process.env.MONGO_URI = originalMongoUri;

    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await disconnectDB();
    if (mongod) {
      await mongod.stop();
    }
  });

  it('uses os.tmpdir() instead of read-only cwd in serverless runtime', () => {
    process.env.VERCEL = '1';
    const serverlessTemp = getWritableTempRoot();
    assert.ok(
      serverlessTemp.startsWith(os.tmpdir()),
      `Expected temp dir inside os.tmpdir(), got: ${serverlessTemp}`
    );

    delete process.env.VERCEL;
    const localTemp = getWritableTempRoot();
    assert.equal(localTemp, path.join(process.cwd(), 'temp'));
  });

  it('returns clear 503 JSON setup error (not 405 or crash) when VERCEL=1 lacks MONGO_URI', async () => {
    await disconnectDB();
    process.env.VERCEL = '1';
    process.env.MONGO_URI = '';

    server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));

    const res = await sendHttpRequest(server, 'POST', '/api/auth/demo-login', undefined, {
      Origin: 'https://test-truth.vercel.app',
    });

    assert.equal(res.status, 503);
    assert.ok(res.contentType.includes('application/json'));
    assert.match(res.json.error, /MONGO_URI/i);
  });

  it('handles /api/auth/demo-login, /api/auth/login, /api/auth/me, and validation errors via root api/index.js wrapper', async () => {
    await disconnectDB();
    mongod = await MongoMemoryServer.create();
    delete process.env.VERCEL;
    process.env.MONGO_URI = mongod.getUri();

    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    // Load root CommonJS wrapper `/api/index.js` directly to test the exact Vercel entrypoint
    const rootApiEntry = require(path.resolve(__dirname, '../../api/index.js'));
    assert.equal(typeof rootApiEntry, 'function');

    server = http.createServer((req, res) => {
      void rootApiEntry(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));

    // 1. Cold first request triggers connectDB() via handler
    const healthRes = await sendHttpRequest(server, 'GET', '/api/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.status, 'ok');

    // Enable VERCEL runtime flag to verify os.tmpdir() sandboxing & lazy demo seeding
    process.env.VERCEL = '1';

    // 2. Demo login (previously failing with 405 on Vercel)
    const demoRes = await sendHttpRequest(server, 'POST', '/api/auth/demo-login');
    assert.equal(demoRes.status, 200);
    assert.ok(demoRes.json.token);
    assert.equal(demoRes.json.user.email, 'demo@testtruth.io');

    // 3. Authenticated /api/auth/me with issued token
    const meRes = await sendHttpRequest(server, 'GET', '/api/auth/me', undefined, {
      Authorization: `Bearer ${demoRes.json.token}`,
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.user.email, 'demo@testtruth.io');

    // 4. Sign in via /api/auth/login with existing account (previously failing with 405 on Vercel)
    const loginRes = await sendHttpRequest(server, 'POST', '/api/auth/login', {
      email: 'demo@testtruth.io',
      password: 'Password123!',
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.json.token);
    assert.equal(loginRes.json.user.email, 'demo@testtruth.io');

    // 5. Validation error cleanly passes through errorHandler -> 400 JSON
    const badRes = await sendHttpRequest(server, 'POST', '/api/auth/login', {
      email: 'not-an-email',
      password: '',
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json.error, 'Validation Error');
    assert.ok(mongoose.connection.readyState === 1);
  });
});
