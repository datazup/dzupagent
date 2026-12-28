import { isAbsolute, resolve } from "node:path";
import { readBounded } from "./cli-files.js";

const MAX_INSTANCE_FILE_BYTES = 256 * 1024;

export type Flags = Map<string, string | true>;

const VALUE_FLAGS = {
  digest: ["instance"],
  probe: ["instance", "out", "cwd", "at", "expect-digest"],
  run: [
    "instance",
    "expect-digest",
    "role",
    "prompt-file",
    "cwd",
    "result-file",
    "deadline-seconds",
    "contained-by",
    "packet",
    "at",
  ],
} as const;
const BOOLEAN_FLAGS = { digest: [], probe: ["session"], run: [] } as const;

/** A repeated flag, and a value that starts with `--`, are usage errors. */
export function parseFlags(
  command: "probe" | "run" | "digest",
  args: readonly string[],
): Flags | string {
  const flags: Flags = new Map();
  const values: readonly string[] = VALUE_FLAGS[command];
  const booleans: readonly string[] = BOOLEAN_FLAGS[command];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) return `unexpected argument ${arg.slice(0, 40)}`;
    const name = arg.slice(2);
    if (booleans.includes(name)) {
      if (flags.has(name)) return `--${name} given twice`;
      flags.set(name, true);
    } else if (values.includes(name)) {
      if (flags.has(name)) return `--${name} given twice`;
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) return `--${name} needs a value`;
      flags.set(name, value);
    } else return `unknown flag --${name.slice(0, 40)}`;
  }
  return flags;
}

export const flag = (flags: Flags, name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

export const absolute = (path: string, cwd: string): string =>
  isAbsolute(path) ? path : resolve(cwd, path);

export async function readInstanceFile(path: string, signal?: AbortSignal): Promise<unknown> {
  return JSON.parse(
    await readBounded(path, MAX_INSTANCE_FILE_BYTES, signal),
  ) as unknown;
}
const TERMINAL_ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|\u001b[@-Z\\-_]/gu;

/** Text for a person's terminal: escape sequences and every control or line-breaking character removed. */
export function cleanLine(text: string): string {
  return text.replace(TERMINAL_ESCAPES, "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "");
}
