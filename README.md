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

## Configuração de ambiente importante

- `SESSION_PERSISTENCE_BACKEND=local`
- `SESSIONS_DATA_DIR=./data/sessions`
- `THINKING_ENABLED=true` (default)
- `TOOL_CALL_ENABLED=true` (default)

Arquivos persistidos no backend local:

- `index.json` com metadados de sessões
- `<sessionId>.json` com sessão + mensagens
- `.lock` para exclusão mútua entre processos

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
{"type":"thinking_start","data":"0"}
{"type":"thinking_delta","data":"..."}
{"type":"thinking_end","data":"0"}
{"type":"toolcall_start","data":"{\"contentIndex\":1,\"id\":\"tc-1\",\"name\":\"search_docs\"}"}
{"type":"toolcall_delta","data":"{\"query\":\"pi-ai\""}
{"type":"toolcall_end","data":"{\"contentIndex\":1,\"id\":\"tc-1\",\"name\":\"search_docs\",\"arguments\":{\"query\":\"pi-ai\"}}"}
{"type":"done","data":"..."}
{"type":"error","error":{"code":"PROVIDER_RATE_LIMIT","message":"Provider rate limit exceeded. Try again shortly.","details":{"status":429}},"sessionId":"...","runId":"..."}
```

Notas de comportamento:
- WS mantém compatibilidade com `delta`/`done`/`error`/`status` e adiciona eventos de `thinking_*` e `toolcall_*`.
- Feature flags:
  - `THINKING_ENABLED=true|false` controla emissão WS de `thinking_*` e persistência de mensagens `role: "reasoning"`.
  - `TOOL_CALL_ENABLED=true|false` controla emissão WS de `toolcall_*` e persistência de mensagens `role: "tool_call"`.
- HTTP `POST /v1/sessions/:sessionId/messages` continua retornando apenas mensagens finais de `user` + `assistant`.
- Itens de raciocínio (`role: "reasoning"`) e tool call (`role: "tool_call"`) são persistidos no histórico da sessão (inclusive backend JSON local), respeitando as feature flags.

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
- Persistência de sessões/mensagens em JSON local (`data/sessions`) com index (`index.json`), lock de arquivo e escrita atômica

## Adapter Pi (SDK + fallback)

- `PI_ADAPTER_MODE=mock` usa adapter em memória para desenvolvimento seguro.
- `PI_ADAPTER_MODE=sdk` tenta usar `@mariozechner/pi-coding-agent`.
- Resolução de modelo no SDK:
  - primeiro tenta `modelRegistry.find(PI_PROVIDER, PI_MODEL)` (inclui modelos custom locais)
  - fallback para `getModel()` (built-in)
- `IS_LOCAL_LLM` controla estratégia de modelos SDK:
  - `false` (default): usa apenas modelos built-in fixos do SDK; ignora busca local e `PI_MODELS_JSON_PATH`
  - `true`: habilita carregamento local com hierarquia de compatibilidade
- Registro de modelos locais (somente com `IS_LOCAL_LLM=true`):
  - candidatos são avaliados nesta ordem:
    1. `PI_MODELS_JSON_PATH` (se definido)
    2. `<project-root>/.pi/agent/models.json`
    3. `~/.pi/agent/models.json`
  - o servidor tenta carregar cada candidato com `ModelRegistry.create(...)`
  - seleciona o **primeiro candidato compatível** (sem erro de carregamento)
  - se um candidato estiver incompatível, registra warning e tenta o próximo
  - se nenhum arquivo existir na hierarquia, segue com comportamento built-in/default do `ModelRegistry`
  - valores relativos de `PI_MODELS_JSON_PATH` são resolvidos com `resolveAppPath` (relativos ao `cwd` do processo)
- Preflight de credenciais/modelo mais robusto:
  - valida carregamento do registry
  - valida resolução do modelo com mensagem amigável quando não encontrado
  - valida auth resolvida (`apiKey` ou ao menos um header com valor não-vazio)
- Se inicialização SDK falhar:
  - **production**: fail-fast (não sobe)
  - **dev/test**: fallback controlado para `mock` com logs detalhados de motivo/contexto

### Custom Models Locais

Exemplos de `models.json` para provedores locais/OpenAI-compatible.

> Para provedores OpenAI-compatible locais, geralmente configure:
>
> - `compat.supportsDeveloperRole=false`
> - `compat.supportsReasoningEffort=false`

#### Ollama (OpenAI-compatible endpoint)

```json
{
	"providers": {
		"ollama": {
			"api": "openai",
			"baseUrl": "http://127.0.0.1:11434/v1",
			"apiKey": "ollama",
			"compat": {
				"supportsDeveloperRole": false,
				"supportsReasoningEffort": false
			},
			"models": [
				{
					"id": "llama3.1:8b",
					"name": "Ollama Llama 3.1 8B",
					"reasoning": false,
					"input": ["text"],
					"cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
					"contextWindow": 131072,
					"maxTokens": 8192
				}
			]
		}
	}
}
```

#### vLLM (OpenAI-compatible)

```json
{
	"providers": {
		"vllm": {
			"api": "openai",
			"baseUrl": "http://127.0.0.1:8000/v1",
			"apiKey": "local",
			"compat": {
				"supportsDeveloperRole": false,
				"supportsReasoningEffort": false
			},
			"models": [
				{
					"id": "meta-llama/Llama-3.1-8B-Instruct",
					"name": "vLLM Llama 3.1 8B Instruct",
					"reasoning": false,
					"input": ["text"],
					"cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
					"contextWindow": 131072,
					"maxTokens": 8192
				}
			]
		}
	}
}
```

#### LM Studio (OpenAI-compatible)

```json
{
	"providers": {
		"lmstudio": {
			"api": "openai",
			"baseUrl": "http://127.0.0.1:1234",
			"apiKey": "lm-studio",
			"compat": {
				"supportsDeveloperRole": false,
				"supportsReasoningEffort": false
			},
			"models": [
				{
					"id": "local-model",
					"name": "LM Studio Local Model",
					"reasoning": false,
					"input": ["text"],
					"cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
					"contextWindow": 32768,
					"maxTokens": 4096
				}
			]
		}
	}
}
```

## Troubleshooting (WSL + LM Studio no Windows)

Se o servidor roda em WSL e o LM Studio roda no Windows host, `127.0.0.1:1234` dentro do WSL normalmente **não** alcança o LM Studio.

Checklist rápido:

- Descubra o IP do Windows host no WSL: `awk '/^nameserver/{print $2; exit}' /etc/resolv.conf`
- Teste conectividade:
  - `curl http://<HOST_IP>:1234/v1/models`
  - `curl http://<HOST_IP>:1234/v1/responses -H 'content-type: application/json' -d '{"model":"openai/gpt-oss-20b","input":"ping"}'`
- Em `.pi/agent/models.json`, configure `baseUrl` com `/v1` e o host acessível do WSL, por exemplo:
  - `http://<HOST_IP>:1234/v1`
- Garanta que o LM Studio esteja com o servidor local iniciado e modelo carregado.

## Qualidade

```bash
npm run typecheck
npm test
npm run build
```
