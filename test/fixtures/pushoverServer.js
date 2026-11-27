/**
 * Minimal Pushover API stand-in: records the form posts and answers like the
 * real service (`{status:1, request}`, or `{status:0, errors:[...]}`).
 */

import { createServer } from 'node:http';

export async function startPushoverServer({ failUsers = new Set(), status = 1, errors = [] } = {}) {
  const requests = [];

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const params = Object.fromEntries(new URLSearchParams(raw));
      requests.push({ headers: req.headers, params });

      if (failUsers.has(params.user)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 0, request: 'r-fail', errors: ['user key is invalid'] }));
        return;
      }

      res.writeHead(status === 1 ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status, request: `req-${requests.length}`, errors }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/1/messages.json`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
