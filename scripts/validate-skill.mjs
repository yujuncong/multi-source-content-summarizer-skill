import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve("skills/multi-source-content-summarizer");
const text = (await readFile(path.join(root, "SKILL.md"), "utf8")).replace(/\r\n?/g, "\n");
const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
if (!match) throw new Error("SKILL.md must start with YAML frontmatter");
const lines = match[1].split("\n").filter(Boolean); const keys = lines.map((line) => line.split(":", 1)[0]);
if (keys.join(",") !== "name,description") throw new Error("Skill frontmatter must contain only name and description");
const name = lines[0].slice(lines[0].indexOf(":") + 1).trim(); const description = lines[1].slice(lines[1].indexOf(":") + 1).trim();
if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name !== path.basename(root)) throw new Error("Skill name is invalid or does not match its directory");
if (!description.startsWith("Use when ") || description.length > 500) throw new Error("Skill description must be a concise Use when trigger");
const setup = path.join(root, "references", "setup.md"); await readFile(setup, "utf8");
const openai = await readFile(path.join(root, "agents", "openai.yaml"), "utf8");
for (const field of ["display_name:", "short_description:", "default_prompt:"]) if (!openai.includes(field)) throw new Error(`agents/openai.yaml is missing ${field}`);
process.stdout.write("Skill validation passed\n");
