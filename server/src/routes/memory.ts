import { Router } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Db } from "@paperclipai/db";
import { agentService } from "../services/index.js";
import { createMemoryService } from "../services/memory.js";
import { notFound, unprocessable } from "../errors.js";

const execFileAsync = promisify(execFile);

const ALLOWED_EXTENSIONS = [".md", ".yaml", ".yml"];

/**
 * Auto-commit a file change in the agent's working directory.
 * Initializes a git repo if one doesn't exist.
 * Returns the commit SHA on success, or null if git operations failed.
 */
async function gitAutoCommit(
  cwd: string,
  relativePath: string,
  message: string,
): Promise<string | null> {
  try {
    // Initialize git repo if needed
    try {
      await fs.access(path.join(cwd, ".git"));
    } catch {
      await execFileAsync("git", ["init"], { cwd });
    }

    // Stage the file
    await execFileAsync("git", ["add", relativePath], { cwd });

    // Commit
    const { stdout } = await execFileAsync(
      "git",
      ["commit", "-m", message, "--allow-empty"],
      { cwd },
    );

    // Parse commit SHA from output like "[main abc1234] message"
    const match = stdout.match(/\[[\w./()-]+ ([a-f0-9]+)\]/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function memoryRoutes(db: Db) {
  const router = Router();
  const agents = agentService(db);
  const memorySvc = createMemoryService();

  // Helper: look up agent and derive collection name + cwd
  async function resolveAgent(agentId: string) {
    const agent = await agents.getById(agentId);
    if (!agent) throw notFound("Agent not found");
    const cwd =
      typeof agent.adapterConfig === "object" &&
      agent.adapterConfig !== null &&
      "cwd" in agent.adapterConfig
        ? String((agent.adapterConfig as Record<string, unknown>).cwd)
        : null;
    return { agent, cwd };
  }

  // GET /api/agents/:agentId/memory/search
  router.get("/agents/:agentId/memory/search", async (req, res) => {
    const { agentId } = req.params;
    const q = req.query.q as string | undefined;
    if (!q) {
      res.status(400).json({ error: "Query parameter 'q' is required" });
      return;
    }

    const mode = (req.query.mode as string | undefined) ?? undefined;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 10;
    await resolveAgent(agentId);

    const start = Date.now();
    const results = await memorySvc.search(q, {
      mode: mode as "query" | "search" | "vsearch" | undefined,
      limit,
    });
    const durationMs = Date.now() - start;

    res.json({ results, query: q, mode: mode ?? "search", durationMs });
  });

  // GET /api/agents/:agentId/memory/status
  router.get("/agents/:agentId/memory/status", async (req, res) => {
    const { agentId } = req.params;
    await resolveAgent(agentId);
    const status = await memorySvc.getStatus();
    res.json(status);
  });

  // POST /api/agents/:agentId/memory/reindex
  router.post("/agents/:agentId/memory/reindex", async (req, res) => {
    const { agentId } = req.params;
    const { cwd } = await resolveAgent(agentId);
    if (!cwd) {
      throw unprocessable("Agent does not have a configured working directory");
    }
    const result = await memorySvc.indexProject(cwd, "neurony");
    res.json({ filesIndexed: result.filesIndexed, durationMs: result.durationMs });
  });

  // GET /api/agents/:agentId/memory/files
  router.get("/agents/:agentId/memory/files", async (req, res) => {
    const { agentId } = req.params;
    const { cwd } = await resolveAgent(agentId);
    if (!cwd) {
      throw unprocessable("Agent does not have a configured working directory");
    }
    const projectDir = cwd;

    const files: Array<{ path: string; modifiedAt: string }> = [];

    async function walk(dir: string) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          // Skip hidden directories and node_modules
          if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
          await walk(fullPath);
        } else if (entry.isFile() && (entry.name.endsWith(".md") || entry.name.endsWith(".yaml"))) {
          const stat = await fs.stat(fullPath);
          files.push({
            path: path.relative(projectDir, fullPath),
            modifiedAt: stat.mtime.toISOString(),
          });
        }
      }
    }

    await walk(projectDir);
    res.json({ files });
  });

  // GET /api/agents/:agentId/memory/file?path=...
  router.get("/agents/:agentId/memory/file", async (req, res) => {
    const { agentId } = req.params;
    const { cwd } = await resolveAgent(agentId);
    if (!cwd) {
      throw unprocessable("Agent does not have a configured working directory");
    }

    const filePath = req.query.path as string | undefined;

    // Path traversal protection
    if (!filePath || filePath.includes("..") || path.isAbsolute(filePath)) {
      res.status(400).json({ error: "Invalid file path" });
      return;
    }

    const resolved = path.resolve(cwd, filePath);
    // Ensure resolved path is within cwd
    if (!resolved.startsWith(cwd + path.sep) && resolved !== cwd) {
      res.status(400).json({ error: "Invalid file path" });
      return;
    }

    try {
      const content = await fs.readFile(resolved, "utf-8");
      res.json({ path: filePath, content });
    } catch {
      throw notFound("File not found");
    }
  });

  // PUT /api/agents/:agentId/memory/file
  // Body: { path: string, content: string }
  router.put("/agents/:agentId/memory/file", async (req, res) => {
    const { agentId } = req.params;
    const { cwd } = await resolveAgent(agentId);
    if (!cwd) {
      throw unprocessable("Agent does not have a configured working directory");
    }

    const { path: filePath, content } = req.body as {
      path?: string;
      content?: string;
    };

    if (!filePath || typeof content !== "string") {
      res.status(400).json({ error: "Body must include 'path' (string) and 'content' (string)" });
      return;
    }

    // Path traversal protection (identical to GET)
    if (filePath.includes("..") || path.isAbsolute(filePath)) {
      res.status(400).json({ error: "Invalid file path" });
      return;
    }

    const resolved = path.resolve(cwd, filePath);
    if (!resolved.startsWith(cwd + path.sep) && resolved !== cwd) {
      res.status(400).json({ error: "Invalid file path" });
      return;
    }

    // Only allow .md, .yaml, .yml files
    const ext = path.extname(resolved).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      res.status(400).json({ error: "Only .md, .yaml, and .yml files can be edited" });
      return;
    }

    // Pre-edit snapshot: commit current state if file exists
    let fileExisted = false;
    try {
      await fs.access(resolved);
      fileExisted = true;
    } catch {
      // File doesn't exist yet — no snapshot needed
    }

    if (fileExisted) {
      await gitAutoCommit(cwd, filePath, `[paperclip] Pre-edit snapshot: ${filePath}`);
    }

    // Write the new content (ensure parent directory exists)
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, content, "utf-8");

    // Commit the change
    const gitCommit = await gitAutoCommit(
      cwd,
      filePath,
      `[paperclip] Updated ${filePath} via UI`,
    );

    res.json({
      path: filePath,
      saved: true,
      gitCommit: gitCommit ?? undefined,
      ...(gitCommit ? {} : { warning: "File saved but git history was not recorded" }),
    });
  });

  return router;
}
