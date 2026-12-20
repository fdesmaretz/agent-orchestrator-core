import { z } from "zod";

export const HistoryMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1, "History message content is required")
});

export const AgentConfigSchema = z.object({
  name: z.string().min(1, "Agent name is required"),
  model: z.string().min(1, "LLM model is required"),
  provider: z.enum(["openai", "mistral", "local"]),
  baseUrl: z.string().url("baseUrl must be a valid URL").optional(),
  systemPrompt: z.string().min(1, "System prompt is required"),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(32768).optional(),
  responseFormat: z.enum(["text", "json_object"]).optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  isCoordinator: z.boolean().optional().default(false)
}).superRefine((config, ctx) => {
  if (config.provider === "local" && !config.baseUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["baseUrl"],
      message: `baseUrl is required for provider '${config.provider}'`
    });
  }
});

export const ExecuteWorkflowSchema = z.object({
  inputText: z.string().min(1, "inputText is required"),
  history: z
    .array(HistoryMessageSchema)
    .max(50, "History cannot exceed 50 messages")
    .optional()
    .default([]),
  routerHistoryWindow: z
    .number()
    .int()
    .min(0)
    .max(20)
    .optional()
    .default(6),
  context: z.record(z.string(), z.any()),
  routerConfig: AgentConfigSchema,
  agentsConfig: z.array(AgentConfigSchema).min(1, "At least one agent configuration is required")
}).superRefine((input, ctx) => {
  const agentNames = input.agentsConfig.map(agent => agent.name);
  const uniqueAgentNames = new Set(agentNames);

  if (uniqueAgentNames.size !== agentNames.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["agentsConfig"],
      message: "Agent names must be unique"
    });
  }
});

export type HistoryMessage = z.infer<typeof HistoryMessageSchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type ExecuteWorkflowInput = z.infer<typeof ExecuteWorkflowSchema>;
export type ExecuteRequestPayload = ExecuteWorkflowInput;

export const WorkflowPlanSchema = z.object({
  steps: z.array(z.object({
    agent: z.string().min(1, "Agent name is required in workflow step"),
    instruction: z.string().min(1, "Instruction is required in workflow step")
  })).min(1, "At least one step is required in workflow plan")
});

export type WorkflowPlan = z.infer<typeof WorkflowPlanSchema>;
