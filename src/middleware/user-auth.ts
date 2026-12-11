import type { NextFunction, Request, Response } from "express";
import { createClient } from "@supabase/supabase-js";
import type { AppEnv } from "../lib/env.js";

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      userEmail?: string;
      supabaseClient?: ReturnType<typeof createClient>;
    }
  }
}

type SupabaseAuthOptions = {
  env: AppEnv;
  /** Path patterns where auth is optional — valid JWT attaches user, missing JWT still passes */
  optionalPaths?: RegExp[];
};

export function createSupabaseUserAuth(options: SupabaseAuthOptions) {
  const optionalPaths = options.optionalPaths ?? [];
  const { supabaseUrl, supabaseServiceRoleKey } = options.env;

  if (!supabaseUrl || !supabaseServiceRoleKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for user auth.");
  }

  const serviceRoleClient = createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: { persistSession: false },
  });

  return async function supabaseUserAuth(
    request: Request,
    response: Response,
    next: NextFunction,
  ): Promise<void> {
    const authHeader = request.header("authorization") ?? "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";

    const isOptional = optionalPaths.some((re) => re.test(request.path));

    try {
      if (bearerToken) {
        const { data: { user }, error } = await serviceRoleClient.auth.getUser(bearerToken);

        if (!error && user) {
          request.userId = user.id;
          request.userEmail = user.email;
          request.supabaseClient = createClient(supabaseUrl, bearerToken, {
            auth: { persistSession: false },
          });
          next();
          return;
        }
      }

      if (isOptional) {
        next();
        return;
      }

      response.status(401).json({
        ok: false,
        error: {
          code: "unauthorized",
          message: "A valid user session is required.",
        },
      });
    } catch (error) {
      next(error);
    }
  };
}