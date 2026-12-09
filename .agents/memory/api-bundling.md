---
name: API server bundling with AI SDK
description: Why zod is external in the api-server esbuild config
---
zod must be listed in `external` in artifacts/api-server/build.mjs and be a direct dependency of api-server.

**Why:** The AI SDK imports `zod/v4` and `zod/v4/mini` while generated api-zod imports `zod`. esbuild's bundled ESM init order then evaluates schemas before zod classes exist: "TypeError: Class2 is not a constructor" at startup. Typecheck does not catch it.

**How to apply:** If the API crashes at boot with that error after adding a package that uses zod subpaths, check the externals list first.

## AI output vs. API response schemas
Values the AI writes into typed maps (e.g. table `options`, a string→string map) can arrive as numbers/booleans. Response Zod parsing then 500s the whole diagram GET. Coerce on write and on serialize (`stringOptions`).
**Why:** the published app broke on `scdType: 2` from an architect chat reply.
