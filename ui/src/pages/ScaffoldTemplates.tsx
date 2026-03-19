import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileCode2, RotateCcw, Save } from "lucide-react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { scaffoldTemplatesApi, type ScaffoldTemplate } from "../api/scaffoldTemplates";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { queryKeys } from "../lib/queryKeys";

const TEMPLATE_NAMES = ["AGENTS.md", "SOUL.md", "HEARTBEAT.md", "TOOLS.md", "MEMORY.md"] as const;

const AVAILABLE_VARIABLES = [
  "{{agentName}}",
  "{{agentRole}}",
  "{{roleLabel}}",
  "{{agentTitle}}",
  "{{capabilities}}",
];

export function ScaffoldTemplates() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<string>(TEMPLATE_NAMES[0]);
  const [editedContent, setEditedContent] = useState<Record<string, string>>({});
  const [saveStatus, setSaveStatus] = useState<string | null>(null);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Instance Settings" },
      { label: "Scaffold Templates" },
    ]);
  }, [setBreadcrumbs]);

  const templatesQuery = useQuery({
    queryKey: queryKeys.instance.scaffoldTemplates,
    queryFn: () => scaffoldTemplatesApi.list(),
  });

  const saveMutation = useMutation({
    mutationFn: async ({ name, content }: { name: string; content: string }) => {
      return scaffoldTemplatesApi.save(name, content);
    },
    onSuccess: async (_data, variables) => {
      setSaveStatus(`Saved ${variables.name}`);
      // Clear local edit for this template
      setEditedContent((prev) => {
        const next = { ...prev };
        delete next[variables.name];
        return next;
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.instance.scaffoldTemplates });
      setTimeout(() => setSaveStatus(null), 2000);
    },
    onError: (error) => {
      setSaveStatus(error instanceof Error ? error.message : "Save failed");
    },
  });

  const resetMutation = useMutation({
    mutationFn: async (name: string) => {
      return scaffoldTemplatesApi.reset(name);
    },
    onSuccess: async (_data, name) => {
      setSaveStatus(`Reset ${name} to default`);
      setEditedContent((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.instance.scaffoldTemplates });
      setTimeout(() => setSaveStatus(null), 2000);
    },
    onError: (error) => {
      setSaveStatus(error instanceof Error ? error.message : "Reset failed");
    },
  });

  const templates: ScaffoldTemplate[] = templatesQuery.data ?? [];
  const activeTemplate = templates.find((t) => t.name === activeTab);
  const displayContent = editedContent[activeTab] ?? activeTemplate?.content ?? "";
  const hasLocalEdits = activeTab in editedContent;

  function handleSave() {
    if (!activeTab) return;
    saveMutation.mutate({ name: activeTab, content: displayContent });
  }

  function handleReset() {
    if (!activeTab) return;
    if (!window.confirm(`Reset "${activeTab}" to its default template? Your custom version will be deleted.`)) {
      return;
    }
    resetMutation.mutate(activeTab);
  }

  if (templatesQuery.isLoading) {
    return <div className="text-sm text-muted-foreground">Loading scaffold templates...</div>;
  }

  if (templatesQuery.error) {
    return (
      <div className="text-sm text-destructive">
        {templatesQuery.error instanceof Error
          ? templatesQuery.error.message
          : "Failed to load scaffold templates."}
      </div>
    );
  }

  return (
    <div className="max-w-5xl space-y-6">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <FileCode2 className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Scaffold Templates</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          Customize the default files created when a new agent is scaffolded.
          Templates support variable placeholders that are replaced at creation time.
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {TEMPLATE_NAMES.map((name) => {
          const tmpl = templates.find((t) => t.name === name);
          const isActive = activeTab === name;
          return (
            <button
              key={name}
              onClick={() => setActiveTab(name)}
              className={[
                "inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors",
                isActive
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
              ].join(" ")}
            >
              {name}
              {tmpl?.hasCustom && (
                <Badge variant="outline" className="ml-1 text-[10px] px-1 py-0">
                  Custom
                </Badge>
              )}
            </button>
          );
        })}
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">{activeTab}</span>
            {activeTemplate?.hasCustom ? (
              <Badge variant="default" className="text-[10px] px-1.5 py-0">Custom</Badge>
            ) : (
              <Badge variant="outline" className="text-[10px] px-1.5 py-0">Default</Badge>
            )}
            {hasLocalEdits && (
              <Badge variant="secondary" className="text-[10px] px-1.5 py-0">Unsaved changes</Badge>
            )}
          </div>
          <div className="flex items-center gap-2">
            {activeTemplate?.hasCustom && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={resetMutation.isPending}
                onClick={handleReset}
              >
                <RotateCcw className="mr-1 h-3 w-3" />
                Reset to Default
              </Button>
            )}
            <Button
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={saveMutation.isPending || !hasLocalEdits}
              onClick={handleSave}
            >
              <Save className="mr-1 h-3 w-3" />
              {saveMutation.isPending ? "Saving..." : "Save"}
            </Button>
          </div>
        </div>

        <Textarea
          className="min-h-[400px] font-mono text-xs leading-relaxed"
          value={displayContent}
          onChange={(e) =>
            setEditedContent((prev) => ({ ...prev, [activeTab]: e.target.value }))
          }
        />
      </div>

      {saveStatus && (
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {saveStatus}
        </div>
      )}

      <div className="rounded-md border border-border bg-muted/30 px-3 py-3 space-y-1.5">
        <p className="text-xs font-medium text-foreground">Available Variables</p>
        <p className="text-xs text-muted-foreground">
          These placeholders are replaced with actual values when a new agent is created:
        </p>
        <div className="flex flex-wrap gap-1.5">
          {AVAILABLE_VARIABLES.map((v) => (
            <code
              key={v}
              className="rounded bg-background border border-border px-1.5 py-0.5 text-[11px] font-mono"
            >
              {v}
            </code>
          ))}
        </div>
      </div>
    </div>
  );
}
