import http from 'node:http';
import { test, expect } from '../fixtures.mjs';

function rawRequest(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('given another origin, when it posts to the API, then the server refuses', async ({ app }) => {
  const status = await rawRequest(`${app.url}/api/chat`, {
    method: 'POST',
    headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'rm -rf' }),
  });
  expect(status).toBe(403);
  expect(app.claudeCalls()).toEqual([]);
});

test('given a rebound DNS name, when it reads the API, then the server refuses', async ({ app }) => {
  expect(await rawRequest(`${app.url}/api/changes`, { headers: { Host: 'evil.example' } })).toBe(403);
});

test('given a path outside the repo, when a file is requested, then the server refuses', async ({ app }) => {
  const status = await rawRequest(`${app.url}/api/file?path=${encodeURIComponent('../../../../etc/passwd')}`);
  expect(status).toBeGreaterThanOrEqual(400);
});
