# xAI: publish each model's facts in its /v1/models listing

- Upstream spec: xAI API OpenAPI at https://docs.x.ai/openapi.json
  (`GET /v1/models` with pricing; `/v1/language-models` adds modalities);
  examples `xai-org/xai-cookbook`, SDK `xai-org/xai-sdk-python`.
- Deliverables: `client/check.ts` (reference client, bun/node) and `server/`
  (a listing item whose `describedby` carries a model-layer facts document in
  the published shape, contract H4; fixture limits are illustrative).
- Integration point (host side): the `/v1/models` response builder — one
  descriptor per item from the route's own facts (H1-H5); client precedence
  is C4.
- Verification: `bun client/check.ts server/listing.json grok-4` prints
  `{"model":"grok-4","layer":"model","context":131072,"output":8192}` with
  digest and size verified.
