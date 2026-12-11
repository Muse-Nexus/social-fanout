import { Router, Request, Response } from "express";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePublicDir(): string {
  // Works in dev (tsx, src/routes) and built (dist/src/routes) layouts.
  const candidates = [
    path.resolve(process.cwd(), "public"),
    path.resolve(__dirname, "../../../public"),
    path.resolve(__dirname, "../../public"),
    path.resolve(__dirname, "../public"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

const publicDir = resolvePublicDir();

export function createLegalRouter(): Router {
  const router = Router();

  const publicPages: Array<{
    route: string;
    file: string;
    errorMessage: string;
  }> = [
    {
      route: "/privacy",
      file: "privacy.html",
      errorMessage: "Could not load privacy policy.",
    },
    {
      route: "/terms",
      file: "terms.html",
      errorMessage: "Could not load terms of service.",
    },
    {
      route: "/status",
      file: "status.html",
      errorMessage: "Could not load service status.",
    },
    {
      route: "/security",
      file: "security.html",
      errorMessage: "Could not load security information.",
    },
    {
      route: "/changelog",
      file: "changelog.html",
      errorMessage: "Could not load product changelog.",
    },
  ];

  for (const page of publicPages) {
    router.get(page.route, (_req: Request, res: Response) => {
      res.sendFile(
        path.join(publicDir, page.file),
        { dotfiles: "allow" },
        (err) => {
          if (err) res.status(500).send(page.errorMessage);
        },
      );
    });
  }

  router.get("/.well-known/security.txt", (_req: Request, res: Response) => {
    res.type("text/plain");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.sendFile(
      path.join(publicDir, ".well-known", "security.txt"),
      { dotfiles: "allow" },
      (err) => {
        if (err) res.status(500).send("Could not load security contact.");
      },
    );
  });

  return router;
}
