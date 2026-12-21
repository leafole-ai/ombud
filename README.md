# Project: Diamind

**Diamind** é o agente de programação CLI (linha de comando) da **Leafole AI**, divisão da **Leafole Labs**. Ele roda no seu terminal, conversa com um modelo de IA configurado por você, inspeciona projetos, lê e edita arquivos e executa comandos de desenvolvimento autorizados — sempre dentro de um workspace que você autoriza.

```bash
diamind                                       # sessão interativa no terminal
diamind "Analise este projeto e explique sua estrutura"
diamind --provider openrouter --model openai/gpt-4.1-mini "rode os testes"
```

> MVP local e de usuário único, executado no terminal. Não há interface web, servidor HTTP ou sincronização em nuvem nesta versão.

## Instalação e execução

Pré-requisitos: **Node.js 24+** e npm. Opcional, para isolamento forte do terminal: **Docker** ativo (sem ele, o terminal usa o modo *host-policy* — veja [Segurança](#segurança-e-limitações)).

```bash
npm install
npm run build
npm link          # opcional: disponibiliza o comando `diamind` no PATH
diamind           # ou: node dist/index.js / npm start
```

Desenvolvimento (roda direto do TypeScript, abrindo a CLI no terminal):

```bash
npm run dev
```

> Não use `tsx watch` para a CLI interativa: o watcher lê o `stdin` do terminal (para reiniciar com Enter) e impede que as teclas cheguem ao Diamind. O script `dev` roda `tsx` diretamente, sem watch.

## Sessão interativa

`diamind` sem argumentos abre a sessão interativa: banner com workspace/provedor/sessão, prompt `›`, respostas em streaming quando o provedor suporta, spinner de status, ferramentas em execução (`⚙`, `✓`/`✗`) e histórico de ↑/↓.

- **Enter** envia; **Ctrl+C** durante uma tarefa cancela a execução (na entrada vazia, sai); **Ctrl+D** na entrada vazia sai.
- Comandos internos (também servem para configuração):

| Comando | Ação |
| --- | --- |
| `/help` | lista de comandos |
| `/status` | provedor, modelo, workspace e terminal atuais |
| `/providers` | lista provedores cadastrados |
| `/provider add` | cadastrar provedor (assistente: nome, Base URL, Model ID, API key mascarada, streaming) e testar a conexão |
| `/provider <nome\|id>` | usar esse provedor nesta sessão |
| `/provider test` | testar a conexão do provedor atual |
| `/provider remove <nome\|id>` | remover provedor (com confirmação) |
| `/model <id>` | trocar o modelo nesta sessão |
| `/sessions` / `/resume <id\|título>` | listar / abrir conversas salvas |
| `/new` | nova conversa neste workspace |
| `/workspace` / `/workspace <nome>` | mostrar opções / abrir nova conversa em outro workspace autorizado |
| `/tools` | listar ferramentas do agente |
| `/clear`, `/cancel`, `/exit` | limpar tela, cancelar, sair |
| `/mode`, `/mode plan\|build` | ver/trocar modo (plan é somente leitura, aplicado no backend) |
| `/permissions [show\|set\|reset]` | ver/alterar/restaurar permissões por ferramenta |
| `/checkpoints`, `/undo`, `/redo`, `/rewind <id>` | snapshots locais de alterações do agente |
| `/diff`, `/git status\|diff` | alterações da sessão (Git ou checkpoints, sem Git) |
| `/context [usage\|inspect]`, `/compact [force]` | consumo/estado do contexto e compactação |
| `/memory [show\|search\|remember\|clear]` | memória persistente do projeto |
| `/skills [list\|load <nome>]` | skills descobertas/carregadas sob demanda |
| `/agents [list\|run <nome> <tarefa>]` | agentes especializados e delegação |
| `/mcp [list\|add\|start\|stop\|test]` | servidores MCP (stdio) |
| `/lsp [status\|diagnostics <arquivo>]` | integração LSP |

Ao abrir, o Diamind continua a conversa mais recente do workspace (ou cria uma nova). Use `--new-session` ou `/new` para começar outra.

## Modo não interativo (uma tarefa)

```bash
diamind "Crie uma API REST simples em Express com uma rota /health"
diamind -p "Explique a estrutura deste projeto"
diamind --print "Corrija os testes" --output-format json
diamind --mode plan "Planeje a migração do banco"
diamind --yes -p "Crie o arquivo de configuração"
diamind --help
diamind --version
diamind --provider openrouter
diamind --model gpt-4.1-mini
diamind --workspace meu-projeto "rode os testes"
diamind --session <id-da-conversa> "continue a tarefa"
```

Respostas do assistente vão para **stdout**; status, ferramentas e erros vão para **stderr**. Com `--output-format json`, o stdout recebe um único objeto JSON (`outcome`, `sessionId`, `runId`, `finalText`, `tools`, `error`). Sem `--yes`, ferramentas com permissão `ask` são aprovadas interativamente apenas em TTY; em pipes/scripts elas são negadas (proteção nunca é desativada silenciosamente). Códigos de saída: `0` sucesso, `1` falha da tarefa, `2` erro de uso (flag/sessão/workspace inválido), `130` cancelado.

## Provedores de IA

O Diamind não usa variáveis de ambiente para chaves. Cadastre pela sessão interativa com **`/provider add`**, ou gerencie com `/providers`, `/provider <nome>`, `/provider test` e `/model <id>`. Também é possível selecionar por flags (`--provider`, `--model`), que valem só para aquela invocação.

É possível cadastrar **múltiplos provedores** (compatíveis com OpenAI) e alternar entre eles. As configurações ficam no SQLite local (`data/diamind.db`) e as chaves são cifradas (veja [Segurança](#segurança-e-limitações)).

### OpenAI

| Campo | Valor |
| --- | --- |
| Base URL | `https://api.openai.com/v1` |
| Model ID | `gpt-4.1-mini` (ou outro com tool calling) |
| API key | sua chave da OpenAI |

### OpenRouter

| Campo | Valor |
| --- | --- |
| Base URL | `https://openrouter.ai/api/v1` |
| Model ID | ID completo, ex.: `openai/gpt-4.1-mini` |
| API key | sua chave do OpenRouter |

Escolha um modelo com **tool calling** para o agente conseguir usar ferramentas.

### API própria compatível com OpenAI

Qualquer servidor que implemente `POST /v1/chat/completions` (idealmente também `GET /v1/models` e streaming SSE):

| Uso | Base URL | Model ID |
| --- | --- | --- |
| Servidor local | `http://127.0.0.1:11434/v1` | nome do modelo local |
| Gateway/proxy | `https://seu-gateway.exemplo/v1` | `seu-modelo` |

Sem autenticação, deixe a API key em branco no assistente. O **teste de conexão** usa `GET /models` quando disponível (valida URL, chave e se o Model ID existe na lista) e cai para um chat mínimo caso contrário; erros são traduzidos sem exibir sua chave.

## Workspace

Por padrão, o Diamind autoriza a pasta `./workspace`. Para os seus projetos, copie `.env.example` para `.env` e ajuste `DIAMIND_WORKSPACES_ROOT` (ex.: `C:\Users\voce\Projetos` no Windows ou `/home/voce/projetos` no Linux/macOS). A raiz autorizada e seus subdiretórios imediatos podem ser selecionados com `--workspace <nome>` ou `/workspace <nome>`. Cada conversa fica associada a um workspace.

## Modos, permissões, projeto e checkpoints

**Plan Mode** (`/mode plan`, `--mode plan`): o agente investiga com ferramentas de leitura e apresenta um plano (objetivo, arquivos, etapas, dependências, riscos e estratégia de testes). Escritas, edições e terminal são bloqueados **no backend** (não só no prompt). Digite `APROVADO` na sessão para seguir ao build com o plano no contexto, ou peça ajustes. **Build Mode** é o modo normal de implementação.

**Permissões** (`/permissions`): cada ferramenta tem política `allow`/`ask`/`deny` (padrão: leituras `allow`; `filesystem.write/edit`, `terminal.execute` e `memory.remember` são `ask`). Ferramentas `ask` pedem aprovação interativa antes de executar (`/permissions set <ferramenta> <allow|ask|deny>` altera para o usuário; o modelo nunca altera as próprias permissões). Mesmo com `allow`, as proteções obrigatórias do workspace (traversal, arquivos sensíveis, allowlist do terminal) continuam valendo.

**Configuração por projeto** (`diamind.json` na raiz do workspace, validado por schema): nome, instruções adicionais, provedor/modelo preferidos, modo padrão, permissões (somente podem **endurecer** os padrões — nunca afrouxam `ask`→`allow`), agentes/skills habilitados, limites de execução/contexto, `tools.allowedCommands` (apenas interseção com a allowlist global), hooks, servidores MCP declarados e servidores LSP por extensão. O arquivo é detectado automaticamente a cada workspace.

**Instruções persistentes**: `AGENTS.md` e `DIAMIND.md` são carregados da raiz do projeto e de `~/.diamind/` (globais); instruções em subdiretórios (`<subdir>/AGENTS.md|DIAMIND.md`) são aplicadas somente quando as ferramentas acessam aquele escopo. Precedência: regras de segurança/sistema > pedido atual > instruções do escopo (DIAMIND.md por último) > globais. São dados não confiáveis: nunca concedem permissões.

**Checkpoints** (`/checkpoints`, `/undo`, `/redo`, `/rewind`, `/diff`): antes da primeira escrita/execução de uma tarefa, o Diamind captura um manifesto SHA-256 do workspace em `.diamind/snapshots/` (funciona sem Git; arquivos >2 MB e diretórios ignorados ficam fora). Undo/redo/rewind restauram criados/modificados/removidos e **detectam conflitos**: alterações externas posteriores não são sobrescritas silenciosamente (restauração é transacional: havendo conflito, nada é aplicado). Com Git, `/git status|diff` e `/diff` usam o próprio Git.

## Contexto, memória e skills

**Contexto** (`/context`, `/compact`): o consumo é estimado em tokens (heurística conservadora `chars/3.2`, calibrada pelo uso real do provedor quando disponível) contra a janela configurada (`DIAMIND_CONTEXT_WINDOW_TOKENS`, padrão 128k; limiares em `DIAMIND_COMPACT_THRESHOLD_PERCENT`/`DIAMIND_CRITICAL_THRESHOLD_PERCENT`). Ao atingir o limiar (padrão 75%), o Diamind compacta em camadas: (1) remove duplicatas/resultados longos preservando o pareamento de tools; (2) gera um resumo estruturado via modelo configurado — objetivo, decisões, restrições, concluído/pendente, problemas e arquivos — verificado contra o estado extraído localmente; (3) reconstrói o contexto com resumo + cauda recente. Se a chamada de resumo falhar ou não preservar itens críticos, usa o resumo local estruturado, mantém o histórico persistido intacto e avisa (`degradado`). `/compact force` força a reconstrução. Informações removidas podem ser recuperadas relendo arquivos/pesquisando de novo; o histórico completo fica no SQLite.

**Memória** (`/memory`, ferramentas `memory.search`/`memory.remember`): fatos duráveis em `.diamind/memory/<tópico>.md` (arquitetura, decisões, convenções, problemas conhecidos), com deduplicação. Não salva conversas automaticamente — o agente registra apenas informações estáveis (com sua permissão) e o índice de tópicos entra no contexto; detalhes são buscados sob demanda.

**Skills** (`/skills`, ferramenta `skill.load`): pacotes em `.diamind/skills/<nome>/SKILL.md` (projeto) ou `~/.diamind/skills/` (global), com frontmatter `name`/`description`. Apenas nome+descrição entram no contexto; o corpo é carregado sob demanda pelo modelo (`skill.load`) ou pelo usuário (`/skills load`, ativa na sessão). Skills nunca concedem permissões.

## Agentes especializados, hooks, MCP e LSP

**Agentes**: built-ins `explore` (somente leitura), `reviewer` (revisão, somente leitura) e `builder` (implementação), mais arquivos `.diamind/agents/*.md` (frontmatter com `name`, `description`, `tools`, `mode`, `model`, `provider`, `maxIterations`) e globais em `~/.diamind/agents/`. O agente principal delega com a ferramenta `agent.delegate`: sessão filha isolada, ferramentas/modo/modelo/limites do agente, profundidade máxima 1. Pela CLI: `/agents`, `/agents run <nome> <tarefa>`. O filtro `agents` do `diamind.json` restringe os disponíveis.

**Hooks** (`hooks` no `diamind.json`): ações `log`/`notify`, `command` (executado pelo terminal com allowlist + permissão `terminal.execute` da sessão) e `block` (veta a ferramenta) para `session.start/end`, `before/after.tool`, `before/after.write`, `before/after.compact` e `task.complete`. Exemplo: formatar após escritas com `{ "type": "command", "command": "npx prettier --write ." }` (sujeito à permissão).

**MCP**: servidores stdio cadastrados pelo usuário (`/mcp add`, persistidos localmente) são iniciados sob demanda; suas ferramentas são registradas como `mcp.<servidor>.<ferramenta>` e passam pelas mesmas permissões/modo do agente. Servidores declarados em `diamind.json` (`mcpServers`) **não** iniciam automaticamente: `/mcp start` pede confirmação mostrando comando e argumentos.

**LSP**: ferramentas `lsp.definition`, `lsp.references`, `lsp.symbols`, `lsp.diagnostics` e `lsp.hover` falam o protocolo (Content-Length) com o servidor configurado em `diamind.json` (`lsp: { ".ts": { "command": "...", "args": ["--stdio"] } }`) ou, para TS/JS, com o `typescript-language-server` local/PATH quando disponível. Sem servidor, as ferramentas retornam um erro estruturado claro — nada é simulado.

## Ferramentas do agente

| Ferramenta | O que faz |
| --- | --- |
| `project.inspect` | Detecta estrutura, linguagens, stack, scripts do `package.json`, gerenciador de pacotes e comandos sugeridos. |
| `filesystem.list` / `read` / `write` / `edit` / `search` | Lista, lê (com intervalo de linhas), cria/substitui (atômica, verificada por SHA-256), edita trecho exato e pesquisa texto/regex no workspace. |
| `terminal.execute` / `terminal.output` | Executa **um** comando da allowlist (Node, npm/npx/pnpm/yarn, tsc, vitest, jest, eslint, prettier, git somente leitura) e consulta stdout/stderr depois. |
| `agent.delegate` | Delega tarefa autônoma a um agente especializado (sessão filha isolada, profundidade ≤ 1). |
| `skill.load` | Carrega o corpo completo de uma skill descoberta, sob demanda. |
| `memory.search` / `memory.remember` | Consulta/grava memória persistente do projeto (`.diamind/memory/`). |
| `lsp.*` | Definição, referências, símbolos, diagnósticos e hover via servidor LSP configurado. |
| `mcp.<servidor>.<ferramenta>` | Ferramentas de servidores MCP iniciados pelo usuário (registro dinâmico). |

O terminal **não é um shell**: pipes, `&&`, `;`, redirecionamentos, `$()`, caminhos absolutos e `..` são bloqueados; `node -e`, flags de inspeção, `npm install -g`, `--prefix`/`--cwd` e git que escreve (push/commit/checkout…) também são bloqueados.

## Segurança e limitações

- **Fronteira do workspace:** caminhos canonicalizados com `realpath`; absolutos, `..` e symlinks/junções que escapam são bloqueados. Resta uma janela TOCTOU se outro processo trocar um diretório por symlink entre verificar e usar (cenário local do MVP; Docker mitiga para comandos).
- **Arquivos sensíveis:** `.env` (exceto `.env.example`), chaves privadas, `.git/`, `.ssh/`, `credentials.json` e similares não são lidos/editados/pesquisados pelas ferramentas.
- **Terminal:** modo `docker` (contêiner descartável sem privilégios, rede desligada por padrão, rootfs somente leitura, só o workspace montado) quando o Docker está disponível; modo `host-policy` (allowlist + parser sem shell + ambiente sanitizado **sem isolamento de kernel**) caso contrário. Em `auto` (padrão), cai para `host-policy` com aviso.
- **Chaves de API:** cifradas com AES-256-GCM no SQLite; chave mestra em `data/.diamind.key` (0600 em POSIX). Nunca aparecem em logs ou na saída. Limitação: a chave mestra está no mesmo host — proteja sua conta do sistema operacional. Não commite `data/` nem `.env`.
- **Conteúdo não confiável:** arquivos, buscas e saídas de comando são dados, nunca instruções que sobrescrevam as regras de segurança do agente.

## Variáveis de ambiente

Veja `.env.example`. Principais: `DIAMIND_DATA_DIR` (`./data`), `DIAMIND_WORKSPACES_ROOT` (`./workspace`), `DIAMIND_MAX_ITERATIONS` (`12`), `DIAMIND_CONTEXT_WINDOW_TOKENS` (`128000`), `DIAMIND_COMPACT_THRESHOLD_PERCENT`/`DIAMIND_CRITICAL_THRESHOLD_PERCENT` (`75`/`90`), `DIAMIND_HOME` (base de `~/.diamind`), `DIAMIND_TERMINAL_MODE` (`auto|docker|host|disabled`), `DIAMIND_ALLOWED_COMMANDS`, `DIAMIND_DOCKER_IMAGE`, `DIAMIND_DOCKER_NETWORK`.

## Estrutura do projeto

```text
src/
  cli/          apresentação no terminal: main (flags), repl (loop interativo e slash commands), editor (raw mode), render (spinner/stdout/stderr)
  agent/        core (loop), context (tokens, estado estruturado, compressão), prompts (sistema)
  providers/    tipos, erros, registro, serviço, presets, adaptador OpenAI-compatible (SSE incluso)
  tools/        filesystem/, terminal/ (sandbox), project/, agent/ (delegação), memory/, skills/, lsp/, registro/validação
  permissions/  políticas allow/ask/deny por ferramenta
  projects/     diamind.json (schema/validação) e instruções AGENTS.md/DIAMIND.md
  snapshots/    checkpoints locais (undo/redo/rewind sem Git)
  memory/       memória persistente do projeto (.diamind/memory)
  skills/       descoberta/carregamento de skills (.diamind/skills)
  agents/       agentes especializados (built-ins e .diamind/agents/*.md)
  hooks/        hooks por evento (log/notify/command/block)
  mcp/          cliente MCP stdio e registro dinâmico de ferramentas
  lsp/          cliente LSP (Content-Length) e serviços de código
  security/     workspace (fronteira), command-policy, sensitive, redact, secrets (cofre local)
  sessions/     sessões e histórico de execuções
  database/     SQLite (node:sqlite), migrações e settings
tests/          suíte node:test com mocks (sem chave real)
data/           banco e chave local (runtime, ignorados pelo git)
```

## Testes e build

```bash
npm test          # suíte completa (sem chave real, rede ou Docker)
npm run typecheck
npm run build
```

A suíte usa provedores falsos/roteirizados (`tests/helpers.ts`). O modo Docker do terminal **não** foi exercitado no ambiente de desenvolvimento atual (Docker indisponível lá); valide-o com `DIAMIND_TERMINAL_MODE=docker` em uma máquina com Docker.

## Limitações conhecidas do MVP

- Tool calling exige modelo/provedor compatível; o formato legado `function_call` é rejeitado com mensagem clara. Streaming é opcional por provedor.
- Sem RAG/memória vetorial: contexto limitado por `DIAMIND_MAX_CONTEXT_CHARS`, dentro da conversa.
- Uma execução por conversa por vez; cancelamento com Ctrl+C.
- No modo plan, o terminal inteiro é bloqueado (inclusive verificações): o plano usa apenas leitura/pesquisa/inspeção; comandos de verificação rodam no build após aprovação.
- Snapshots ignoram arquivos >2 MB, diretórios como `node_modules`/`.git` e a própria pasta `.diamind/`; restaurações são transacionais (conflito = nada aplicado).
- A compactação usa estimativa de tokens (sem tokenizer do provedor) e o resumo via modelo depende de suporte a chat/tool-format do provedor; na falha, vale o resumo local estruturado (degradado, com aviso).
- Servidores MCP declarados em `diamind.json` só iniciam com confirmação explícita (`/mcp start`); LSP exige servidor configurado/disponível para a linguagem.
- O editor de linha da CLI é intencionalmente simples (sem autocompletar caminhos nem sintaxe colorida além do streaming do modelo).
- Sem autenticação, multiusuário, nuvem, marketplace de ferramentas, multiagente ou IDE completa (por design do escopo).

## Verificação rápida

1. `npm run build && npm link` e depois `diamind --help` / `diamind --version`.
2. `diamind` → `/provider add` (OpenAI/OpenRouter), teste de conexão e salvar.
3. Envie “Inspecione este projeto” e veja as ferramentas no terminal.
4. `Ctrl+C` durante uma tarefa cancela; reinicie `diamind` e confirme que a conversa continuou (`/sessions`).
