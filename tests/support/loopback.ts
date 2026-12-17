/**
 * Start an HTTP server for supertest on 127.0.0.1 explicitly.
 *
 * Why not just `request(app)`: given an Express app, supertest calls
 * `listen(0)` for EVERY request — binding the wildcard address — and then
 * connects to 127.0.0.1:<port>. On macOS (BSD socket semantics, SO_REUSEADDR)
 * that wildcard bind succeeds even when another process already listens on
 * the same port at 127.0.0.1 specifically, and the kernel routes loopback
 * connections to the more specific listener — some other program. On a busy
 * machine (local dev servers, IDE helpers, parallel test runs) this shows up
 * as "Parse Error: Expected HTTP/", "socket hang up", or a request that never
 * completes (30s test timeout). Binding loopback explicitly makes ours the
 * specific listener, and one server per file avoids hundreds of bind/close
 * cycles.
 *
 * Servers are closed automatically after each test file (see tests/setup.ts).
 */
import type { Server, RequestListener } from 'node:http';
import http from 'node:http';

const open = new Set<Server>();

export function listenOnLoopback(handler: RequestListener): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      open.add(server);
      resolve(server);
    });
  });
}

export async function closeLoopbackServers(): Promise<void> {
  const servers = [...open];
  open.clear();
  await Promise.all(
    servers.map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
}
