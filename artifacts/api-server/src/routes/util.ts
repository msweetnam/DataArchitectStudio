import type { Request, Response } from "express";
type Schema<T> = {
  safeParse(
    x: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

export function intParam(req: Request, name: string): number | null {
  const raw = req.params[name];
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function strParam(req: Request, name: string): string {
  const raw = req.params[name];
  return String(Array.isArray(raw) ? raw[0] : raw);
}

export function fail(res: Response, status: number, error: string): void {
  res.status(status).json({ error });
}

/** Parse the request body; on failure sends 400 and returns null. */
export function body<T>(schema: Schema<T>, req: Request, res: Response): T | null {
  const r = schema.safeParse(req.body);
  if (!r.success) {
    fail(res, 400, r.error.issues.map((i) => `${i.path.map(String).join(".") || "body"}: ${i.message}`).join("; "));
    return null;
  }
  return r.data;
}
