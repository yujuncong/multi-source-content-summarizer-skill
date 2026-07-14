import { createInterface, type Interface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";

export const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;

export interface PromptIo {
  readonly questions?: readonly string[];
  ask(question: string, signal: AbortSignal): Promise<string>;
}

export interface PromptOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export async function withAbortTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: PromptOptions = {},
): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  const onAbort = () => controller.abort(options.signal?.reason ?? new Error("Operation aborted"));
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`Operation timed out after ${timeoutMs}ms`)), timeoutMs);
  let removeAbortRejection: () => void = () => undefined;
  try {
    const abortRejection = new Promise<never>((_resolve, reject) => {
      const rejectOnAbort = () => reject(controller.signal.reason ?? new Error("Operation aborted"));
      controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
      removeAbortRejection = () => controller.signal.removeEventListener("abort", rejectOnAbort);
      if (controller.signal.aborted) rejectOnAbort();
    });
    return await Promise.race([operation(controller.signal), abortRejection]);
  } finally {
    clearTimeout(timer);
    removeAbortRejection();
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export class ScriptedPromptIo implements PromptIo {
  readonly questions: string[] = [];
  readonly #answers: string[];

  constructor(answers: readonly string[]) {
    this.#answers = [...answers];
  }

  get remainingAnswers(): number {
    return this.#answers.length;
  }

  assertExhausted(): void {
    if (this.remainingAnswers !== 0) throw new Error(`${this.remainingAnswers} unused scripted answers`);
  }

  async ask(question: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw signal.reason ?? new Error("Prompt aborted");
    this.questions.push(question);
    const answer = this.#answers.shift();
    if (answer === undefined) throw new Error(`No scripted answer remains for: ${question}`);
    return answer;
  }
}

export class ReadlinePromptIo implements PromptIo {
  readonly #readline: Interface;

  constructor(input: Readable = process.stdin, output: Writable = process.stdout) {
    this.#readline = createInterface({ input, output });
  }

  ask(question: string, signal: AbortSignal): Promise<string> {
    return this.#readline.question(`${question}: `, { signal });
  }

  close(): void {
    this.#readline.close();
  }
}

export async function askRequired(
  io: PromptIo,
  question: string,
  options: PromptOptions = {},
): Promise<string> {
  const answer = (await withAbortTimeout((signal) => io.ask(question, signal), options)).trim();
  if (!answer) throw new Error("A non-empty answer is required");
  return answer;
}

export async function askYesNo(
  io: PromptIo,
  question: string,
  options: PromptOptions = {},
): Promise<boolean> {
  const answer = (await askRequired(io, `${question} (yes/no)`, options)).toLowerCase();
  if (answer === "yes" || answer === "y") return true;
  if (answer === "no" || answer === "n") return false;
  throw new Error(`Expected yes or no for: ${question}`);
}
