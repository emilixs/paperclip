import { api } from "./client";

export interface ScaffoldTemplate {
  name: string;
  hasCustom: boolean;
  content: string;
}

export const scaffoldTemplatesApi = {
  list: () =>
    api.get<{ templates: ScaffoldTemplate[] }>("/scaffold-templates").then((r) => r.templates),
  get: (name: string) =>
    api.get<ScaffoldTemplate>(`/scaffold-templates/${encodeURIComponent(name)}`),
  save: (name: string, content: string) =>
    api.put<{ name: string; hasCustom: boolean; saved: boolean }>(
      `/scaffold-templates/${encodeURIComponent(name)}`,
      { content },
    ),
  reset: (name: string) =>
    api.delete<ScaffoldTemplate>(`/scaffold-templates/${encodeURIComponent(name)}`),
};
