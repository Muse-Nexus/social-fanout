import { Router } from "express";
import type { ProviderRegistry } from "../providers/types.js";
import {
  resolveProviderReadiness,
  type ProviderReadinessNoteOverrides,
  type ProviderReadinessOverrides,
} from "../providers/readiness.js";
import { legacySupportsSchedule } from "../providers/publishing-capabilities.js";

export type ProvidersRouterOptions = {
  readinessOverrides?: ProviderReadinessOverrides;
  readinessNotes?: ProviderReadinessNoteOverrides;
};

export function createProvidersRouter(
  registry: ProviderRegistry,
  options: ProvidersRouterOptions = {},
): Router {
  const router = Router();

  router.get("/v1/providers", (_request, response) => {
    response.json({
      ok: true,
      providers: registry.list().map((d) => ({
        id: d.id,
        name: d.name,
        kind: d.kind,
        configured: d.configured,
        capabilities: { ...d.capabilities, supportsSchedule: legacySupportsSchedule(d.capabilities) },
        readiness: resolveProviderReadiness(d, {
          overrides: options.readinessOverrides,
          notes: options.readinessNotes,
        }),
      })),
    });
  });

  return router;
}
