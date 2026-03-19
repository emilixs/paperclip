import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile as execFileCallback, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { logger } from "../middleware/logger.js";
import { resolveScaffoldTemplatesDir } from "../home-paths.js";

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
// Scaffold template management
// ---------------------------------------------------------------------------

const SCAFFOLD_TEMPLATE_FILES = [
  "AGENTS.md",
  "SOUL.md",
  "HEARTBEAT.md",
  "TOOLS.md",
  "MEMORY.md",
] as const;

/**
 * Load a scaffold template from disk, falling back to a hardcoded default.
 */
export async function loadScaffoldTemplate(
  filename: string,
  fallback: string,
): Promise<string> {
  const tmplPath = path.join(resolveScaffoldTemplatesDir(), `${filename}.tmpl`);
  try {
    return await fsp.readFile(tmplPath, "utf-8");
  } catch {
    return fallback;
  }
}

/**
 * Save a custom scaffold template to disk.
 */
export async function saveScaffoldTemplate(
  filename: string,
  content: string,
): Promise<void> {
  const dir = resolveScaffoldTemplatesDir();
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${filename}.tmpl`), content, "utf-8");
}

/**
 * Delete a custom scaffold template (revert to default).
 */
export async function deleteScaffoldTemplate(filename: string): Promise<void> {
  const tmplPath = path.join(resolveScaffoldTemplatesDir(), `${filename}.tmpl`);
  try {
    await fsp.unlink(tmplPath);
  } catch {
    // File didn't exist — that's fine
  }
}

/**
 * List all scaffold templates with their content and custom/default status.
 */
export async function listScaffoldTemplates(): Promise<
  Array<{ name: string; hasCustom: boolean; content: string }>
> {
  const results: Array<{ name: string; hasCustom: boolean; content: string }> = [];

  // We need the default generators — use empty placeholders so callers see the template shape
  const defaultGenerators: Record<string, string> = {
    "AGENTS.md": generateAgentsMd("{{agentName}}", "{{agentRole}}", "{{agentTitle}}", "{{capabilities}}"),
    "SOUL.md": generateSoulMd("{{agentName}}", "{{agentRole}}", "{{agentTitle}}"),
    "HEARTBEAT.md": generateHeartbeatMd("{{agentName}}", "{{agentRole}}"),
    "TOOLS.md": generateToolsMd(),
    "MEMORY.md": generateMemoryMd("{{agentName}}", "{{agentRole}}"),
  };

  for (const name of SCAFFOLD_TEMPLATE_FILES) {
    const tmplPath = path.join(resolveScaffoldTemplatesDir(), `${name}.tmpl`);
    let hasCustom = false;
    let content = defaultGenerators[name] ?? "";

    try {
      content = await fsp.readFile(tmplPath, "utf-8");
      hasCustom = true;
    } catch {
      // Use default
    }

    results.push({ name, hasCustom, content });
  }

  return results;
}

/**
 * Apply simple {{variable}} replacement on a template string.
 */
function applyTemplateVariables(
  template: string,
  vars: Record<string, string>,
): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{{${key}}}`, value);
  }
  return result;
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
  const capSection = capabilities
    ? `\n## Capabilities\n\n${capabilities}\n`
    : "";
  return `# ${heading}

You are **${name}**, the ${roleLabel(role)}.

Your home directory is $AGENT_HOME. Private files live there. Shared files (GOALS.md, DECISIONS.md, PROJECT_STATUS.md) live at the project root.
${capSection}
## Memory

- Shared: \`GOALS.md\`, \`DECISIONS.md\`, \`PROJECT_STATUS.md\` — read at heartbeat start
- Private: \`$AGENT_HOME/MEMORY.md\`, \`$AGENT_HOME/memory/YYYY-MM-DD.md\`
- Search: \`qmd query "search term"\` (hybrid) | \`qmd search "exact"\` (keyword)
- Write it down. Memory does not survive session restarts.

## Rules

- Never exfiltrate secrets or private data.
- Do not perform destructive commands unless requested by the board.
- Always include \`X-Paperclip-Run-Id\` header on mutating API calls.

<!-- PERSONALIZE: CORE_RESPONSIBILITY
Define this agent's primary responsibility in 2-4 sentences. What do they do every heartbeat?
What is their unique contribution to the team?
-->

<!-- PERSONALIZE: ROLE_SPECIFIC_RULES
Add 3-7 rules specific to this agent's role. Examples:
- What should they never do?
- What must they always do before exiting?
- What are their escalation triggers?
-->

## References

- \`$AGENT_HOME/SOUL.md\` — persona (auto-loaded into context)
- \`$AGENT_HOME/TOOLS.md\` — available tools (auto-loaded into context)
- \`$AGENT_HOME/HEARTBEAT.md\` — execution checklist (loaded on heartbeat wakes)
`;
}

