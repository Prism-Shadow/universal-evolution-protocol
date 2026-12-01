// The container has no external network. Its PID 1 receives only Responses
// requests over loopback and carries them over Docker's attached stdio pipes.
import http from "node:http";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
const pending = new Map();
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const server = http.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(404).end();
  if (pending.size >= 8) return res.writeHead(429).end();
  const id = randomUUID();
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    pending.set(id, res);
    res.on("close", () => { if (pending.delete(id)) send({ id, type: "cancel" }); });
    send({ id, type: "request", headers: req.headers, body: Buffer.concat(chunks).toString("base64") });
  } catch { res.destroy(); }
});
server.listen(18443, "127.0.0.1", () => send({ type: "ready" }));
for await (const line of readline.createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const res = pending.get(frame.id);
  if (!res || res.destroyed) continue;
  if (frame.type === "head") res.writeHead(frame.status, { "content-type": frame.contentType });
  if (frame.type === "data") await new Promise(done => res.write(Buffer.from(frame.body, "base64"), done));
  if (frame.type === "end") { pending.delete(frame.id); res.end(); }
}
server.closeAllConnections();
server.close();
