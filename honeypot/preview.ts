import { ContentPreviewLength } from "./constants.js";

export function previewContent(
  raw: string,
  limit = ContentPreviewLength,
): string {
  const flat = raw
    .replace(/\s+/g, " ")
    .replace(/[`*_~|\\]/g, "")
    .trim();
  if (flat.length === 0) return "*No text content*";
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}
