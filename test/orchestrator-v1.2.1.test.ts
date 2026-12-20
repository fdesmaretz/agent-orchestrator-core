import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Fastify, { FastifyInstance } from "fastify";
import OpenAI from "openai";
import { orchestratorRoutes } from "../src/routes/orchestrator.routes";
import { EngineService, LLMClientFactory } from "../src/services/engine.service";
import { AgentConfig } from "../src/contracts/workflow.dto";

interface CapturedCall {
  role: "router" | "agent";
  agentName: string;
  body: Record<string, unknown>;
  options?: OpenAI.RequestOptions;
}

type MockHandler = (
  body: Record<string, unknown>,
  options: OpenAI.RequestOptions | undefined,
  agent: AgentConfig,
  role: "router" | "agent"
) => Promise<unknown> | unknown;

function createMockClientFactory(
  handler: MockHandler
): { clientFactory: LLMClientFactory; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];

  const clientFactory: LLMClientFactory = (agent, role) => {
    const fakeClient = {
      chat: {
        completions: {
          create: async (
            body: Record<string, unknown>,
            options?: OpenAI.RequestOptions
          ) => {
            calls.push({ role, agentName: agent.name, body, options });
            return handler(body, options, agent, role);
          }
        }
      }
    };

    return fakeClient as unknown as OpenAI;
  };

  return { clientFactory, calls };
}

function makeCompletionResponse(content: unknown) {
  return {
    choices: [
      {
        message: {
          content
        }
      }
    ]
  };
}

async function* makeChunkStream(contents: unknown[]) {
  for (const content of contents) {
    yield {
      choices: [
        {
          delta: {
            content
          }
        }
      ]
    };
  }
}

async function buildApp(engineService: EngineService): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(orchestratorRoutes, { engineService });
  await app.ready();
  return app;
}

