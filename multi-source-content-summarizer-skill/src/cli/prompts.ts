import { createInterface, type Interface } from "node:readline/promises";
import { Writable, type Readable } from "node:stream";

export const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;

export interface PromptIo {
  readonly questions?: readonly string[];
  inform?(message: string): void | Promise<void>;
  ask(question: string, signal: AbortSignal): Promise<string>;
  askSecret(question: string, signal: AbortSignal): Promise<string>;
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
  readonly notices: string[] = [];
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

  inform(message: string): void {
    this.notices.push(message);
  }

  async ask(question: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw signal.reason ?? new Error("Prompt aborted");
    this.questions.push(question);
    const answer = this.#answers.shift();
    if (answer === undefined) throw new Error(`No scripted answer remains for: ${question}`);
    return answer;
  }

  askSecret(question: string, signal: AbortSignal): Promise<string> {
    return this.ask(question, signal);
  }
}

type QuestionInterface = Pick<Interface, "question" | "close">;

export interface ReadlinePromptDependencies {
  isTty?: boolean;
  createInterface?: (options: { input: Readable; output: Writable; terminal: boolean }) => QuestionInterface;
}

class MaskingWritable extends Writable {
  muted = false;

  constructor(readonly target: Writable) {
    super();
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.muted) {
      callback();
      return;
    }
    this.target.write(chunk, encoding, callback);
  }
}

export class ReadlinePromptIo implements PromptIo {
  readonly #readline: QuestionInterface;
  readonly #output: Writable;
  readonly #maskedOutput: MaskingWritable;
  readonly #isTty: boolean;

  constructor(
    input: Readable = process.stdin,
    output: Writable = process.stdout,
    dependencies: ReadlinePromptDependencies = {},
  ) {
    this.#output = output;
    this.#maskedOutput = new MaskingWritable(output);
    this.#isTty = dependencies.isTty ?? Boolean((input as Readable & { isTTY?: boolean }).isTTY);
    this.#readline = (dependencies.createInterface ?? createInterface)({
      input,
      output: this.#maskedOutput,
      terminal: this.#isTty,
    });
  }

  ask(question: string, signal: AbortSignal): Promise<string> {
    return this.#readline.question(`${question}: `, { signal });
  }

  inform(message: string): void {
    this.#output.write(`${message}\n`);
  }

  async askSecret(question: string, signal: AbortSignal): Promise<string> {
    this.#output.write(`${question}: `);
    this.#maskedOutput.muted = true;
    try {
      return await this.#readline.question("", { signal });
    } finally {
      this.#maskedOutput.muted = false;
      if (this.#isTty) this.#output.write("\n");
    }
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

export async function askSecretRequired(
  io: PromptIo,
  question: string,
  options: PromptOptions = {},
): Promise<string> {
  const answer = (await withAbortTimeout((signal) => io.askSecret(question, signal), options)).trim();
  if (!answer) throw new Error("A non-empty secret is required");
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
