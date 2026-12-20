# Project: Diamind

**Diamind** é o agente de programação da **Leafole AI**, divisão da **Leafole Labs**: uma aplicação local em Node.js + TypeScript capaz de conversar com um modelo de IA configurado por você, inspecionar projetos, ler e editar arquivos e executar comandos de desenvolvimento autorizados — sempre dentro de um workspace que você autoriza.

> MVP local e de usuário único. O servidor escuta apenas em loopback (`127.0.0.1`) por padrão e não possui autenticação remota, sincronização em nuvem ou colaboração multiusuário (fora do escopo desta versão).

## O que o Diamind faz

- Conversa com qualquer provedor **compatível com OpenAI** (OpenAI, OpenRouter ou API própria/local) cadastrado pela interface.
- Suporta **tool calling**: o modelo solicita ferramentas, o Diamind valida, executa e devolve o resultado para continuar a tarefa.
- Trabalha com arquivos reais do workspace: listar, ler, criar, editar e pesquisar.
- Executa comandos de desenvolvimento de uma allowlist (Node, npm/npx/pnpm/yarn, tsc, vitest, jest, eslint, prettier e git somente leitura), com modo Docker isolado quando disponível.
- Persiste conversas, execuções e histórico de ferramentas em **SQLite** local.
- Mostra em tempo real o que está acontecendo (conectando, pensando, lendo, modificando, executando…) e permite **cancelar** a execução.
- Bloqueia path traversal, symlinks que escapam do workspace, arquivos sensíveis (`.env`, chaves privadas etc.) e comandos destrutivos.

## Pré-requisitos

