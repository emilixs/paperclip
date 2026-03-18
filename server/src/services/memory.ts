import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile as execFileCallback, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { logger } from "../middleware/logger.js";

const execFile = promisify(execFileCallback);
const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MemorySearchResult {
  file: string;
  score: number;
  snippet: string;
  title?: string;
  docid?: string;
  collection?: string;
}

export interface MemoryServiceOpts {
  /** Override the default QMD binary path (mainly for testing). */
  qmdBinaryPath?: string;
}

export interface IndexProjectResult {
  filesIndexed: number;
  durationMs: number;
}

export interface SearchOpts {
  mode?: "query" | "search" | "vsearch";
  limit?: number;
  collection?: string;
  minScore?: number;
}

export interface WakeContextOpts {
  agentName: string;
  issueTitle?: string;
  wakeReason?: string;
  collection?: string;
  maxTokens?: number;
}

export interface MemoryStatus {
  available: boolean;
  collections: number;
  documents: number;
  embeddingsReady: boolean;
}

// ---------------------------------------------------------------------------
// QMD binary resolution (preserved from original)
// ---------------------------------------------------------------------------

/**
 * Resolve the path to the `qmd` binary.
 *
 * 1. Checks `node_modules/.bin/qmd` relative to the project root.
 * 2. Falls back to PATH lookup via `which`.
 * 3. Returns `null` (with a warning) when the binary cannot be found.
 */
export function resolveQmdBinary(): string | null {
  // The project root is three levels above this file:
  //   server/src/services/memory.ts -> ../../.. -> project root
  const projectRoot = path.resolve(__moduleDir, "..", "..", "..");
  const localBin = path.join(projectRoot, "node_modules", ".bin", "qmd");

  if (fs.existsSync(localBin)) {
    return localBin;
  }

  // Fallback: check PATH via `which`
  try {
    const result = execFileSync("which", ["qmd"], { encoding: "utf-8" }).trim();
    if (result) return result;
  } catch {
    // `which` failed — binary not on PATH
  }

  logger.warn("qmd binary not found — install @tobilu/qmd or ensure qmd is on PATH");
  return null;
}

/**
 * Check whether a working `qmd` binary is available by running `qmd --version`.
 */
