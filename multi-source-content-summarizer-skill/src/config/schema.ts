import { z } from "zod";

const modelConfigSchema = z
  .object({
    model: z.string().trim().min(1),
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
  })
  .strict();

export interface AppSecrets {
  openaiApiKey?: string;
}

export type AppConfig = z.infer<typeof appConfigSchema> & {
  readonly secrets: Readonly<AppSecrets>;
};
