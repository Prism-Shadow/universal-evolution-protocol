import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import { RsiError } from "@prismshadow/rsi-protocol";
import type { RsiIngestService } from "../service/ingest.js";
import type { RsiRepo } from "../store/repo.js";
import {
  EdgeRefusal,
  TRACES_PUSH_MAX_BYTES,
  inferPhase,
  isJsonContentType,
  v1ErrorResponse,
} from "./edge.js";
import { requireRsiAuth, type RsiEnv } from "./gate.js";

export interface ReceiverDeps {
  repo: RsiRepo;
  ingest: Pick<RsiIngestService, "ingestPush">;
  now: () => Date;
}

export function receiverRoutes(deps: ReceiverDeps): Hono<RsiEnv> {
  const app = new Hono<RsiEnv>();
  app.onError((err, c) => v1ErrorResponse(err, c));

  app.post(
    "/traces/push",
    bodyLimit({
      maxSize: TRACES_PUSH_MAX_BYTES,
      onError: () => {
        throw new RsiError("payload_too_large", "Request body exceeds the 16MB limit.", {
          phase: "push_traces",
        });
      },
    }),
    async (c, next) => {
      if (!isJsonContentType(c.req.header("content-type"))) {
        throw new EdgeRefusal(
          415,
          "invalid_request",
          "The body must be application/json.",
          "push_traces",
        );
      }
      await next();
    },
    requireRsiAuth(
      {
        findTokenByHash: (hash) => deps.repo.findTokenByHash(hash),
        getSource: (id) => deps.repo.getSource(id),
        touchToken: (id, at) => deps.repo.touchToken(id, at),
        now: deps.now,
      },
      { role: "ingest", scope: "traces:push", phase: "push_traces" },
    ),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        throw new RsiError("invalid_request", "The request body must be valid JSON.", {
          phase: "push_traces",
        });
      }
      // A previously issued ingest token cannot opt a pull-only source back
      // into push. Keep this check on the receiver, separate from approved
      // Console pulls that use the same storage service.
      const authorized = c.var.rsiAuth.source;
      const source = deps.repo.getSource(authorized.sourceId);
      if (!source || source.projectId !== authorized.projectId ||
          !source.connectionModes.includes("push") || !source.capabilities.traces.push) {
        throw new RsiError("permission_denied", "This source is not enabled for push.", {
          phase: "push_traces",
        });
      }
      return c.json(await deps.ingest.ingestPush(source, body));
    },
  );

  app.all("*", (c) => {
    throw new EdgeRefusal(
      404,
      "invalid_request",
      `No RSI endpoint ${c.req.method} ${c.req.path}.`,
      inferPhase(c.req.path),
    );
  });

  return app;
}
