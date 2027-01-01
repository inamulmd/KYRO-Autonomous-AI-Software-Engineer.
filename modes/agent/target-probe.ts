import path from "node:path";

// Keep the original errors for unscoped tools and recognize them in saved reports.
export const missingPrefixes = {
  read_file: "File not found: ",
  list_files: "list_files: not found: ",
  search_files: "search_files: root not found: ",
  analyze_codebase: "analyze_codebase: not found: ",
} as const;

export function plannedProbe(tool: keyof typeof missingPrefixes, rel: string, files: readonly string[]) {
  const raw = rel.split(path.sep).join("/");
  if (path.isAbsolute(rel) || raw.split("/").includes("..")) return false;
  const key = path.posix.normalize(raw).replace(/\/$/, "");
  if (!key || key === ".") return false;
  return files.some(file => tool === "read_file" ? file === key : file.startsWith(key + "/"));
}

export function failedPlannedProbe(error: string, files: readonly string[]) {
  return (Object.keys(missingPrefixes) as (keyof typeof missingPrefixes)[]).some(tool => {
    const prefix = missingPrefixes[tool];
    return error.startsWith(prefix) && plannedProbe(tool, error.slice(prefix.length), files);
  });
}
