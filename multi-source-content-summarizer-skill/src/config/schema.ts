import { z } from "zod";

const modelConfigSchema = z
  .object({
    model: z.string().trim().min(1),
  })
  .strict();

const aiConfigSchema = z
  .object({
    provider: z.string().trim().min(1).optional(),
    baseUrl: z.url().optional(),
  })
  .strict();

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
