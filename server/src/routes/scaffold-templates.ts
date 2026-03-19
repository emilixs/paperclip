import { Router, type Request } from "express";
import { forbidden, notFound } from "../errors.js";
import {
  listScaffoldTemplates,
  loadScaffoldTemplate,
  saveScaffoldTemplate,
  deleteScaffoldTemplate,
} from "../services/memory.js";

const VALID_TEMPLATE_NAMES = new Set([
  "AGENTS.md",
  "SOUL.md",
  "HEARTBEAT.md",
  "TOOLS.md",
  "MEMORY.md",
]);

function assertCanManageTemplates(req: Request) {
  if (req.actor.type !== "board") {
    throw forbidden("Board access required");
  }
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return;
  }
  throw forbidden("Instance admin access required");
}

export function scaffoldTemplateRoutes() {
  const router = Router();

  // GET /api/scaffold-templates — list all templates with content
  router.get("/scaffold-templates", async (req, res) => {
    assertCanManageTemplates(req);
    const templates = await listScaffoldTemplates();
    res.json({ templates });
  });

  // GET /api/scaffold-templates/:name — get one template
  router.get("/scaffold-templates/:name", async (req, res) => {
    assertCanManageTemplates(req);
    const { name } = req.params;
    if (!VALID_TEMPLATE_NAMES.has(name)) {
      throw notFound(`Unknown template: ${name}`);
    }
    // Load with empty fallback to detect custom vs default
    const fallback = "__DEFAULT__";
    const content = await loadScaffoldTemplate(name, fallback);
    const hasCustom = content !== fallback;
    // If no custom, re-load via listScaffoldTemplates to get the actual default
    if (!hasCustom) {
      const all = await listScaffoldTemplates();
      const match = all.find((t) => t.name === name);
      res.json({ name, hasCustom: false, content: match?.content ?? "" });
      return;
    }
    res.json({ name, hasCustom: true, content });
  });

  // PUT /api/scaffold-templates/:name — save custom template
  router.put("/scaffold-templates/:name", async (req, res) => {
    assertCanManageTemplates(req);
    const { name } = req.params;
    if (!VALID_TEMPLATE_NAMES.has(name)) {
      throw notFound(`Unknown template: ${name}`);
    }
    const { content } = req.body as { content?: string };
    if (typeof content !== "string") {
      res.status(400).json({ error: "Body must include 'content' (string)" });
      return;
    }
    await saveScaffoldTemplate(name, content);
    res.json({ name, hasCustom: true, saved: true });
  });

  // DELETE /api/scaffold-templates/:name — reset to default
  router.delete("/scaffold-templates/:name", async (req, res) => {
    assertCanManageTemplates(req);
    const { name } = req.params;
    if (!VALID_TEMPLATE_NAMES.has(name)) {
      throw notFound(`Unknown template: ${name}`);
    }
    await deleteScaffoldTemplate(name);
    // Return the default content
    const all = await listScaffoldTemplates();
    const match = all.find((t) => t.name === name);
    res.json({ name, hasCustom: false, content: match?.content ?? "" });
  });

  return router;
}
