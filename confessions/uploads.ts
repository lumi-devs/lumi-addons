import { safeFetchImage } from "@lumi/module-kit";
import {
  AttachmentBuilder,
  type Message,
  type ModalSubmitInteraction,
} from "discord.js";

export interface UploadedImage {
  url: string;
  contentType: string | null;
  size: number;
}

const MaxImageBytes = 10 * 1024 * 1024;

export function stableCdnUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (!/(^|\.)discordapp\.(com|net)$/i.test(parsed.hostname)) return raw;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return raw;
  }
}

interface ComponentNode {
  readonly type?: number;
  readonly items?: ReadonlyArray<{ readonly media?: { readonly url?: string } }>;
  readonly components?: readonly ComponentNode[];
}

function findGalleryUrl(nodes: readonly ComponentNode[]): string | null {
  for (const node of nodes) {
    const url = node.type === 12 ? node.items?.[0]?.media?.url : undefined;
    if (url) return url;
    if (node.components) {
      const nested = findGalleryUrl(node.components);
      if (nested) return nested;
    }
  }
  return null;
}

export function messageImageUrl(message: Message): string | null {
  const attached = message.attachments.first()?.url;
  if (attached) return attached;
  return findGalleryUrl(message.components as readonly ComponentNode[]);
}

export function readUploadedImage(
  interaction: ModalSubmitInteraction,
  customId: string,
): UploadedImage | null {
  const files = interaction.fields.getUploadedFiles(customId, false);
  const file = files?.first();
  if (!file) return null;
  return {
    url: file.url,
    contentType: file.contentType,
    size: file.size,
  };
}

function imageExtension(contentType: string | null): string {
  const subtype = contentType?.split("/")[1]?.toLowerCase();
  if (subtype === "jpeg") return "jpg";
  if (subtype === "png" || subtype === "gif" || subtype === "webp") {
    return subtype;
  }
  return "png";
}

export async function attachmentFromUpload(
  image: UploadedImage,
): Promise<AttachmentBuilder | null> {
  if (image.size > MaxImageBytes) return null;
  try {
    const { buffer, contentType } = await safeFetchImage(image.url, {
      maxBytes: MaxImageBytes,
      timeoutMs: 15_000,
    });
    if (buffer.byteLength === 0 || buffer.byteLength > MaxImageBytes) {
      return null;
    }
    return new AttachmentBuilder(buffer, {
      name: `image.${imageExtension(contentType || image.contentType)}`,
    });
  } catch {
    return null;
  }
}
