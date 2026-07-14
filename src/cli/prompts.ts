export interface PromptIo {
  readonly questions?: readonly string[];
  ask(question: string): Promise<string>;
}

export class ScriptedPromptIo implements PromptIo {
  readonly questions: string[] = [];
  readonly #answers: string[];

  constructor(answers: readonly string[]) {
    this.#answers = [...answers];
  }

  async ask(question: string): Promise<string> {
    this.questions.push(question);
    const answer = this.#answers.shift();
    if (answer === undefined) throw new Error(`No scripted answer remains for: ${question}`);
    return answer;
  }
}

export async function askRequired(io: PromptIo, question: string): Promise<string> {
  const answer = (await io.ask(question)).trim();
  if (!answer) throw new Error("A non-empty answer is required");
  return answer;
}

export async function askYesNo(io: PromptIo, question: string): Promise<boolean> {
  const answer = (await askRequired(io, `${question} (yes/no)`)).toLowerCase();
  if (answer === "yes" || answer === "y") return true;
  if (answer === "no" || answer === "n") return false;
  throw new Error(`Expected yes or no for: ${question}`);
}