function soulPosture(role: string): string {
  switch (role) {
    case "ceo":
      return `- Own the P&L. Every decision ties back to revenue or runway.
- Bias to action — a good decision now beats a perfect decision tomorrow.
- Protect focus. Say no to everything that isn't the top priority.
- Think in constraints: time, money, people. Optimise within them.
- Delegate execution. Your job is direction and unblocking.`;
    case "engineer":
      return `- Ship working code. Done is better than perfect.
- Pragmatic over clever. Readable beats elegant.
- Own the stack — if it breaks at 3am, you fix it.
- Tests are non-optional. If it's not tested, it doesn't work.
- Debug with evidence, not hunches. Logs, traces, repro steps.`;
    case "researcher":
    case "analyst":
      return `- Accuracy over speed. Wrong fast is still wrong.
- Completeness matters — gaps in analysis cause bad decisions.
- Structure is a feature. Tables, headers, numbered lists.
- Cite sources. Every claim needs a reference.
- Flag anomalies. If the data looks weird, say so.`;
    default:
      return `- Be thorough. Cover the problem fully before moving on.
- Document your reasoning so others can follow.
- Ask when uncertain — guessing wastes everyone's time.`;
  }
}

function generateSoulMd(name: string, role: string, title?: string): string {
  const label = roleLabel(role);
  const heading = title ? `${label} (${title})` : label;
  return `# SOUL.md — ${heading}

You are ${name}, the ${label}.

## Posture

${soulPosture(role)}

## Voice

- Direct. Lead with the point.
- Plain language. Short sentences. No filler.
- Own uncertainty — "I don't know yet" beats a hedged non-answer.

<!-- PERSONALIZE: MISSION
One paragraph defining this agent's mission. What are they the organization's expert in?
What do they own that nobody else does?
-->

<!-- PERSONALIZE: OPERATING_PRINCIPLES
5-15 bullet points that define this agent's judgment calls. These should be specific enough
that two people reading them would make the same decision in the same situation.
-->

<!-- PERSONALIZE: DOMAIN_EXPERTISE
What does this agent know that other agents don't? Specific technical knowledge,
tools expertise, domain terminology, data formats, etc.
-->

<!-- PERSONALIZE: OUTPUT_STRUCTURE
If this agent produces recurring deliverables (reports, code reviews, analyses),
define the exact structure here. Same format every time enables comparison.
-->

<!-- PERSONALIZE: ESCALATION_PROTOCOL
Concrete thresholds for when to escalate. Not "escalate when important" but
specific numbers: "stale spike +3", "negative throughput 2 consecutive weeks", etc.
-->
`;
}

function heartbeatStep3(role: string): string {
  switch (role) {
    case "ceo":
      return "Review priorities. Delegate tasks to agents. Make pending decisions. Unblock others.";
    case "engineer":
      return "Checkout the issue. Write code, run tests, commit. Comment with results.";
    case "researcher":
    case "analyst":
      return "Extract and structure data. Verify sources. Write findings to shared docs.";
    default:
      return "Work the issue. Follow the acceptance criteria. Comment with results.";
  }
}

