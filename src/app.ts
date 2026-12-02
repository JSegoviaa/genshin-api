import { Hono, type Context, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  API_KEY_HEADER,
  generateApiKey,
  hashApiKey,
  isWellFormedApiKey,
  type ApiKeyStore,
} from "./core/api-keys";
import type { HumanVerifier } from "./core/turnstile";
import type { BaseItem, Ctx, Lookup, Ref, ResourceDef } from "./core/resource";
import { RESOURCE_NAMES, type ResourceName } from "./core/resource-names";
import { slugify } from "./core/slug";
import { Store, type Dataset } from "./core/store";
import { resources, withDerived } from "./modules";

export interface Env {
  IMAGES_BASE_URL: string;
  DB?: D1Database;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_DISABLED?: string;
}

type AppEnv = { Bindings: Env; Variables: { apiKeyHash: string } };

export interface AppOptions {
  apiKeys?: (env: Env) => ApiKeyStore;
  humanVerifier?: (env: Env) => HumanVerifier | null;
}

export const API_PREFIX = "/api/v1";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CACHE = "private, max-age=3600";
const VERIFIED_KEY_TTL_MS = 60_000;
const VERIFIED_KEY_MAX = 1000;

const newKeyBody = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  turnstileToken: z.string().min(1).max(2048).optional(),
});

const badRequest = (message: string) => new HTTPException(400, { message });
const notFound = (message: string) => new HTTPException(404, { message });
const unauthorized = (message: string) =>
  new HTTPException(401, { message });
const forbidden = (message: string) => new HTTPException(403, { message });


