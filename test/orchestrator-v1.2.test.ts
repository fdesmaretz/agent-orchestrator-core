import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Fastify, { FastifyInstance } from "fastify";
import OpenAI from "openai";
import { orchestratorRoutes } from "../src/routes/orchestrator.routes";
import {
  EngineService,
  LLMClientFactory,
  extractAssistantText
} from "../src/services/engine.service";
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

describe("agent-orchestrator-core v1.2", () => {
  it("extractAssistantText handles strings, Mistral thinking/text arrays, and edge cases", () => {
    assert.equal(extractAssistantText("Bonjour"), "Bonjour");
    assert.equal(
      extractAssistantText([
        { type: "thinking", thinking: [{ type: "text", text: "secret chain of thought" }] },
        { type: "text", text: "{\"subject\":\"Mathématiques\",\"quiz\":[]}" }
      ]),
      "{\"subject\":\"Mathématiques\",\"quiz\":[]}"
    );
    assert.equal(
      extractAssistantText([
        { type: "thinking", thinking: [{ type: "text", text: "only thinking" }] }
      ]),
      ""
    );
    assert.equal(
      extractAssistantText([
        "prefix ",
        { text: "implicit-text " },
        { type: "text", text: "explicit-text" },
        { type: "image_url", url: "https://example.com/a.png" },
        null
      ]),
      "prefix implicit-text explicit-text"
    );
    assert.equal(extractAssistantText(null), "");
    assert.equal(extractAssistantText(undefined), "");
    assert.equal(extractAssistantText(123), "");
  });

  it("1. responseFormat: forwards response_format={type:'json_object'} in sync, SSE, and coordinator final step, and omits when absent or 'text'", async () => {
    const { clientFactory, calls } = createMockClientFactory((body, _options, agent, role) => {
      if (role === "router") {
        if (agent.name === "CoordinatorRouter") {
          return makeCompletionResponse(
            JSON.stringify({ targetAgent: "Coordinator", summary: "Générer un quiz" })
          );
        }
        return makeCompletionResponse(
          JSON.stringify({ targetAgent: "QuizAgent", summary: "Quiz de maths" })
        );
      }

      if (agent.name === "Coordinator") {
        return makeCompletionResponse(
          JSON.stringify({
            steps: [
              { agent: "Planner", instruction: "Préparer les notions" },
              { agent: "QuizFormatter", instruction: "Produire le quiz en JSON" }
            ]
          })
        );
      }

      if (agent.name === "Planner") {
        return makeCompletionResponse("Notions: équations du premier degré");
      }

      if (body.stream) {
        return makeChunkStream(["{\"subject\":\"Maths\",", "\"quiz\":[]}"]);
      }

      return makeCompletionResponse("{\"subject\":\"Maths\",\"quiz\":[]}");
    });

    const app = await buildApp(new EngineService({ clientFactory }));
    try {
      // A. Simple agent with responseFormat: "json_object" (sync & SSE)
      const jsonPayload = {
        inputText: "Génère un quiz sur les équations",
        context: {},
        routerConfig: {
          name: "Router",
          model: "mistral-small-latest",
          provider: "mistral",
          systemPrompt: "Routeur"
        },
        agentsConfig: [
          {
            name: "QuizAgent",
            model: "mistral-small-latest",
            provider: "mistral",
            systemPrompt: "Prof de maths JSON",
            responseFormat: "json_object"
          }
        ]
      };

      const syncJsonRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: jsonPayload
      });
      assert.equal(syncJsonRes.statusCode, 200);
      assert.deepEqual(syncJsonRes.json(), {
        outputText: "{\"subject\":\"Maths\",\"quiz\":[]}"
      });

      // Router had no responseFormat -> omitted
      assert.equal("response_format" in calls[0].body, false);
      // Simple agent sync had responseFormat: "json_object" -> forwarded
      assert.deepEqual(calls[1].body.response_format, { type: "json_object" });

      const streamJsonRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute/stream",
        payload: jsonPayload
      });
      assert.equal(streamJsonRes.statusCode, 200);
      assert.equal("response_format" in calls[2].body, false);
      assert.deepEqual(calls[3].body.response_format, { type: "json_object" });

      // B. Simple agent without responseFormat and with responseFormat: "text" -> response_format omitted
      for (const responseFormat of [undefined, "text"] as const) {
        const startIndex = calls.length;
        const agentConfig: Record<string, unknown> = {
          name: "QuizAgent",
          model: "mistral-small-latest",
          provider: "mistral",
          systemPrompt: "Prof de maths texte"
        };
        if (responseFormat !== undefined) {
          agentConfig.responseFormat = responseFormat;
        }

        const payload = {
          inputText: "Explique les équations",
          context: {},
          routerConfig: {
            name: "Router",
            model: "mistral-small-latest",
            provider: "mistral",
            systemPrompt: "Routeur"
          },
          agentsConfig: [agentConfig]
        };

        const syncRes = await app.inject({
          method: "POST",
          url: "/api/v1/execute",
          payload
        });
        assert.equal(syncRes.statusCode, 200);
        assert.equal("response_format" in calls[startIndex + 1].body, false);

        const sseRes = await app.inject({
          method: "POST",
          url: "/api/v1/execute/stream",
          payload
        });
        assert.equal(sseRes.statusCode, 200);
        assert.equal("response_format" in calls[startIndex + 3].body, false);
      }

      // C. Coordinator final step with responseFormat: "json_object" (sync & SSE)
      const coordinatorPayload = {
        inputText: "Crée un quiz",
        context: {},
        routerConfig: {
          name: "CoordinatorRouter",
          model: "mistral-small-latest",
          provider: "mistral",
          systemPrompt: "Routeur"
        },
        agentsConfig: [
          {
            name: "Coordinator",
            model: "mistral-small-latest",
            provider: "mistral",
            systemPrompt: "Coordinateur",
            isCoordinator: true
          },
          {
            name: "Planner",
            model: "mistral-small-latest",
            provider: "mistral",
            systemPrompt: "Planificateur: {{router_summary}}"
          },
          {
            name: "QuizFormatter",
            model: "mistral-small-latest",
            provider: "mistral",
            systemPrompt: "Formateur JSON: {{parent_output}}",
            responseFormat: "json_object"
          }
        ]
      };

      const coordSyncStart = calls.length;
      const coordSyncRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: coordinatorPayload
      });
      assert.equal(coordSyncRes.statusCode, 200);
      assert.equal("response_format" in calls[coordSyncStart + 2].body, false); // Planner
      assert.deepEqual(calls[coordSyncStart + 3].body.response_format, {
        type: "json_object"
      }); // QuizFormatter (final step)

      const coordStreamStart = calls.length;
      const coordStreamRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute/stream",
        payload: coordinatorPayload
      });
      assert.equal(coordStreamRes.statusCode, 200);
      assert.equal("response_format" in calls[coordStreamStart + 2].body, false); // Planner
      assert.deepEqual(calls[coordStreamStart + 3].body.response_format, {
        type: "json_object"
      }); // QuizFormatter (final step SSE)

      // D. Validation rejects invalid responseFormat value with 400
      const invalidRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: {
          ...jsonPayload,
          agentsConfig: [
            {
              ...jsonPayload.agentsConfig[0],
              responseFormat: "xml"
            }
          ]
        }
      });
      assert.equal(invalidRes.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it("2. Mistral array + thinking chunks (SSE): suppresses thinking blocks and streams only visible text", async () => {
    const { clientFactory } = createMockClientFactory((body, _options, agent, role) => {
      if (role === "router") {
        if (agent.name === "CoordinatorRouter") {
          return makeCompletionResponse([
            { type: "thinking", thinking: [{ type: "text", text: "Choix du coordinateur..." }] },
            {
              type: "text",
              text: JSON.stringify({ targetAgent: "Coordinator", summary: "Fiche express" })
            }
          ]);
        }
        return makeCompletionResponse([
          { type: "thinking", thinking: [{ type: "text", text: "Choix du prof de physique..." }] },
          {
            type: "text",
            text: JSON.stringify({ targetAgent: "Prof Physique", summary: "Loi d'Ohm" })
          }
        ]);
      }

      if (agent.name === "Coordinator") {
        return makeCompletionResponse([
          { type: "thinking", thinking: [{ type: "text", text: "Planification interne..." }] },
          {
            type: "text",
            text: JSON.stringify({
              steps: [{ agent: "Writer", instruction: "Écrire la fiche" }]
            })
          }
        ]);
      }

      if (body.stream) {
        return makeChunkStream([
          [{ type: "thinking", thinking: [{ type: "text", text: "Réflexion interne 1..." }] }],
          [{ type: "thinking", thinking: [{ type: "text", text: "Réflexion interne 2..." }] }],
          [
            { type: "thinking", thinking: [{ type: "text", text: "Encore un peu de réflexion" }] },
            { type: "text", text: "La loi d'Ohm s'écrit " }
          ],
          [{ type: "text", text: "U = R × I." }],
          ""
        ]);
      }

      return makeCompletionResponse("unused");
    });

    const app = await buildApp(new EngineService({ clientFactory }));
    try {
      // Simple agent SSE
      const streamRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute/stream",
        payload: {
          inputText: "Rappelle-moi la loi d'Ohm",
          context: {},
          routerConfig: {
            name: "Router",
            model: "mistral-large-latest",
            provider: "mistral",
            systemPrompt: "Routeur"
          },
          agentsConfig: [
            {
              name: "Prof Physique",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Prof de physique"
            }
          ]
        }
      });

      assert.equal(streamRes.statusCode, 200);
      assert.equal(
        streamRes.body,
        [
          `event: status\ndata: ${JSON.stringify({ selectedAgent: "Prof Physique", summary: "Loi d'Ohm" })}\n\n`,
          `event: token\ndata: ${JSON.stringify({ text: "La loi d'Ohm s'écrit " })}\n\n`,
          `event: token\ndata: ${JSON.stringify({ text: "U = R × I." })}\n\n`,
          "event: done\ndata: [DONE]\n\n"
        ].join("")
      );
      assert.equal(streamRes.body.includes("Réflexion interne"), false);

      // Coordinator final step SSE
      const coordStreamRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute/stream",
        payload: {
          inputText: "Fais une fiche sur la loi d'Ohm",
          context: {},
          routerConfig: {
            name: "CoordinatorRouter",
            model: "mistral-large-latest",
            provider: "mistral",
            systemPrompt: "Routeur"
          },
          agentsConfig: [
            {
              name: "Coordinator",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Coordinateur",
              isCoordinator: true
            },
            {
              name: "Writer",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Rédacteur: {{router_summary}}"
            }
          ]
        }
      });

      assert.equal(coordStreamRes.statusCode, 200);
      assert.equal(
        coordStreamRes.body,
        [
          `event: status\ndata: ${JSON.stringify({ selectedAgent: "Coordinator", summary: "Fiche express" })}\n\n`,
          `event: status\ndata: ${JSON.stringify({ step: 1, agent: "Writer", status: "streaming", instruction: "Écrire la fiche" })}\n\n`,
          `event: token\ndata: ${JSON.stringify({ text: "La loi d'Ohm s'écrit " })}\n\n`,
          `event: token\ndata: ${JSON.stringify({ text: "U = R × I." })}\n\n`,
          "event: done\ndata: [DONE]\n\n"
        ].join("")
      );
      assert.equal(coordStreamRes.body.includes("Réflexion interne"), false);
    } finally {
      await app.close();
    }
  });

  it("3. Mistral array + thinking response (sync & router & coordinator): parses router/coordinator JSON and returns only text in outputText", async () => {
    const expectedQuizJson = JSON.stringify({
      subject: "Mathématiques",
      quiz: [{ question: "2 + 2 = ?", answer: "4" }]
    });

    const { clientFactory } = createMockClientFactory((_body, _options, agent, role) => {
      if (role === "router") {
        if (agent.name === "CoordinatorRouter") {
          return makeCompletionResponse([
            { type: "thinking", thinking: [{ type: "text", text: "Analyse de la demande..." }] },
            {
              type: "text",
              text: JSON.stringify({
                targetAgent: "Coordinator",
                summary: "Génération structurée"
              })
            }
          ]);
        }
        return makeCompletionResponse([
          { type: "thinking", thinking: [{ type: "text", text: "L'élève veut un quiz de maths." }] },
          {
            type: "text",
            text: JSON.stringify({
              targetAgent: "Prof Maths",
              summary: "Quiz d'arithmétique"
            })
          }
        ]);
      }

      if (agent.name === "Coordinator") {
        return makeCompletionResponse([
          { type: "thinking", thinking: [{ type: "text", text: "Je construis le plan." }] },
          {
            type: "text",
            text: JSON.stringify({
              steps: [
                { agent: "DraftAgent", instruction: "Brouillon" },
                { agent: "Prof Maths", instruction: "Finaliser le JSON" }
              ]
            })
          }
        ]);
      }

      if (agent.name === "DraftAgent") {
        return makeCompletionResponse([
          { type: "thinking", thinking: [{ type: "text", text: "Réflexion brouillon" }] },
          { type: "text", text: "Question simple sur l'addition" }
        ]);
      }

      return makeCompletionResponse([
        { type: "thinking", thinking: [{ type: "text", text: "Je vérifie le schéma JSON..." }] },
        { type: "text", text: expectedQuizJson }
      ]);
    });

    const app = await buildApp(new EngineService({ clientFactory }));
    try {
      // Simple sync execution with Mistral reasoning router + agent
      const syncRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: {
          inputText: "Génère un quiz de maths",
          context: {},
          routerConfig: {
            name: "Router",
            model: "mistral-small-latest",
            provider: "mistral",
            systemPrompt: "Routeur"
          },
          agentsConfig: [
            {
              name: "Prof Maths",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Prof de maths ({{router_summary}})",
              responseFormat: "json_object"
            }
          ]
        }
      });

      assert.equal(syncRes.statusCode, 200);
      assert.deepEqual(syncRes.json(), { outputText: expectedQuizJson });
      assert.deepEqual(JSON.parse(syncRes.json().outputText), {
        subject: "Mathématiques",
        quiz: [{ question: "2 + 2 = ?", answer: "4" }]
      });

      // Coordinator sync execution with Mistral reasoning responses on router, coordinator, intermediate and final steps
      const coordSyncRes = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        payload: {
          inputText: "Génère un quiz de maths via coordinateur",
          context: {},
          routerConfig: {
            name: "CoordinatorRouter",
            model: "mistral-small-latest",
            provider: "mistral",
            systemPrompt: "Routeur"
          },
          agentsConfig: [
            {
              name: "Coordinator",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Coordinateur",
              isCoordinator: true
            },
            {
              name: "DraftAgent",
              model: "mistral-small-latest",
              provider: "mistral",
              systemPrompt: "Brouillon: {{router_summary}}"
            },
            {
              name: "Prof Maths",
              model: "mistral-large-latest",
              provider: "mistral",
              systemPrompt: "Final: {{parent_output}}",
              responseFormat: "json_object"
            }
          ]
        }
      });

      assert.equal(coordSyncRes.statusCode, 200);
      assert.deepEqual(coordSyncRes.json(), { outputText: expectedQuizJson });
    } finally {
      await app.close();
    }
  });
});