describe("agent-orchestrator-core v1.2.1", () => {
  it("1. reasoningEffort: forwards reasoning_effort='low' (and 'medium'/'high') in sync and SSE, and omits when absent", async () => {
    const { clientFactory, calls } = createMockClientFactory((body, _options, _agent, role) => {
      if (role === "router") {
        return makeCompletionResponse(
          JSON.stringify({ targetAgent: "TutorAgent", summary: "Aide rapide" })
        );
      }

      if (body.stream) {
        return makeChunkStream(["Réponse ", "rapide."]);
      }

      return makeCompletionResponse("Réponse rapide.");
    });

    const app = await buildApp(new EngineService({ clientFactory }));
    try {
      // A. Agent with reasoningEffort: "low" (sync & SSE), router without reasoningEffort
      const lowPayload = {
        inputText: "Explique Pythagore en 2 phrases",
        context: {},
        routerConfig: {
          name: "Router",
          model: "mistral-large-latest",
          provider: "mistral",
          systemPrompt: "Routeur"
        },
        agentsConfig: [
          {
            name: "TutorAgent",
            model: "mistral-large-latest",
            provider: "mistral",
            systemPrompt: "Tuteur interactif",
            reasoningEffort: "low"
          }
        ]
      };

      const syncRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: lowPayload
      });
      assert.equal(syncRes.statusCode, 200);
      assert.deepEqual(syncRes.json(), { outputText: "Réponse rapide." });
      assert.equal("reasoning_effort" in calls[0].body, false);
      assert.equal(calls[1].body.reasoning_effort, "low");

      const streamRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute/stream",
        payload: lowPayload
      });
      assert.equal(streamRes.statusCode, 200);
      assert.equal("reasoning_effort" in calls[2].body, false);
      assert.equal(calls[3].body.reasoning_effort, "low");
      assert.equal(calls[3].body.stream, true);

      // B. Router & agent with reasoningEffort omitted -> reasoning_effort key is never sent
      const omittedStart = calls.length;
      const omittedPayload = {
        inputText: "Explique Thalès",
        context: {},
        routerConfig: {
          name: "Router",
          model: "mistral-large-latest",
          provider: "mistral",
          systemPrompt: "Routeur"
        },
        agentsConfig: [
          {
            name: "TutorAgent",
            model: "mistral-large-latest",
            provider: "mistral",
            systemPrompt: "Tuteur interactif"
          }
        ]
      };

      const omittedSyncRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: omittedPayload
      });
      assert.equal(omittedSyncRes.statusCode, 200);
      assert.equal("reasoning_effort" in calls[omittedStart].body, false);
      assert.equal("reasoning_effort" in calls[omittedStart + 1].body, false);

      const omittedStreamRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute/stream",
        payload: omittedPayload
      });
      assert.equal(omittedStreamRes.statusCode, 200);
      assert.equal("reasoning_effort" in calls[omittedStart + 2].body, false);
      assert.equal("reasoning_effort" in calls[omittedStart + 3].body, false);

      // C. Router with reasoningEffort (both OpenAI structured output and Mistral fallback) & medium/high values
      for (const effort of ["medium", "high"] as const) {
        const start = calls.length;
        const payload = {
          inputText: "Démontre le théorème",
          context: {},
          routerConfig: {
            name: "OpenAIRouter",
            model: "o3-mini",
            provider: "openai",
            systemPrompt: "Routeur",
            reasoningEffort: "low"
          },
          agentsConfig: [
            {
              name: "TutorAgent",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Tuteur",
              reasoningEffort: effort
            }
          ]
        };

        const res = await app.inject({
          method: "POST",
          url: "/api/v1/execute",
          payload
        });
        assert.equal(res.statusCode, 200);
        assert.equal(calls[start].body.reasoning_effort, "low");
        assert.equal(calls[start + 1].body.reasoning_effort, effort);
      }
    } finally {
      await app.close();
    }
  });

  it("2. reasoningEffort: propagates per-agent across coordinator and sequential steps (sync & SSE)", async () => {
    const { clientFactory, calls } = createMockClientFactory((body, _options, agent, role) => {
      if (role === "router") {
        return makeCompletionResponse(
          JSON.stringify({ targetAgent: "Coordinator", summary: "Créer une fiche" })
        );
      }

      if (agent.name === "Coordinator") {
        return makeCompletionResponse(
          JSON.stringify({
            steps: [
              { agent: "Planner", instruction: "Planifier" },
              { agent: "Writer", instruction: "Rédiger" }
            ]
          })
        );
      }

      if (agent.name === "Planner") {
        return makeCompletionResponse("Plan détaillé");
      }

      if (body.stream) {
        return makeChunkStream(["Fiche ", "finale"]);
      }

      return makeCompletionResponse("Fiche finale");
    });

    const app = await buildApp(new EngineService({ clientFactory }));
    try {
      const coordinatorPayload = {
        inputText: "Crée une fiche sur les dérivées",
        context: {},
        routerConfig: {
          name: "Router",
          model: "mistral-large-latest",
          provider: "mistral",
          systemPrompt: "Routeur",
          reasoningEffort: "low"
        },
        agentsConfig: [
          {
            name: "Coordinator",
            model: "mistral-large-latest",
            provider: "mistral",
            systemPrompt: "Coordinateur",
            isCoordinator: true,
            reasoningEffort: "medium"
          },
          {
            name: "Planner",
            model: "mistral-large-latest",
            provider: "mistral",
            systemPrompt: "Planificateur: {{router_summary}}"
          },
          {
            name: "Writer",
            model: "mistral-large-latest",
            provider: "mistral",
            systemPrompt: "Rédacteur: {{parent_output}}",
            reasoningEffort: "low"
          }
        ]
      };

      // Sync coordinator workflow
      const syncStart = calls.length;
      const syncRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: coordinatorPayload
      });
      assert.equal(syncRes.statusCode, 200);
      assert.equal(calls[syncStart].body.reasoning_effort, "low"); // Router
      assert.equal(calls[syncStart + 1].body.reasoning_effort, "medium"); // Coordinator
      assert.equal("reasoning_effort" in calls[syncStart + 2].body, false); // Planner (omitted)
      assert.equal(calls[syncStart + 3].body.reasoning_effort, "low"); // Writer

      // SSE coordinator workflow
      const streamStart = calls.length;
      const streamRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute/stream",
        payload: coordinatorPayload
      });
      assert.equal(streamRes.statusCode, 200);
      assert.equal(calls[streamStart].body.reasoning_effort, "low"); // Router
      assert.equal(calls[streamStart + 1].body.reasoning_effort, "medium"); // Coordinator
      assert.equal("reasoning_effort" in calls[streamStart + 2].body, false); // Planner (omitted)
      assert.equal(calls[streamStart + 3].body.reasoning_effort, "low"); // Writer (SSE)
      assert.equal(calls[streamStart + 3].body.stream, true);
    } finally {
      await app.close();
    }
  });

  it("3. validation: rejects 'none' and other invalid reasoningEffort values with 400", async () => {
    const { clientFactory } = createMockClientFactory(() =>
      makeCompletionResponse("unused")
    );
    const app = await buildApp(new EngineService({ clientFactory }));
    try {
      for (const invalidValue of ["none", "minimal", "max", 1, true]) {
        const agentRes = await app.inject({
          method: "POST",
          url: "/api/v1/execute",
          payload: {
            inputText: "Test",
            context: {},
            routerConfig: {
              name: "Router",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Routeur"
            },
            agentsConfig: [
              {
                name: "Agent",
                model: "mistral-large-latest",
                provider: "mistral",
                systemPrompt: "Agent",
                reasoningEffort: invalidValue
              }
            ]
          }
        });
        assert.equal(agentRes.statusCode, 400);

        const routerRes = await app.inject({
          method: "POST",
          url: "/api/v1/execute",
          payload: {
            inputText: "Test",
            context: {},
            routerConfig: {
              name: "Router",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Routeur",
              reasoningEffort: invalidValue
            },
            agentsConfig: [
              {
                name: "Agent",
                model: "mistral-large-latest",
                provider: "mistral",
                systemPrompt: "Agent"
              }
            ]
          }
        });
        assert.equal(routerRes.statusCode, 400);
      }
    } finally {
      await app.close();
    }
  });
});