export function createApp(data: Partial<Dataset>, options: AppOptions = {}) {
  const store = new Store(withDerived(data));
  const app = new Hono<AppEnv>();
  const lookup: Lookup = { all: (resource) => store.all(resource) as never };

  function makeCtx(c: Context<AppEnv>): Ctx {
    const origin = new URL(c.req.url).origin;
    const imagesBase = (c.env?.IMAGES_BASE_URL ?? "").replace(/\/+$/, "");
    const url = (resource: ResourceName, slug: string) =>
      `${origin}${API_PREFIX}/${resource}/${slug}`;
    const image = (path: string | undefined) =>
      path ? `${imagesBase}/${path}` : null;
    const toRef = (resource: ResourceName, item: BaseItem): Ref => {
      const ref: Ref = {
        id: item.id,
        slug: item.slug,
        name: item.name,
        url: url(resource, item.slug),
      };
      if (item.images && "icon" in item.images)
        ref.icon = image(item.images.icon);
      return ref;
    };
    return {
      ...lookup,
      url,
      image,
      images: (imgs) =>
        Object.fromEntries(Object.entries(imgs).map(([k, v]) => [k, image(v)])),
      ref: (resource, slug) => {
        const item = slug ? store.bySlug(resource, slug) : undefined;
        return item ? toRef(resource, item) : null;
      },
      refById: (resource, id) => {
        const item = id !== null ? store.byId(resource, id) : undefined;
        return item ? toRef(resource, item) : null;
      },
      refByName: (resource, name) => {
        const item = name ? store.bySlug(resource, slugify(name)) : undefined;
        return item ? toRef(resource, item) : null;
      },
      refs: (resource, slugs) =>
        slugs
          .map((s) => store.bySlug(resource, s))
          .filter((i): i is BaseItem => !!i)
          .map((i) => toRef(resource, i)),
      related: (resource, predicate) =>
        store
          .all(resource)
          .filter((i) => predicate(i as never))
          .map((i) => toRef(resource, i)),
    };
  }

  function applyFilters(
    def: ResourceDef,
    query: Record<string, string>,
    extraAllowed: string[],
  ): BaseItem[] {
    const allowed = new Set([
      "name",
      ...Object.keys(def.filters),
      ...extraAllowed,
    ]);
    const unknown = Object.keys(query).filter((k) => !allowed.has(k));
    if (unknown.length) {
      throw badRequest(
        `Invalid query parameter(s): ${unknown.join(", ")}. Allowed: ${[...allowed].join(", ")}`,
      );
    }

    let items = store.all(def.name);
    if (query.name) {
      const needle = slugify(query.name);
      items = items.filter((i) => i.slug.includes(needle));
    }
    for (const [key, filter] of Object.entries(def.filters)) {
      if (query[key] === undefined) continue;
      const wanted = new Set(
        query[key]
          .split(",")
          .map((v) => slugify(v))
          .filter(Boolean),
      );
      items = items.filter((item) => {
        const raw = filter.get(item, lookup);
        const values = Array.isArray(raw) ? raw : [raw];
        return values.some((v) => v !== null && wanted.has(slugify(String(v))));
      });
    }
    return items;
  }

  function parseIntParam(
    value: string | undefined,
    name: string,
    fallback: number,
    min: number,
    max: number,
  ) {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw badRequest(
        `"${name}" must be an integer between ${min} and ${max}`,
      );
    }
    return n;
  }

  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "HEAD", "POST", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", API_KEY_HEADER],
    }),
  );

  const { apiKeys, humanVerifier } = options;
  if (apiKeys) {
    const keysPath = `${API_PREFIX}/keys`;
    const verified = new Map<string, number>();

    const isVerified = (hash: string) => {
      const expires = verified.get(hash);
      if (expires === undefined) return false;
      if (expires > Date.now()) return true;
      verified.delete(hash);
      return false;
    };

    const remember = (hash: string) => {
      if (verified.size >= VERIFIED_KEY_MAX) verified.clear();
      verified.set(hash, Date.now() + VERIFIED_KEY_TTL_MS);
    };

    const requireApiKey: MiddlewareHandler<AppEnv> = async (c, next) => {
      if (c.req.method === "POST" && c.req.path === keysPath) return next();
      const key = c.req.header(API_KEY_HEADER)?.trim();
      if (!key)
        throw unauthorized(
          `Missing API key. Send it in the ${API_KEY_HEADER} header`,
        );
      if (!isWellFormedApiKey(key))
        throw unauthorized("Invalid or revoked API key");
      const hash = await hashApiKey(key);
      if (!isVerified(hash)) {
        if (!(await apiKeys(c.env).isActive(hash)))
          throw unauthorized("Invalid or revoked API key");
        remember(hash);
      }
      c.set("apiKeyHash", hash);
      await next();
    };

    app.use(API_PREFIX, requireApiKey);
    app.use(`${API_PREFIX}/*`, requireApiKey);

    app.post(keysPath, async (c) => {
      const text = await c.req.text();
      let json: unknown = {};
      if (text.trim()) {
        try {
          json = JSON.parse(text);
        } catch {
          throw badRequest("Body must be valid JSON");
        }
      }
      const parsed = newKeyBody.safeParse(json);
      if (!parsed.success)
        throw badRequest(
          '"name" must be a string between 1 and 100 characters and "turnstileToken" a non-empty string',
        );
      const verifier = humanVerifier?.(c.env);
      if (verifier) {
        const token = parsed.data.turnstileToken;
        if (!token)
          throw forbidden(
            'Human verification required. Generate keys from the documentation site',
          );
        const ip = c.req.header("CF-Connecting-IP") ?? null;
        if (!(await verifier.verify(token, ip)))
          throw forbidden("Human verification failed. Please try again");
      }
      const { key, prefix } = generateApiKey();
      const createdAt = new Date().toISOString();
      const name = parsed.data.name ?? null;
      await apiKeys(c.env).create({
        hash: await hashApiKey(key),
        prefix,
        name,
        createdAt,
      });
      c.header("Cache-Control", "no-store");
      return c.json({ key, prefix, name, createdAt }, 201);
    });

    app.delete(keysPath, async (c) => {
      const hash = c.get("apiKeyHash");
      const revokedAt = new Date().toISOString();
      verified.delete(hash);
      if (!(await apiKeys(c.env).revoke(hash, revokedAt)))
        throw unauthorized("Invalid or revoked API key");
      c.header("Cache-Control", "no-store");
      return c.json({ revoked: true, revokedAt });
    });
  }

  app.get("/", (c) => c.redirect(API_PREFIX));

  app.get(API_PREFIX, (c) => {
    const origin = new URL(c.req.url).origin;
    c.header("Cache-Control", CACHE);
    return c.json(
      Object.fromEntries(
        RESOURCE_NAMES.map((n) => [n, `${origin}${API_PREFIX}/${n}`]),
      ),
    );
  });

  for (const name of RESOURCE_NAMES) {
    const def = resources[name];
    const base = `${API_PREFIX}/${name}`;
    const sorts: Record<string, (i: BaseItem) => string | number> = {
      id: (i) => i.id,
      name: (i) => i.name,
      ...def.sorts,
    };

    app.get(base, (c) => {
      const query = c.req.query();
      const limit = parseIntParam(
        query.limit,
        "limit",
        DEFAULT_LIMIT,
        1,
        MAX_LIMIT,
      );
      const offset = parseIntParam(
        query.offset,
        "offset",
        0,
        0,
        Number.MAX_SAFE_INTEGER,
      );
      const sortParam = query.sort ?? "id";
      const desc = sortParam.startsWith("-");
      const sortKey = desc ? sortParam.slice(1) : sortParam;
      const sortBy = sorts[sortKey];
      if (!sortBy)
        throw badRequest(
          `"sort" must be one of: ${Object.keys(sorts).join(", ")} (prefix with "-" for descending)`,
        );

      const items = [
        ...applyFilters(def, query, ["limit", "offset", "sort"]),
      ].sort((a, b) => {
        const va = sortBy(a);
        const vb = sortBy(b);
        const cmp = va < vb ? -1 : va > vb ? 1 : a.id - b.id;
        return desc ? -cmp : cmp;
      });

      const ctx = makeCtx(c);
      const pageUrl = (newOffset: number) => {
        const u = new URL(c.req.url);
        u.searchParams.set("limit", String(limit));
        u.searchParams.set("offset", String(newOffset));
        return u.toString();
      };

      c.header("Cache-Control", CACHE);
      return c.json({
        count: items.length,
        next: offset + limit < items.length ? pageUrl(offset + limit) : null,
        previous: offset > 0 ? pageUrl(Math.max(0, offset - limit)) : null,
        results: items
          .slice(offset, offset + limit)
          .map((i) => def.summary(i, ctx)),
      });
    });

    app.get(`${base}/random`, (c) => {
      const items = applyFilters(def, c.req.query(), []);
      if (!items.length) throw notFound(`No ${name} match the given filters`);
      const item = items[Math.floor(Math.random() * items.length)];
      c.header("Cache-Control", "no-store");
      return c.json(def.detail(item, makeCtx(c)));
    });

    app.get(`${base}/:idOrName`, (c) => {
      const param = c.req.param("idOrName");
      const item = /^\d+$/.test(param)
        ? store.byId(name, Number(param))
        : store.bySlug(name, slugify(param));
      if (!item) throw notFound(`${name}/${param} not found`);
      c.header("Cache-Control", CACHE);
      return c.json(def.detail(item, makeCtx(c)));
    });
  }

  app.notFound((c) =>
    c.json(
      { error: { status: 404, message: `Route not found: ${c.req.path}` } },
      404,
    ),
  );

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json(
        { error: { status: err.status, message: err.message } },
        err.status,
      );
    }
    console.error(err);
    return c.json(
      { error: { status: 500, message: "Internal server error" } },
      500,
    );
  });

  return app;
}
