# pi-http-server

Servidor HTTP/WebSocket em Fastify + TypeScript para expor uso do agente Pi com autenticação obrigatória por API key e isolamento por tenant.

## Funcionalidades

- Fastify v5 com organização em camadas (`routes`, `services`, `middleware`, `config`, `utils`)
- Middleware global de autenticação por API key
- API keys com hash SHA-256 em disco (nunca plaintext), prefixo e metadados
- **Isolamento multi-tenant**: cada sessão é vinculada ao `ownerApiKeyId` e só pode ser acessada pelo owner
- Rotas de sessões/mensagens com contrato REST completo
- Endpoint para abortar sessão e endpoint para encerrar sessão
- Sessão encerrada (`ended`) não aceita novas mensagens (HTTP e WS)
- WebSocket para streaming por sessão (também protegido por API key no handshake)
- CORS configurável por ambiente com hardening em produção
- Hardening básico: helmet, rate limit global, redaction de headers/query sensíveis nos logs, body limit
- Hardening WS: limite de conexões por API key/IP, idle timeout, heartbeat, max payload
- CLI local para criar/listar/revogar API keys
- Adapter Pi desacoplado com implementação `sdk` + fallback controlado
- Testes de regressão para autenticação, tenant isolation, encerramento de sessão, CORS e concorrência no key store

## Instalação

```bash
cd apps/pi-http-server
npm install
cp .env.example .env
```

## Gerenciamento de API keys (CLI)

```bash
# criar
npm run keys -- create --label "frontend-local"

# listar
npm run keys -- list

# revogar por prefix
npm run keys -- revoke --prefix pk_live_xxxxx
```

> **Atenção**: a key plaintext só aparece no comando `create`.

## Rodando servidor

```bash
npm run dev
# ou
npm run build && npm start
```

## Endpoints HTTP

### Público
- `GET /health`
- `GET /docs` e `GET /docs/json` (**somente em development**)

### Protegidos (x-api-key ou Authorization: Bearer)
- `GET /v1/sessions` (lista apenas sessões do owner)
- `POST /v1/sessions` (cria sessão com ownerApiKeyId)
- `GET /v1/sessions/:sessionId`
- `GET /v1/sessions/:sessionId/messages`
- `POST /v1/sessions/:sessionId/messages`
- `POST /v1/sessions/:sessionId/abort`
- `POST /v1/sessions/:sessionId/end`

### Exemplo cURL

```bash
API_KEY="pk_live_..."

curl -s http://localhost:3000/health

curl -s -X POST http://localhost:3000/v1/sessions \
  -H "x-api-key: $API_KEY" \
  -H "content-type: application/json" \
  -d '{"metadata":{"client":"curl"}}'

curl -s -X POST http://localhost:3000/v1/sessions/<SESSION_ID>/messages \
  -H "x-api-key: $API_KEY" \
  -H "content-type: application/json" \
  -d '{"role":"user","content":"Olá agente"}'
```

## WebSocket streaming

Endpoint:

```txt
ws://localhost:3000/v1/ws/sessions/:sessionId
```

Autenticação WS:
- Preferencial: `x-api-key` ou `Authorization: Bearer ...` no handshake
- Compatibilidade opcional por query: `?apiKey=...` **somente** se `ALLOW_WS_QUERY_API_KEY=true`

Mensagens cliente -> servidor:

```json
{"type":"message","payload":{"role":"user","content":"Explique X"}}
{"type":"abort","payload":{"reason":"cancel"}}
{"type":"ping"}
```

Eventos servidor -> cliente:

```json
{"type":"ready","sessionId":"..."}
{"type":"status","data":"streaming"}
{"type":"delta","data":"..."}
{"type":"done","data":"..."}
{"type":"error","error":{"code":"PROVIDER_RATE_LIMIT","message":"Provider rate limit exceeded. Try again shortly.","details":{"status":429}},"sessionId":"...","runId":"..."}
```

## Erros esperados (HTTP/WS)

HTTP (`POST /v1/sessions/:sessionId/messages`):
- `429 PROVIDER_RATE_LIMIT` — upstream throttling/quota
- `504 PROVIDER_TIMEOUT` — timeout no provider
- `502 PROVIDER_AUTH_ERROR` — falha de autenticação/configuração no provider (upstream)
- `503 PROVIDER_UNAVAILABLE` — indisponibilidade temporária do provider
- `400 PROVIDER_BAD_REQUEST` — payload rejeitado pelo provider
- `500 PROVIDER_ERROR` — erro não classificado

WS (`/v1/ws/sessions/:sessionId`):
- erros sempre no formato padronizado:
  - `{ type: "error", error: { code, message, details? }, sessionId?, runId? }`
- erros de provider seguem os mesmos códigos normalizados quando aplicável.

## Swagger / OpenAPI

- Plugins: `@fastify/swagger` + `@fastify/swagger-ui`
- Habilitado **apenas** quando `NODE_ENV=development`
- URL recomendada da UI: `GET /docs` **ou** `GET /docs/` (ambas funcionam)
- Assets da UI servidos em: `GET /docs/static/*`
- Compatibilidade extra: foi adicionado fallback explícito para servir assets estáticos críticos do Swagger UI quando necessário (evita tela branca por 404)
- Especificação:
  - `GET /docs/json` (OpenAPI JSON)
- Base URL do Try it out:
  - por padrão usa `servers: [{ url: "/" }]` (relativa/origin atual, robusta para proxy)
  - override opcional via `DOCS_SERVER_URL` (ex.: `https://dev.api.example.com/base`)
  - **não** use `0.0.0.0` aqui
- `HOST` vs URL pública:
  - `HOST` define endereço de bind do servidor (ex.: `0.0.0.0`) e não deve ser usado como URL pública no Swagger
  - `DOCS_SERVER_URL` define URL pública para o Try it out
- Reverse proxy/subpath:
  - use `DOCS_INDEX_PREFIX` (ex.: `/internal/pi-http`) para gerar links corretos no HTML da UI
- Em produção, essas rotas não são registradas e respondem `404`

## Segurança / Hardening

- HTTP não aceita API key por query string
- Redaction de `authorization`, `x-api-key` e `apiKey` de query em logs
- CORS em produção não permite `*` (startup falha)
- WS com limites de conexão por API key e IP
- WS com `maxPayload`, idle timeout e heartbeat
- API key store com serialização de operações + escrita atômica (`tmp + rename`)

## Adapter Pi (SDK + fallback)

- `PI_ADAPTER_MODE=mock` usa adapter em memória para desenvolvimento seguro.
- `PI_ADAPTER_MODE=sdk` tenta usar `@mariozechner/pi-coding-agent`.
- Se inicialização SDK falhar:
  - **production**: fail-fast (não sobe)
  - **dev/test**: fallback controlado para `mock`

## Qualidade

```bash
npm run typecheck
npm test
npm run build
```
