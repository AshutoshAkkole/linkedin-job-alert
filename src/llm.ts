import { spawn } from "node:child_process";
import os from "node:os";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

/**
 * One structured-output LLM call. The model returns JSON matching `schema`;
 * it never returns code or browser actions to execute.
 *
 * Two backends:
 *  - "cli": the Claude Code CLI in headless mode (`claude -p`), using your
 *    Claude Code login and plan usage instead of API billing.
 *  - "api": the Anthropic API (ANTHROPIC_API_KEY or `ant auth login`).
 */
export interface LLMCall<S extends z.ZodType> {
  backend: "cli" | "api";
  model: string;
  effort: string;
  system: string;
  /** Stable content (profile) first so it can be prompt-cached across calls. */
  stable: string;
  /** Per-call content (job description, page fields). */
  variable: string;
  schema: S;
}

export async function structured<S extends z.ZodType>(opts: LLMCall<S>): Promise<z.infer<S>> {
  return opts.backend === "api" ? viaApi(opts) : viaCli(opts);
}

// ---------------------------------------------------------------- CLI backend

const CLI_TIMEOUT_MS = 5 * 60_000;

/** JSON Schema for --json-schema, without the draft-2020-12 "$schema" header the CLI rejects. */
function cliSchema(schema: z.ZodType) {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

async function viaCli<S extends z.ZodType>(opts: LLMCall<S>): Promise<z.infer<S>> {
  const args = [
    "-p",
    "--model", opts.model,
    "--effort", opts.effort,
    "--system-prompt", opts.system,
    "--json-schema", JSON.stringify(cliSchema(opts.schema)),
    "--output-format", "json",
    // Page text is untrusted: no tools at all, so nothing in it can run commands
    // or read files. No settings, hooks, MCP servers or saved sessions either.
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--no-session-persistence",
  ];

  // Use the Claude Code login, not an API key, even if one is set for the API backend.
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("claude", args, { cwd: os.tmpdir(), env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("claude CLI timed out")); }, CLI_TIMEOUT_MS);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not start the claude CLI (${e.message}). Is Claude Code installed and on PATH?`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`claude CLI exited with ${code}: ${(err || out).slice(0, 500)}`));
    });
    child.stdin.end(opts.stable ? `${opts.stable}\n\n${opts.variable}` : opts.variable);
  });

  let result: { is_error?: boolean; result?: string; structured_output?: unknown };
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error(`claude CLI returned non-JSON output: ${stdout.slice(0, 300)}`);
  }
  if (result.is_error) throw new Error(`claude CLI error: ${String(result.result).slice(0, 500)}`);
  if (result.structured_output === undefined) throw new Error("claude CLI returned no structured output");
  return opts.schema.parse(result.structured_output);
}

// ---------------------------------------------------------------- API backend

let client: Anthropic | null = null;
type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// CLI aliases -> API model ids, so one config works with both backends.
const API_MODEL: Record<string, string> = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
};

async function viaApi<S extends z.ZodType>(opts: LLMCall<S>): Promise<z.infer<S>> {
  client ??= new Anthropic();
  const model = API_MODEL[opts.model] ?? opts.model;
  const response = await client.beta.messages.parse({
    model,
    max_tokens: 16000,
    output_config: {
      effort: opts.effort as Effort,
      format: betaZodOutputFormat(opts.schema),
    },
    // Haiku has no server-side fallback; the others retry on a fallback model if a classifier declines.
    ...(model.startsWith("claude-haiku")
      ? {}
      : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
    system: [{ type: "text", text: opts.system }],
    messages: [
      {
        role: "user",
        // The API rejects empty text blocks, so leave out an empty stable part.
        content: [
          ...(opts.stable ? [{ type: "text" as const, text: opts.stable, cache_control: { type: "ephemeral" as const } }] : []),
          { type: "text" as const, text: opts.variable },
        ],
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    throw new Error(`Model declined: ${response.stop_details?.explanation ?? "no explanation"}`);
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error("Model output hit max_tokens before finishing");
  }
  if (!response.parsed_output) throw new Error("Model returned no parseable output");
  return response.parsed_output as z.infer<S>;
}
