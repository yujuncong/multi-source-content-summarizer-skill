import { z } from "zod";

const modelConfigSchema = z
  .object({
    model: z.string().trim().min(1),
  })
  .strict();

const aiProviderSchema = z.string().trim().pipe(z.enum(["openai", "openai-compatible"]));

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
  })
  .strict();

export interface AppSecrets {
  aiApiKey?: string;
}

export type AppConfig = Omit<z.infer<typeof appConfigSchema>, "ai"> & {
  readonly ai: Readonly<z.infer<typeof aiConfigSchema>>;
  readonly secrets: Readonly<AppSecrets>;
};
