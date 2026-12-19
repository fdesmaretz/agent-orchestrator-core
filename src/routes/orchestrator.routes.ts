import { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from "fastify";
import { ExecuteWorkflowSchema } from "../contracts/workflow.dto";
import { getConfiguredApiToken, isProduction } from "../config/runtime-config";
import { EngineService } from "../services/engine.service";

export interface OrchestratorRouteOptions extends FastifyPluginOptions {
  engineService?: EngineService;
}

export async function orchestratorRoutes(
  fastify: FastifyInstance,
  options: OrchestratorRouteOptions
) {
  const engineService = options.engineService ?? new EngineService();

  const authenticate = async (request: FastifyRequest, reply: FastifyReply) => {
    const expectedToken = getConfiguredApiToken();
    if (!expectedToken) {
      return;
    }

    const authorizationHeader = request.headers.authorization;
    if (!authorizationHeader?.startsWith("Bearer ")) {
      return reply.status(401).send({
        error: "Unauthorized",
        message: "Missing Bearer token"
      });
    }

    const providedToken = authorizationHeader.slice("Bearer ".length).trim();
    if (providedToken !== expectedToken) {
      return reply.status(401).send({
        error: "Unauthorized",
        message: "Invalid Bearer token"
      });
    }
  };

  // GET /health -> returns { status: "UP" }
  fastify.get("/health", async (request, reply) => {
    return { status: "UP" };
  });

  // POST /api/v1/execute -> validates and executes workflow
  fastify.post("/api/v1/execute", { preHandler: authenticate }, async (request, reply) => {
    const parseResult = ExecuteWorkflowSchema.safeParse(request.body);

    if (!parseResult.success) {
      return reply.status(400).send({
        error: "Bad Request",
        message: "Payload validation failed",
        details: parseResult.error.format()
      });
    }

    const abortController = new AbortController();
    const handleClientDisconnect = () => {
      if (!reply.raw.writableEnded && !abortController.signal.aborted) {
        abortController.abort();
      }
    };

    reply.raw.on("close", handleClientDisconnect);
    request.raw.on("aborted", handleClientDisconnect);

    try {
      const result = await engineService.run(parseResult.data, {
        signal: abortController.signal
      });
      return { outputText: result };
    } catch (error: unknown) {
      if (abortController.signal.aborted) {
        fastify.log.info("Client disconnected; aborted workflow execution");
        return;
      }

      fastify.log.error(error);
      const message = error instanceof Error
        ? error.message
        : "An error occurred during workflow execution";

      return reply.status(500).send({
        error: "Internal Server Error",
        message: "Workflow execution failed",
        ...(isProduction() ? {} : { details: message })
      });
    } finally {
      reply.raw.off("close", handleClientDisconnect);
      request.raw.off("aborted", handleClientDisconnect);
    }
  });

  // POST /api/v1/execute/stream -> executes workflow and streams responses back as SSE
  fastify.post("/api/v1/execute/stream", { preHandler: authenticate }, async (request, reply) => {
    const parseResult = ExecuteWorkflowSchema.safeParse(request.body);

    if (!parseResult.success) {
      return reply.status(400).send({
        error: "Bad Request",
        message: "Payload validation failed",
        details: parseResult.error.format()
      });
    }

    const abortController = new AbortController();
    const handleClientDisconnect = () => {
      if (!reply.raw.writableEnded && !abortController.signal.aborted) {
        abortController.abort();
      }
    };

    reply.raw.on("close", handleClientDisconnect);
    request.raw.on("aborted", handleClientDisconnect);

    const generator = engineService.runStream(parseResult.data, {
      signal: abortController.signal
    });
    let hijacked = false;

    try {
      // Verify that the initial routing step runs successfully before writing headers
      const firstResult = await generator.next();

      if (abortController.signal.aborted) {
        fastify.log.info("Client disconnected before SSE stream started");
        return;
      }

      if (firstResult.done) {
        return reply.status(500).send({
          error: "Internal Server Error",
          message: "Workflow stream execution failed: empty stream"
        });
      }

      // If preparation succeeded, take over raw response and write SSE headers
      reply.hijack();
      hijacked = true;

      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no" // Disable proxy buffering for streaming responsiveness
      });

      // Write the first chunk (selected agent / routing summary status)
      const firstChunk = firstResult.value;
      reply.raw.write(`event: ${firstChunk.event}\ndata: ${JSON.stringify(firstChunk.data)}\n\n`);

      // Write subsequent token chunks
      for await (const chunk of generator) {
        if (abortController.signal.aborted || reply.raw.destroyed) {
          break;
        }
        reply.raw.write(`event: ${chunk.event}\ndata: ${JSON.stringify(chunk.data)}\n\n`);
      }

      if (!abortController.signal.aborted && !reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write("event: done\ndata: [DONE]\n\n");
      }
    } catch (error: unknown) {
      if (abortController.signal.aborted) {
        fastify.log.info("Client disconnected; aborted SSE stream");
        return;
      }

      fastify.log.error(error);
      const message = error instanceof Error
        ? error.message
        : "An error occurred during workflow stream execution";

      if (!hijacked && !reply.raw.headersSent) {
        return reply.status(500).send({
          error: "Internal Server Error",
          message: "Workflow stream execution failed",
          ...(isProduction() ? {} : { details: message })
        });
      }

      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(`event: error\ndata: ${JSON.stringify({ message })}\n\n`);
      }
    } finally {
      reply.raw.off("close", handleClientDisconnect);
      request.raw.off("aborted", handleClientDisconnect);

      try {
        await generator.return();
      } catch {
        // Ignore cleanup errors when stream was aborted
      }

      if (hijacked && !reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
  });
}
