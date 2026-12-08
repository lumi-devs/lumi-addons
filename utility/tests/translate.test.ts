import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ModuleServices } from "@lumi/module-kit";
import {
  parseGtxResponse,
  resolveLanguage,
  translateText,
  translationCacheKey,
} from "../commands/translate.js";

describe("resolveLanguage", () => {
  test("resolves codes and names", () => {
    expect(resolveLanguage("Spanish")).toBe("es");
    expect(resolveLanguage("ja")).toBe("ja");
    expect(resolveLanguage("pt-BR")).toBe("pt-br");
    expect(resolveLanguage("Brazilian Portuguese")).toBe("pt-BR");
  });

  test("rejects unknown values", () => {
    expect(resolveLanguage("klingon")).toBeNull();
    expect(resolveLanguage("")).toBeNull();
    expect(resolveLanguage(null)).toBeNull();
  });
});

describe("parseGtxResponse", () => {
  test("joins translated segments and reads the source", () => {
    expect(
      parseGtxResponse([
        [
          ["Hello ", "Hola "],
          ["world", "mundo"],
        ],
        null,
        "en",
      ]),
    ).toEqual({ text: "Hello world", source: "en" });
  });

  test("handles malformed responses", () => {
    expect(parseGtxResponse(null)).toBeNull();
    expect(parseGtxResponse([])).toBeNull();
    expect(parseGtxResponse([[["   "]], null, "en"])).toBeNull();
  });
});

describe("translateText caching", () => {
  test("keys cache entries by translate:sha256(target + ':' + text)", () => {
    const expected = `translate:${createHash("sha256").update("es:Hello world").digest("hex")}`;
    expect(translationCacheKey("es", "Hello world")).toBe(expected);
  });

  test("caches successful translations in services.cache and deduplicates repeated calls", async () => {
    const store = new Map<string, { value: unknown; ttlMs: number }>();
    const cache = {
      async getOrLoad<V>(
        key: string,
        ttlMs: number,
        loader: () => Promise<V | null>,
      ) {
        const hit = store.get(key);
        if (hit) return hit.value as V;
        const loaded = await loader();
        if (loaded !== null && loaded !== undefined) {
          store.set(key, { value: loaded, ttlMs });
        }
        return loaded;
      },
      async set(key: string, value: unknown, ttlMs: number) {
        store.set(key, { value, ttlMs });
      },
    } as unknown as NonNullable<ModuleServices["cache"]>;

    let upstreamCalls = 0;
    const fetcher = async () => {
      upstreamCalls += 1;
      return { ok: true as const, value: { text: "Hola", source: "en" } };
    };

    const first = await translateText("Hello", "es", cache, fetcher);
    const second = await translateText("Hello", "es", cache, fetcher);

    expect(first).toEqual({ ok: true, value: { text: "Hola", source: "en" } });
    expect(second).toEqual({ ok: true, value: { text: "Hola", source: "en" } });
    expect(upstreamCalls).toBe(1);
    expect(store.get(translationCacheKey("es", "Hello"))?.ttlMs).toBe(10 * 60_000);
  });

  test("does not cache upstream failures", async () => {
    const store = new Map<string, unknown>();
    const cache = {
      async getOrLoad<V>(
        key: string,
        ttlMs: number,
        loader: () => Promise<V | null>,
      ) {
        const hit = store.get(key) as { value: V; ttlMs: number } | undefined;
        if (hit) return hit.value;
        const loaded = await loader();
        if (loaded !== null && loaded !== undefined) {
          store.set(key, { value: loaded, ttlMs });
        }
        return loaded;
      },
      async set(key: string, value: unknown, ttlMs: number) {
        store.set(key, { value, ttlMs });
      },
    } as unknown as NonNullable<ModuleServices["cache"]>;

    let upstreamCalls = 0;
    const fetcher = async () => {
      upstreamCalls += 1;
      if (upstreamCalls === 1) {
        return {
          ok: false as const,
          error: "The translation service returned HTTP 429.",
        };
      }
      return { ok: true as const, value: { text: "Hola", source: "en" } };
    };

    const first = await translateText("Hello", "es", cache, fetcher);
    const second = await translateText("Hello", "es", cache, fetcher);

    expect(first).toEqual({
      ok: false,
      error: "The translation service returned HTTP 429.",
    });
    expect(second).toEqual({ ok: true, value: { text: "Hola", source: "en" } });
    expect(upstreamCalls).toBe(2);
  });
});
