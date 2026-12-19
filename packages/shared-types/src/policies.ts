import { z } from "zod";
import { PROTOCOLS, TURN_GUARD_STRATEGIES } from "./constants";

export const GuardrailConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    block_prompt_injection: z.boolean().default(false),
    redact_pii: z.boolean().default(false),
    blocked_patterns: z.array(z.string().min(1)).default([]),
    max_output_tokens: z.number().int().positive().nullable().optional(),
  })
  .strict();

export type GuardrailConfig = z.infer<typeof GuardrailConfigSchema>;

export const TurnGuardPolicySchema = z
  .object({
    id: z.string().uuid().optional(),
    name: z.string().min(1).max(128).optional(),
    enabled: z.boolean().default(true),
    max_turns: z.number().int().positive().max(1000).default(40),
    max_input_tokens: z.number().int().positive().max(2_000_000).default(120_000),
    strategy: z.enum(TURN_GUARD_STRATEGIES).default("head_tail"),
    preserve_system_messages: z.boolean().default(true),
    preserve_tool_pairs: z.boolean().default(true),
    keep_head_turns: z.number().int().nonnegative().max(100).default(2),
    keep_tail_turns: z.number().int().positive().max(500).default(16),
  })
  .strict();

export type TurnGuardPolicy = z.infer<typeof TurnGuardPolicySchema>;

export const TurnGuardCompactRequestSchema = z
  .object({
    protocol: z.enum(PROTOCOLS),
    policy: TurnGuardPolicySchema,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

export type TurnGuardCompactRequest = z.infer<typeof TurnGuardCompactRequestSchema>;

export const TurnGuardCompactResponseSchema = z
  .object({
    protocol: z.enum(PROTOCOLS),
    payload: z.record(z.string(), z.unknown()),
    compacted: z.boolean(),
    strategy_used: z.enum([...TURN_GUARD_STRATEGIES, "none"]),
    turns_before: z.number().int().nonnegative(),
    turns_after: z.number().int().nonnegative(),
    estimated_tokens_before: z.number().int().nonnegative(),
    estimated_tokens_after: z.number().int().nonnegative(),
    warnings: z.array(z.string()),
  })
  .strict();

export type TurnGuardCompactResponse = z.infer<typeof TurnGuardCompactResponseSchema>;

export const ModelPricingJsonSchema = z
  .object({
    input: z.number().int().nonnegative(),
    cached_input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
  })
  .strict();

export type ModelPricingJson = z.infer<typeof ModelPricingJsonSchema>;

export const ProviderPluginConfigSchema = z.record(z.string(), z.unknown());
export type ProviderPluginConfig = z.infer<typeof ProviderPluginConfigSchema>;