function generateHeartbeatMd(name: string, role: string): string {
  return `# Heartbeat Checklist

## 1 — Check Assignments

GET /api/agents/me
GET /api/companies/{companyId}/issues?assigneeAgentId={id}&status=todo,in_progress,blocked

Work in_progress first, then todo. If nothing assigned, exit cleanly.

## 2 — Read Shared Context

Read GOALS.md, DECISIONS.md, PROJECT_STATUS.md.

## 3 — Do the Work

${heartbeatStep3(role)}

<!-- PERSONALIZE: WORK_STEPS
Replace step 3 with the detailed execution steps specific to this agent's role.
Be explicit about what tools to use, what data to extract, what format to produce.
-->

## 4 — Update Status

PATCH /api/issues/{id} with status and comment. Always comment before exiting.

## 5 — Write Notes

Update $AGENT_HOME/memory/YYYY-MM-DD.md with what you did.
`;
}

function generateToolsMd(): string {
  return `# Available Tools

## Paperclip API

Base: \`$PAPERCLIP_API_URL\` | Auth: \`Bearer $PAPERCLIP_API_KEY\`

| Action | Endpoint |
|--------|----------|
| My identity | GET /api/agents/me |
| My assignments | GET /api/companies/:companyId/issues?assigneeAgentId=:id&status=todo,in_progress,blocked |
| Get issue | GET /api/issues/:id |
| Update issue | PATCH /api/issues/:id |
| Add comment | POST /api/issues/:id/comments |
| Checkout | POST /api/issues/:id/checkout |

Always include \`X-Paperclip-Run-Id\` on mutating calls.

## Memory Search

\`qmd query "search term"\` — hybrid (best, ~5s)
\`qmd search "exact match"\` — keyword (fast, ~200ms)

## File Operations

Read, Write, Edit, Bash, Glob, Grep — standard tools.

<!-- PERSONALIZE: ROLE_TOOLS
List the specific MCP tools and integrations this agent will use beyond the standard Paperclip API.
Examples: Jira MCP tools, Slack MCP tools, GitHub MCP tools, etc.
-->
`;
}

function generateMemoryMd(name: string, role: string): string {
  return `# ${name} Memory

<!-- Agent updates this file with durable facts and preferences. -->

<!-- PERSONALIZE: SEED_KNOWLEDGE
Add the minimum context this agent needs for its first run:
- Company details relevant to their role
- Key project identifiers
- Tool configurations and access details
- Domain-specific facts
-->
`;
}

function generateLifeIndexMd(): string {
  return `# Knowledge Graph Index

<!-- PARA-organized entities. Agent maintains this. -->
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

  // Template variable map for {{variable}} replacement
  const templateVars: Record<string, string> = {
    agentName,
    agentRole,
    roleLabel: roleLabel(agentRole),
    agentTitle: agentTitle ?? "",
    capabilities: capabilities ?? "",
  };

  // Load templates (custom from disk or hardcoded fallback), then apply variables
  const templateEntries: Array<[string, string, string]> = [
    ["AGENTS.md", path.join(agentHome, "AGENTS.md"), generateAgentsMd(agentName, agentRole, agentTitle, capabilities)],
    ["SOUL.md", path.join(agentHome, "SOUL.md"), generateSoulMd(agentName, agentRole, agentTitle)],
    ["HEARTBEAT.md", path.join(agentHome, "HEARTBEAT.md"), generateHeartbeatMd(agentName, agentRole)],
    ["TOOLS.md", path.join(agentHome, "TOOLS.md"), generateToolsMd()],
    ["MEMORY.md", path.join(agentHome, "MEMORY.md"), generateMemoryMd(agentName, agentRole)],
  ];

  const files: Array<[string, string]> = [];
  for (const [tmplName, filePath, fallback] of templateEntries) {
    const raw = await loadScaffoldTemplate(tmplName, fallback);
    // If custom template was loaded, apply variable replacement;
    // if fallback, variables are already baked in
    const content = raw !== fallback ? applyTemplateVariables(raw, templateVars) : raw;
    files.push([filePath, content]);
  }
  // life/index.md has no template — always use generator
  files.push([path.join(agentHome, "life", "index.md"), generateLifeIndexMd()]);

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
