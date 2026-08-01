import { z } from "zod";

const modelConfigSchema = z
  .object({
    provider: z.enum(["openai", "openai-compatible"]),
    model: z.string().trim().min(1),
    baseUrl: z.string().trim().url().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.provider === "openai-compatible" && !value.baseUrl) context.addIssue({ code: "custom", path: ["baseUrl"], message: "baseUrl is required for the openai-compatible provider" });
  });

const aiProviderSchema = z.string().trim().pipe(z.enum(["openai", "openai-compatible"]));

const defaultVisualIntentTerms = [
  "screen", "screenshot", "ui", "interface", "chart", "diagram", "demo", "demonstration", "procedure", "step",
  "画面", "界面", "图表", "流程", "步骤", "演示", "操作", "截图",
];

const aiConfigSchema = z
  .object({
    provider: aiProviderSchema.optional(),
    baseUrl: z.string().trim().pipe(z.url()).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.provider === "openai-compatible" && !value.baseUrl) {
      context.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "baseUrl is required for the openai-compatible provider",
      });
    }
  });

const processingConfigSchema = z.object({
  documents: z.object({
    provider: z.literal("builtin").default("builtin"),
    complexLayoutFallback: z.literal("disabled").default("disabled"),
    imageOcr: z.enum(["disabled", "optional"]).default("optional"),
  }).strict().default({
    provider: "builtin",
    complexLayoutFallback: "disabled",
    imageOcr: "optional",
  }),
  transcription: z.object({
    wordTimestamps: z.enum(["disabled", "optional"]).default("optional"),
    diarization: z.literal("disabled").default("disabled"),
  }).strict().default({
    wordTimestamps: "optional",
    diarization: "disabled",
  }),
  visualRetrieval: z.object({
    autoEnabled: z.boolean().default(true),
    maxEntries: z.number().int().min(1).max(2_000).default(200),
    maxResults: z.number().int().min(1).max(24).default(12),
    intentTerms: z.array(z.string().trim().min(1).max(64)).min(1).max(64).default(defaultVisualIntentTerms),
  }).strict().superRefine((value, context) => {
    if (value.maxResults > value.maxEntries) {
      context.addIssue({ code: "custom", path: ["maxResults"], message: "maxResults must not exceed maxEntries" });
    }
  }).default({
    autoEnabled: true,
    maxEntries: 200,
    maxResults: 12,
    intentTerms: defaultVisualIntentTerms,
  }),
}).strict().default({
  documents: {
    provider: "builtin",
    complexLayoutFallback: "disabled",
    imageOcr: "optional",
  },
  transcription: {
    wordTimestamps: "optional",
    diarization: "disabled",
  },
  visualRetrieval: {
    autoEnabled: true,
    maxEntries: 200,
    maxResults: 12,
    intentTerms: defaultVisualIntentTerms,
  },
});

export const appConfigSchema = z
  .object({
    cacheRoot: z.string().trim().min(1),
    obsidian: z
      .object({
        vaultPath: z.string().trim().min(1),
      })
      .strict(),
    models: z
      .object({
        transcription: modelConfigSchema,
        vision: modelConfigSchema,
        summary: modelConfigSchema,
      })
      .strict(),
    ai: aiConfigSchema.optional(),
    processing: processingConfigSchema,
    connectors: z.object({
      baidu: z.object({ enabled: z.boolean(), authMode: z.literal("oauth2-access-token").optional() }).strict().optional(),
      x: z.object({ enabled: z.boolean(), authMode: z.literal("oauth2-pkce-user").optional() }).strict().optional(),
      bilibili: z.object({ enabled: z.boolean() }).strict().optional(),
      obsidian: z.object({ enabled: z.boolean(), vaultPath: z.string().trim().min(1).optional() }).strict().optional(),
      feishu: z.object({ enabled: z.boolean(), authMode: z.enum(["app-bot", "lark-cli-user"]).optional(), appId: z.string().trim().min(1).optional(), targetType: z.enum(["chat_id", "open_id"]).optional(), targetId: z.string().trim().min(1).optional(), schedule: z.literal("0 10 * * *").optional(), timezone: z.literal("Asia/Shanghai").optional() }).strict().superRefine((value, context) => { if (!value.enabled) return; for (const field of ["authMode", "targetType", "targetId"] as const) if (!value[field]) context.addIssue({ code: "custom", path: [field], message: `${field} is required when Feishu is enabled` }); if (value.authMode === "app-bot" && !value.appId) context.addIssue({ code: "custom", path: ["appId"], message: "appId is required for app-bot" }); if (value.authMode === "lark-cli-user" && value.appId) context.addIssue({ code: "custom", path: ["appId"], message: "appId must not be set for lark-cli-user" }); }).optional(),
    }).strict().optional(),
  })
  .strict();

export interface AppSecrets {
  aiApiKey?: string;
  aiApiKeys: Readonly<Partial<Record<"transcription" | "vision" | "summary", string>>>;
  feishuAppSecret?: string;
}

export type AppConfig = Omit<z.infer<typeof appConfigSchema>, "ai"> & {
  readonly ai: Readonly<z.infer<typeof aiConfigSchema>>;
  readonly secrets: Readonly<AppSecrets>;
};