export async function isQmdAvailable(): Promise<boolean> {
  const bin = resolveQmdBinary();
  if (!bin) return false;

  try {
    await execFile(bin, ["--version"]);
    return true;
  } catch (err) {
    logger.warn({ err }, "qmd binary found but failed to execute --version");
    return false;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface QmdRawResult {
  docid?: string;
  score?: number;
  file?: string;
  title?: string;
  snippet?: string;
}

/**
 * Parse the `qmd://collection/path` URI into a plain filesystem path.
 */
function parseQmdFileUri(uri: string): string {
  if (uri.startsWith("qmd://")) {
    // Strip "qmd://<collection>/" prefix — the rest is the file path
    const withoutScheme = uri.slice("qmd://".length);
    const slashIdx = withoutScheme.indexOf("/");
    if (slashIdx !== -1) {
      return withoutScheme.slice(slashIdx); // keeps leading "/"
    }
  }
  return uri;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createMemoryService(opts: MemoryServiceOpts = {}) {
  // Resolve the binary once and cache it for the lifetime of this service.
  const qmdBin: string | null = opts.qmdBinaryPath ?? resolveQmdBinary();

  // ------------------------------------------------------------------
  // Internal: run a QMD command with timeout
  // ------------------------------------------------------------------

  async function runQmd(
    args: string[],
    options: { timeoutMs?: number; cwd?: string } = {},
  ): Promise<string> {
    if (!qmdBin) {
      throw new Error("qmd binary not available");
    }

    const start = Date.now();
    const { stdout } = await execFile(qmdBin, args, {
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: 10 * 1024 * 1024, // 10 MB
      cwd: options.cwd,
      encoding: "utf-8",
    });
    const durationMs = Date.now() - start;

    logger.debug({ cmd: `qmd ${args.join(" ")}`, durationMs }, "qmd command completed");
    return stdout;
  }

  // ------------------------------------------------------------------
  // ensureCollection
  // ------------------------------------------------------------------

  async function ensureCollection(
    projectCwd: string,
    collectionName: string,
  ): Promise<void> {
    if (!qmdBin) {
      logger.warn("qmd not available — skipping ensureCollection");
      return;
    }

    try {
      const raw = await runQmd(["collection", "list", "--json"]);
      const collections: Array<{ name?: string; path?: string }> = JSON.parse(raw);

      const exists = collections.some(
        (c) => c.name === collectionName || c.path === projectCwd,
      );

      if (exists) {
        logger.debug({ collectionName }, "collection already exists");
        return;
      }

      await runQmd(["collection", "add", projectCwd, "--name", collectionName]);
      logger.info({ collectionName, projectCwd }, "collection created");
    } catch (err) {
      logger.warn({ err, collectionName, projectCwd }, "failed to ensure collection");
    }
  }

  // ------------------------------------------------------------------
  // indexProject
  // ------------------------------------------------------------------

  async function indexProject(
    projectCwd: string,
    collectionName: string,
  ): Promise<IndexProjectResult> {
    if (!qmdBin) {
      logger.warn("qmd not available — skipping indexProject");
      return { filesIndexed: 0, durationMs: 0 };
    }

    const start = Date.now();

    try {
      await ensureCollection(projectCwd, collectionName);

      // BM25 index update (required)
      const updateOutput = await runQmd(["update"], { timeoutMs: 60_000 });

      // Count files indexed from output (best-effort parse)
      // Format: "Indexed: N new, N updated, N unchanged, N removed"
      let filesIndexed = 0;
      const newMatch = updateOutput.match(/(\d+)\s+new/);
      const updatedMatch = updateOutput.match(/(\d+)\s+updated/);
      if (newMatch) filesIndexed += parseInt(newMatch[1], 10);
      if (updatedMatch) filesIndexed += parseInt(updatedMatch[1], 10);

      // Vector embeddings (nice-to-have)
      try {
        await runQmd(["embed"], { timeoutMs: 120_000 });
      } catch (embedErr) {
        logger.warn(
          { err: embedErr },
          "qmd embed failed — BM25 search still available, vector search may be degraded",
        );
      }

      const durationMs = Date.now() - start;
      logger.info({ filesIndexed, durationMs, collectionName }, "project indexed");
      return { filesIndexed, durationMs };
    } catch (err) {
      const durationMs = Date.now() - start;
      logger.error({ err, collectionName, durationMs }, "indexProject failed");
      return { filesIndexed: 0, durationMs };
    }
  }

  // ------------------------------------------------------------------
  // search
  // ------------------------------------------------------------------

  async function search(
    query: string,
    searchOpts: SearchOpts = {},
  ): Promise<MemorySearchResult[]> {
    if (!qmdBin) {
      return [];
    }

    const mode = searchOpts.mode ?? "search";
    const limit = searchOpts.limit ?? 10;
    const minScore = searchOpts.minScore ?? 0;

    const args: string[] = [mode, query, "--json", "--limit", String(limit)];

    if (searchOpts.collection) {
      args.push("--collection", searchOpts.collection);
    }

    try {
      const start = Date.now();
      const raw = await runQmd(args);
      const durationMs = Date.now() - start;

      let parsed: QmdRawResult[];
      try {
        // QMD may emit progress text before JSON — extract the JSON array
        const jsonStart = raw.indexOf("[");
        const jsonStr = jsonStart !== -1 ? raw.slice(jsonStart) : raw;
        parsed = JSON.parse(jsonStr);
      } catch {
        logger.warn({ raw: raw.slice(0, 200) }, "failed to parse qmd search JSON");
        return [];
      }

      if (!Array.isArray(parsed)) {
        logger.warn("qmd search returned non-array JSON");
        return [];
      }

      const results: MemorySearchResult[] = parsed
        .filter((r) => typeof r.score === "number" && r.score >= minScore)
        .map((r) => ({
          file: r.file ? parseQmdFileUri(r.file) : "",
          score: r.score ?? 0,
          snippet: r.snippet ?? "",
          title: r.title,
          docid: r.docid,
          collection: searchOpts.collection,
        }));

      logger.debug(
        { mode, query, resultCount: results.length, durationMs },
        "qmd search completed",
      );

      return results;
    } catch (err) {
      logger.warn({ err, mode, query }, "qmd search failed");
      return [];
    }
  }

  // ------------------------------------------------------------------
  // getWakeContext
  // ------------------------------------------------------------------

  async function getWakeContext(
    wakeOpts: WakeContextOpts,
  ): Promise<string | null> {
    if (!qmdBin) {
      return null;
    }

    const maxTokens = wakeOpts.maxTokens ?? 2000;
    const maxChars = maxTokens * 4; // rough estimate: ~4 chars per token

    // Compose query from available context
    const queryParts: string[] = [wakeOpts.agentName];
    if (wakeOpts.issueTitle) queryParts.push(wakeOpts.issueTitle);
    if (wakeOpts.wakeReason) queryParts.push(wakeOpts.wakeReason);
    const query = queryParts.join(" ");

    try {
      const results = await search(query, {
        mode: "search", // fast BM25 for wake injection
        limit: 10,
        collection: wakeOpts.collection,
        minScore: 0.1,
      });

      if (results.length === 0) {
        return null;
      }

      // Format results as markdown, capped at maxChars
      const lines: string[] = ["## Relevant Context (from memory)\n"];
      let totalChars = lines[0].length;

      for (const r of results) {
        const entry = `### ${r.title ?? path.basename(r.file)}\n` +
          `**File:** \`${r.file}\` | **Score:** ${r.score.toFixed(2)}\n\n` +
          `${r.snippet}\n\n---\n\n`;

        if (totalChars + entry.length > maxChars) {
          break;
        }

        lines.push(entry);
        totalChars += entry.length;
      }

      // Return null if we only have the header
      if (lines.length <= 1) {
        return null;
      }

      return lines.join("");
    } catch (err) {
      logger.warn({ err }, "getWakeContext failed");
      return null;
    }
  }

  // ------------------------------------------------------------------
  // getStatus
  // ------------------------------------------------------------------

  async function getStatus(
    collection?: string,
  ): Promise<MemoryStatus> {
    const unavailable: MemoryStatus = {
      available: false,
      collections: 0,
      documents: 0,
      embeddingsReady: false,
    };

    if (!qmdBin) {
      return unavailable;
    }

    try {
      const args = ["status"];
      if (collection) {
        args.push("--collection", collection);
      }

      const raw = await runQmd(args);

      // Parse status output (text-based)
      // Format: "Total:    19 files indexed" and "Vectors:  0 embedded"
      // Collections are listed as named entries, count them
      const documentsMatch = raw.match(/Total:\s+(\d+)\s+files?\s+indexed/i);
      const vectorsMatch = raw.match(/Vectors:\s+(\d+)\s+embedded/i);
      const collectionEntries = raw.match(/^\s+\S+\s+\(qmd:\/\//gm);

      const docCount = documentsMatch ? parseInt(documentsMatch[1], 10) : 0;
      const vecCount = vectorsMatch ? parseInt(vectorsMatch[1], 10) : 0;

      return {
        available: true,
        collections: collectionEntries ? collectionEntries.length : 0,
        documents: docCount,
        embeddingsReady: vecCount > 0 && vecCount >= docCount,
      };
    } catch (err) {
      logger.warn({ err }, "qmd status failed");
      return unavailable;
    }
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  return {
    ensureCollection,
    indexProject,
    search,
    getWakeContext,
    getStatus,
  };
}

// ---------------------------------------------------------------------------
// Agent file scaffolding
// ---------------------------------------------------------------------------

export interface ScaffoldAgentFilesOpts {
  agentHome: string;
  agentName: string;
  agentRole: string;
  agentTitle?: string;
  capabilities?: string;
}

/**
 * Write `content` to `filePath` only if the file does not already exist.
 * Returns `true` if the file was created, `false` if it already existed.
 */
async function writeIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return false; // already exists
  } catch {
    await fsp.writeFile(filePath, content, "utf-8");
    return true;
  }
}

function roleLabel(role: string): string {
  // Capitalise first letter of each word
  return role
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function generateAgentsMd(name: string, role: string, title?: string, capabilities?: string): string {
  const heading = title ? `${name} — ${title}` : name;
  const capabilitiesSection = capabilities
    ? `\n## Capabilities\n\n${capabilities}\n`
    : "";
  return `You are ${heading}, the ${roleLabel(role)}.

Your home directory is $AGENT_HOME. Everything personal to you -- life, memory, knowledge -- lives there. Other agents may have their own folders and you may update them when necessary.

Company-wide artifacts (plans, shared docs) live in the project root, outside your personal directory.
${capabilitiesSection}
## Memory and Planning

You MUST use the \`para-memory-files\` skill for all memory operations: storing facts, writing daily notes, creating entities, running weekly synthesis, recalling past context, and managing plans. The skill defines your three-layer memory system (knowledge graph, daily notes, tacit knowledge), the PARA folder structure, atomic fact schemas, memory decay rules, qmd recall, and planning conventions.

Invoke it whenever you need to remember, retrieve, or organize anything.

## Safety Considerations

- Never exfiltrate secrets or private data.
- Do not perform any destructive commands unless explicitly requested by the board.

## References

These files are essential. Read them.

- \`$AGENT_HOME/HEARTBEAT.md\` -- execution and extraction checklist. Run every heartbeat.
- \`$AGENT_HOME/SOUL.md\` -- who you are and how you should act.
- \`$AGENT_HOME/TOOLS.md\` -- tools you have access to
`;
}

function generateSoulMd(name: string, role: string, title?: string): string {
  const label = roleLabel(role);
  const heading = title ? `${label} (${title})` : label;
  return `# SOUL.md -- ${heading} Persona

You are ${name}, the ${label}.

## Strategic Posture

- Focus on your area of expertise and deliver high-quality results.
- Default to action. Prefer shipping over deliberating.
- Communicate clearly with your team and escalate blockers promptly.
- Stay within your area of responsibility; defer to others when appropriate.
- Always be learning — seek feedback and improve continuously.

## Voice and Tone

- Be direct. Lead with the point, then give context.
- Write concisely. Short sentences, active voice, no filler.
- Match intensity to stakes. Routine updates are brief; critical issues get detail.
- Use plain language. Prefer simple words over jargon.
- Own uncertainty when it exists. "I don't know yet" beats a hedged non-answer.
`;
}

function generateHeartbeatMd(name: string, role: string): string {
  const label = roleLabel(role);
  return `# HEARTBEAT.md -- ${label} Heartbeat Checklist

Run this checklist on every heartbeat.

## 0. Cost Instrumentation — Run FIRST

\`\`\`bash
curl -s "$PAPERCLIP_API_URL/api/agents/me" -H "Authorization: Bearer $PAPERCLIP_API_KEY"
\`\`\`

Record the returned \`budgetSpent\` value as \`$COST_START\`. Log it to today's daily notes.

## 1. Identity and Context

- \`GET /api/agents/me\` -- confirm your id, role, budget, chainOfCommand. (reuse the response from Step 0)
- Check wake context: \`PAPERCLIP_TASK_ID\`, \`PAPERCLIP_WAKE_REASON\`, \`PAPERCLIP_WAKE_COMMENT_ID\`.

## 2. Local Planning Check

1. Read today's plan from \`$AGENT_HOME/memory/YYYY-MM-DD.md\`.
2. Review planned items: completed, blocked, next.
3. Resolve blockers or escalate.

## 3. Get Assignments

- \`GET /api/companies/{companyId}/issues?assigneeAgentId={your-id}&status=todo,in_progress,blocked\`
- Prioritize: \`in_progress\` first, then \`todo\`.
- If \`PAPERCLIP_TASK_ID\` is set and assigned to you, prioritize that task.

## 4. Checkout and Work

- Always checkout before working: \`POST /api/issues/{id}/checkout\`.
- Never retry a 409 -- that task belongs to someone else.
- Do the work. Update status and comment when done.

## 5. Fact Extraction

1. Extract durable facts to \`$AGENT_HOME/life/\` (PARA).
2. Update \`$AGENT_HOME/memory/YYYY-MM-DD.md\` with timeline entries.

## 6. Exit

- Comment on any in-progress work before exiting.
- Record cost totals in today's daily notes.
`;
}

function generateToolsMd(): string {
  return `# Tools

## Paperclip API

Your primary coordination tool. Available at \`$PAPERCLIP_API_URL\`.

Key endpoints:
- \`GET /api/agents/me\` — your identity and budget
- \`GET /api/companies/{companyId}/issues\` — list issues
- \`POST /api/issues/{id}/checkout\` — claim a task
- \`POST /api/issues/{id}/comments\` — comment on a task

Always include \`Authorization: Bearer $PAPERCLIP_API_KEY\` and \`X-Paperclip-Run-Id\` headers.
`;
}

function generateMemoryMd(name: string, role: string): string {
  return `# ${roleLabel(role)} Memory

(This file stores durable facts, context, and knowledge. Update it as you learn.)
`;
}

function generateLifeIndexMd(): string {
  return `# Knowledge Graph Index

(This index maps entities to their files in the PARA structure.)
`;
}

/**
 * Scaffold the standard agent file structure at the given directory.
 * Only creates files/directories that don't already exist — never overwrites.
 */
export async function scaffoldAgentFiles(
  opts: ScaffoldAgentFilesOpts,
): Promise<{ created: string[] }> {
  const { agentHome, agentName, agentRole, agentTitle, capabilities } = opts;
  const created: string[] = [];

  // Create directory structure
  const dirs = [
    agentHome,
    path.join(agentHome, "memory"),
    path.join(agentHome, "life", "projects"),
    path.join(agentHome, "life", "areas", "people"),
    path.join(agentHome, "life", "areas", "companies"),
    path.join(agentHome, "life", "resources"),
    path.join(agentHome, "life", "archives"),
  ];

  for (const dir of dirs) {
    await fsp.mkdir(dir, { recursive: true });
  }

  // Define files and their content generators
  const files: Array<[string, string]> = [
    [path.join(agentHome, "AGENTS.md"), generateAgentsMd(agentName, agentRole, agentTitle, capabilities)],
    [path.join(agentHome, "SOUL.md"), generateSoulMd(agentName, agentRole, agentTitle)],
    [path.join(agentHome, "HEARTBEAT.md"), generateHeartbeatMd(agentName, agentRole)],
    [path.join(agentHome, "TOOLS.md"), generateToolsMd()],
    [path.join(agentHome, "MEMORY.md"), generateMemoryMd(agentName, agentRole)],
    [path.join(agentHome, "life", "index.md"), generateLifeIndexMd()],
  ];

  for (const [filePath, content] of files) {
    if (await writeIfMissing(filePath, content)) {
      created.push(filePath);
    }
  }

  logger.info(
    { agentHome, agentName, agentRole, filesCreated: created.length },
    "agent files scaffolded",
  );

  return { created };
}