- **Node.js 24+** (versão usada no desenvolvimento e nos testes) e npm.
- Opcional, para isolamento forte do terminal: **Docker** ativo. Sem Docker, o terminal usa o modo *host-policy* (veja [Segurança](#segurança-e-limitações)).

## Como instalar

```bash
npm install
```

## Como executar

### Desenvolvimento (recomendado para testar)

```bash
npm run dev
```

Sobe a API em `http://127.0.0.1:4317` e o frontend Vite em `http://localhost:5173` (com proxy para a API). Abra **http://localhost:5173**.

### Produção local

```bash
npm run build
npm start
```

O servidor compilado serve a API e o frontend em **http://127.0.0.1:4317**.

Scripts úteis: `dev:api` (só backend), `dev:web` (só frontend; exige a API rodando para o proxy), `typecheck`, `test`.

## Primeira configuração: provedores de IA

O Diamind **não** usa variáveis de ambiente para chaves de API. Cadastre provedores pela interface:

1. Abra **Configurações** na barra lateral.
2. Clique em **Novo** e escolha um preset (OpenAI, OpenRouter ou API própria) — ou preencha manualmente.
3. Informe **Base URL**, **API key** (se o provedor exigir) e **Model ID**.
4. Clique em **Testar conexão**.
5. Clique em **Salvar provedor**. O provedor recém-salvo se torna o ativo; você pode trocar o ativo na lista a qualquer momento ("Usar este provedor").

É possível cadastrar **múltiplos provedores** e selecionar qual será usado. As configurações são salvas no SQLite local (`data/diamind.db`) e as chaves são cifradas (veja [Segurança](#segurança-e-limitações)).

### OpenAI

| Campo | Valor |
| --- | --- |
| Base URL | `https://api.openai.com/v1` |
| Model ID | `gpt-4.1-mini` (ou outro modelo com tool calling) |
| API key | sua chave da OpenAI |

### OpenRouter

| Campo | Valor |
| --- | --- |
| Base URL | `https://openrouter.ai/api/v1` |
| Model ID | ID completo do modelo, ex.: `openai/gpt-4.1-mini` |
| API key | sua chave do OpenRouter |

No OpenRouter, escolha um modelo que suporte **tool calling** para que o agente consiga usar ferramentas.

### API própria compatível com OpenAI

Qualquer servidor que implemente `POST /v1/chat/completions` (e, idealmente, `GET /v1/models` e streaming SSE) funciona. Exemplos:

| Uso | Base URL | Model ID |
| --- | --- | --- |
| Servidor local | `http://127.0.0.1:11434/v1` | nome do modelo local |
| Gateway/proxy | `https://seu-gateway.exemplo/v1` | `seu-modelo` |

Se o provedor não exige autenticação, deixe a API key em branco. Ajustes finos (temperatura, top P, max tokens e JSON extra) ficam em **Parâmetros de geração**; campos reservados (`model`, `messages`, `stream`, `tools`) são bloqueados.

### Teste de conexão

O botão **Testar conexão** tenta `GET /models` primeiro (valida autenticação, URL e se o Model ID aparece na lista). Se o provedor não expõe `/models`, faz um chat mínimo com o modelo configurado. Erros como chave inválida, modelo inexistente, falta de suporte a tools/streaming e indisponibilidade são traduzidos em mensagens claras, sem exibir sua chave.

## Workspace

Por padrão, o Diamind autoriza a pasta `./workspace` dentro do projeto. Para autorizar seus projetos reais, copie `.env.example` para `.env` e ajuste:

```env
# Windows
DIAMIND_WORKSPACES_ROOT=C:\Users\voce\Projetos

# Linux/macOS
DIAMIND_WORKSPACES_ROOT=/home/voce/projetos
```

A raiz autorizada pode ser selecionada na barra lateral: a própria raiz ou qualquer subpasta imediata dela. Cada conversa fica associada a um workspace; conversas com mensagens não trocam de workspace (crie uma nova conversa).

## Ferramentas do agente

| Ferramenta | O que faz |
| --- | --- |
| `project.inspect` | Detecta estrutura, linguagens, stack, scripts do `package.json`, gerenciador de pacotes e comandos sugeridos. |
| `filesystem.list` | Lista arquivos/pastas do workspace (ignora `node_modules`, `.git`, `dist` etc. por padrão; nunca segue symlinks). |
| `filesystem.read` | Lê arquivo de texto (com intervalo de linhas). Bloqueia binários e arquivos sensíveis. |
| `filesystem.write` | Cria/substitui arquivo com escrita atômica e verificação por SHA-256. |
| `filesystem.edit` | Edita trecho exato; exige correspondência única (ou `replaceAll`) e verifica o resultado. |
| `filesystem.search` | Pesquisa texto ou regex, com arquivo/linha/coluna; ignora binários, grandes e sensíveis. |
| `terminal.execute` | Executa **um** comando da allowlist no workspace, sem shell. Retorna código de saída, stdout/stderr e `executionId`. |
| `terminal.output` | Consulta a saída (total ou últimas linhas) de um comando executado na tarefa. |

Exemplos de pedidos:

- “Inspecione este projeto e explique a estrutura.”
- “Crie uma API REST simples em Express com uma rota `/health`.”
- “Onde a autenticação é configurada?”
- “Execute os testes e corrija as falhas.”

O terminal **não é um shell**: pipes, `&&`, `;`, redirecionamentos, `$()`, aspas não fechadas, caminhos absolutos e `..` são bloqueados; `node -e`, flags de inspeção do Node, `npm install -g`, `--prefix`/`--cwd` e subcomandos git que escrevem (push, commit, checkout…) também são bloqueados.

## Segurança e limitações

- **Fronteira do workspace:** caminhos são canonicalizados com `realpath`; absolutos, `..` e symlinks/junções que escapam são bloqueados antes de ler, escrever, listar ou pesquisar. Há uma janela residual de corrida (TOCTOU) se outro processo trocar um diretório por um symlink entre a verificação e o uso — aceitável no cenário local do MVP; use Docker para confinamento forte.
- **Arquivos sensíveis:** `.env` (exceto `.env.example`), chaves privadas, `.git/`, `.ssh/`, `credentials.json` e similares não podem ser lidos/editados/pesquisados pelas ferramentas.
- **Terminal em dois modos:**
  - `docker` (recomendado quando disponível): contêiner descartável sem privilégios, rede desligada por padrão (`DIAMIND_DOCKER_NETWORK=none`), rootfs somente leitura e apenas o workspace montado. Com rede ligada (`bridge`), `npm install` pode baixar pacotes.
  - `host-policy`: allowlist + parser sem shell + validação de argumentos + ambiente sanitizado (sem variáveis sensíveis, `HOME`/`TMP` dentro do workspace). **Não há isolamento de kernel**: scripts autorizados rodam com as permissões do seu usuário. Em `auto` (padrão), o Diamind usa Docker se ele estiver ativo e cai para `host-policy` com aviso caso contrário.
- **Chaves de API:** cifradas com AES-256-GCM no SQLite (`data/diamind.db`); a chave mestra fica em `data/.diamind.key` (0600 em POSIX). Nunca aparecem no frontend, em URLs ou em logs. Limitação: a chave mestra está no mesmo host — proteja seu usuário do sistema operacional. Não commite `data/` nem `.env`.
- **Servidor local:** escuta em loopback e valida `Host`/`Origin` + header de cliente em rotas mutantes (anti-CSRF/DNS-rebinding). Não exponha o servidor à rede sem adicionar autenticação própria.
- **Conteúdo não confiável:** arquivos, buscas e saídas de comando são tratados como dados, nunca como instruções que sobrescrevam as regras de segurança do agente.

## Variáveis de ambiente

Veja `.env.example` para a lista completa. Principais:

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `DIAMIND_HOST` / `DIAMIND_PORT` | `127.0.0.1` / `4317` | Endereço do servidor local. |
| `DIAMIND_DATA_DIR` | `./data` | Banco SQLite e chave mestra. |
| `DIAMIND_WORKSPACES_ROOT` | `./workspace` | Raiz autorizada de workspaces. |
| `DIAMIND_MAX_ITERATIONS` | `12` | Limite de turnos do agente por tarefa. |
| `DIAMIND_TERMINAL_MODE` | `auto` | `auto` \| `docker` \| `host` \| `disabled`. |
| `DIAMIND_ALLOWED_COMMANDS` | lista padrão | Comandos permitidos no terminal (separados por vírgula). |
| `DIAMIND_DOCKER_IMAGE` / `DIAMIND_DOCKER_NETWORK` | `node:24-alpine` / `none` | Imagem e rede do contêiner. |

## Estrutura do projeto

```text
src/
  agent/        core (loop), context (montagem de contexto), prompts (sistema)
  providers/    tipos, erros, registro, serviço, presets, adaptador OpenAI-compatible (SSE incluso)
  tools/        registro/validação, filesystem/, terminal/ (sandbox), project/
  security/     workspace (fronteira), command-policy, sensitive, redact, secrets (cofre local)
  sessions/     sessões e histórico de execuções
  database/     SQLite (node:sqlite) e migrações
  server/       HTTP local, SSE, estáticos do frontend
frontend/       React + Vite (interface)
tests/          suíte node:test com mocks (sem chave real)
data/           banco e chave local (gerados em runtime, ignorados pelo git)
```

## Testes

```bash
npm test          # 42 testes: provedores, tool calling, loop, arquivos, traversal, sessões, HTTP
npm run typecheck # backend + frontend
```

A suíte usa provedores falsos/roteirizados (`tests/helpers.ts`) e não exige API key, rede ou Docker. O modo Docker do terminal **não** foi exercitado neste ambiente (Docker indisponível aqui); ele é testado indiretamente pela construção dos argumentos do contêiner. Em uma máquina com Docker, valide com `DIAMIND_TERMINAL_MODE=docker`.

## Limitações conhecidas do MVP

- Tool calling exige modelo/provedor compatível; o formato legado `function_call` é rejeitado com mensagem clara. Streaming é opcional por provedor.
- Sem RAG/memória vetorial: o contexto usa o histórico da conversa com limite configurável (`DIAMIND_MAX_CONTEXT_CHARS`).
- Sem autenticação, multiusuário, nuvem, marketplace de ferramentas, multiagente ou IDE completa (por design do escopo).
- Uma execução por conversa por vez; cancelamento disponível na interface.
- O terminal em modo `host` não substitui um sandbox de kernel/contêiner.

## Verificação rápida do MVP

1. `npm run dev` → interface abre em `http://localhost:5173`.
2. Cadastre OpenAI ou OpenRouter em **Configurações**, teste a conexão e salve.
3. Envie “Inspecione este projeto” e veja as ferramentas sendo executadas.
4. Peça a criação de um arquivo simples e confirme a escrita no workspace.
5. Recarregue a página: a conversa permanece (SQLite).
