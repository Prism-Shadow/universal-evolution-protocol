import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";

export function listen(
  app: Hono,
  host: string,
  port: number,
): Promise<{ server: ServerType; port: number }> {
  return new Promise((resolve, reject) => {
    const httpServer = serve({ fetch: app.fetch, hostname: host, port }, (info) => {
      resolve({ server: httpServer, port: info.port });
    });
    httpServer.on("error", reject);
  });
}

export function closeServer(server: ServerType): Promise<void> {
  return new Promise((resolve, reject) => {
    (server as ServerType & { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
