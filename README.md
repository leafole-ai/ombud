# Project: Ombud

**Ombud** é o agente de programação CLI (linha de comando) da **Leafole AI**, divisão da **Leafole Labs**. Ele roda no seu terminal, conversa com um modelo de IA configurado por você, inspeciona projetos, lê e edita arquivos e executa comandos de desenvolvimento autorizados — sempre dentro de um workspace que você autoriza.

> Ombud é uma palavra sueca associada a agente, representante ou delegado. O nome representa a proposta do produto: um agente de programação capaz de trabalhar, investigar, delegar tarefas e auxiliar no desenvolvimento de software. Pronúncia: “umbúh”.

```bash
ombud                                       # sessão interativa no terminal
ombud "Analise este projeto e explique sua estrutura"
ombud --provider openrouter --model openai/gpt-4.1-mini "rode os testes"
```

> MVP local e de usuário único, executado no terminal. Não há interface web, servidor HTTP ou sincronização em nuvem nesta versão.

## Instalação e execução

Pré-requisitos: **Node.js 24+** e npm. Opcional, para isolamento forte do terminal: **Docker** ativo (sem ele, o terminal usa o modo *host-policy* — veja [Segurança](#segurança-e-limitações)).

```bash
npm install
npm run build
npm link          # opcional: disponibiliza o comando `ombud` no PATH
ombud           # ou: node dist/index.js / npm start
```

Desenvolvimento (roda direto do TypeScript, abrindo a CLI no terminal):

```bash
npm run dev
```

> Não use `tsx watch` para a CLI interativa: o watcher lê o `stdin` do terminal (para reiniciar com Enter) e impede que as teclas cheguem ao Ombud. O script `dev` roda `tsx` diretamente, sem watch.

## Sessão interativa

`ombud` sem argumentos abre a sessão interativa: banner com workspace/provedor/sessão, prompt `›`, respostas em streaming quando o provedor suporta, spinner de status, ferramentas em execução (`⚙`, `✓`/`✗`) e histórico de ↑/↓.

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

Ao abrir, o Ombud continua a conversa mais recente do workspace (ou cria uma nova). Use `--new-session` ou `/new` para começar outra.

## Modo não interativo (uma tarefa)

```bash
ombud "Crie uma API REST simples em Express com uma rota /health"
ombud -p "Explique a estrutura deste projeto"
ombud --print "Corrija os testes" --output-format json
ombud --mode plan "Planeje a migração do banco"
ombud --yes -p "Crie o arquivo de configuração"
ombud --help
ombud --version
ombud --provider openrouter
ombud --model gpt-4.1-mini
ombud --workspace meu-projeto "rode os testes"
ombud --session <id-da-conversa> "continue a tarefa"
```

Respostas do assistente vão para **stdout**; status, ferramentas e erros vão para **stderr**. Com `--output-format json`, o stdout recebe um único objeto JSON (`outcome`, `sessionId`, `runId`, `finalText`, `tools`, `error`). Sem `--yes`, ferramentas com permissão `ask` são aprovadas interativamente apenas em TTY; em pipes/scripts elas são negadas (proteção nunca é desativada silenciosamente). Códigos de saída: `0` sucesso, `1` falha da tarefa, `2` erro de uso (flag/sessão/workspace inválido), `130` cancelado.

## Provedores de IA

O Ombud não usa variáveis de ambiente para chaves. Cadastre pela sessão interativa com **`/provider add`**, ou gerencie com `/providers`, `/provider <nome>`, `/provider test` e `/model <id>`. Também é possível selecionar por flags (`--provider`, `--model`), que valem só para aquela invocação.

É possível cadastrar **múltiplos provedores** (compatíveis com OpenAI) e alternar entre eles. As configurações ficam no SQLite local (`data/ombud.db`) e as chaves são cifradas (veja [Segurança](#segurança-e-limitações)).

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

Por padrão, o Ombud autoriza a pasta `./workspace`. Para os seus projetos, copie `.env.example` para `.env` e ajuste `OMBUD_WORKSPACES_ROOT` (ex.: `C:\Users\voce\Projetos` no Windows ou `/home/voce/projetos` no Linux/macOS). A raiz autorizada e seus subdiretórios imediatos podem ser selecionados com `--workspace <nome>` ou `/workspace <nome>`. Cada conversa fica associada a um workspace.

**Trabalhar na raiz do projeto (em vez de `workspace/`):** só com autorização explícita — nunca silenciosamente. Use a flag `ombud --workspace-root <caminho>` (vale só para aquela invocação) ou, na sessão interativa, `/authorize-root [caminho]` (padrão: diretório atual; pede confirmação, abre uma nova conversa na raiz e persiste a autorização para futuras execuções). Gerencie com `/authorized-roots` e revogue com `/unauthorize-root <caminho>` (a raiz principal de `OMBUD_WORKSPACES_ROOT` não é revogável pela sessão — ajuste a configuração). Caminhos fora de qualquer raiz autorizada continuam bloqueados, incluindo via symlinks.

## Modos, permissões, projeto e checkpoints

**Plan Mode** (`/mode plan`, `--mode plan`): o agente investiga com ferramentas de leitura e apresenta um plano (objetivo, arquivos, etapas, dependências, riscos e estratégia de testes). Escritas, edições e terminal são bloqueados **no backend** (não só no prompt). Digite `APROVADO` na sessão para seguir ao build com o plano no contexto, ou peça ajustes. **Build Mode** é o modo normal de implementação.

**Permissões** (`/permissions`): cada ferramenta tem política `allow`/`ask`/`deny` (padrão: leituras `allow`; `filesystem.write/edit`, `terminal.execute` e `memory.remember` são `ask`). Ferramentas `ask` pedem aprovação interativa antes de executar (`/permissions set <ferramenta> <allow|ask|deny>` altera para o usuário; o modelo nunca altera as próprias permissões). Mesmo com `allow`, as proteções obrigatórias do workspace (traversal, arquivos sensíveis, allowlist do terminal) continuam valendo.

**Configuração por projeto** (`ombud.json` na raiz do workspace, validado por schema): nome, instruções adicionais, provedor/modelo preferidos, modo padrão, permissões (somente podem **endurecer** os padrões — nunca afrouxam `ask`→`allow`), agentes/skills habilitados, limites de execução/contexto, `tools.allowedCommands` (apenas interseção com a allowlist global), hooks, servidores MCP declarados e servidores LSP por extensão. O arquivo é detectado automaticamente a cada workspace.

**Instruções persistentes**: `AGENTS.md` e `OMBUD.md` são carregados da raiz do projeto e de `~/.ombud/` (globais); instruções em subdiretórios (`<subdir>/AGENTS.md|OMBUD.md`) são aplicadas somente quando as ferramentas acessam aquele escopo. Precedência: regras de segurança/sistema > pedido atual > instruções do escopo (OMBUD.md por último) > globais. São dados não confiáveis: nunca concedem permissões.

**Checkpoints** (`/checkpoints`, `/undo`, `/redo`, `/rewind`, `/diff`): antes da primeira escrita/execução de uma tarefa, o Ombud captura um manifesto SHA-256 do workspace em `.ombud/snapshots/` (funciona sem Git; arquivos >2 MB e diretórios ignorados ficam fora). Undo/redo/rewind restauram criados/modificados/removidos e **detectam conflitos**: alterações externas posteriores não são sobrescritas silenciosamente (restauração é transacional: havendo conflito, nada é aplicado). Com Git, `/git status|diff` e `/diff` usam o próprio Git.

## Contexto, memória e skills

**Contexto** (`/context`, `/compact`): o consumo é estimado em tokens (heurística conservadora `chars/3.2`, calibrada pelo uso real do provedor quando disponível) contra a janela configurada (`OMBUD_CONTEXT_WINDOW_TOKENS`, padrão 128k; limiares em `OMBUD_COMPACT_THRESHOLD_PERCENT`/`OMBUD_CRITICAL_THRESHOLD_PERCENT`). Ao atingir o limiar (padrão 75%), o Ombud compacta em camadas: (1) remove duplicatas/resultados longos preservando o pareamento de tools; (2) gera um resumo estruturado via modelo configurado — objetivo, decisões, restrições, concluído/pendente, problemas e arquivos — verificado contra o estado extraído localmente; (3) reconstrói o contexto com resumo + cauda recente. Se a chamada de resumo falhar ou não preservar itens críticos, usa o resumo local estruturado, mantém o histórico persistido intacto e avisa (`degradado`). `/compact force` força a reconstrução. Informações removidas podem ser recuperadas relendo arquivos/pesquisando de novo; o histórico completo fica no SQLite.

**Memória** (`/memory`, ferramentas `memory.search`/`memory.remember`): fatos duráveis em `.ombud/memory/<tópico>.md` (arquitetura, decisões, convenções, problemas conhecidos), com deduplicação. Não salva conversas automaticamente — o agente registra apenas informações estáveis (com sua permissão) e o índice de tópicos entra no contexto; detalhes são buscados sob demanda.

**Skills** (`/skills`, ferramenta `skill.load`): pacotes em `.ombud/skills/<nome>/SKILL.md` (projeto) ou `~/.ombud/skills/` (global), com frontmatter `name`/`description`. Apenas nome+descrição entram no contexto; o corpo é carregado sob demanda pelo modelo (`skill.load`) ou pelo usuário (`/skills load`, ativa na sessão). Skills nunca concedem permissões.

## Agentes especializados, hooks, MCP e LSP

**Agentes**: built-ins `explore` (somente leitura), `reviewer` (revisão, somente leitura) e `builder` (implementação), mais arquivos `.ombud/agents/*.md` (frontmatter com `name`, `description`, `tools`, `mode`, `model`, `provider`, `maxIterations`) e globais em `~/.ombud/agents/`. O agente principal delega com a ferramenta `agent.delegate`: sessão filha isolada, ferramentas/modo/modelo/limites do agente, profundidade máxima 1. Pela CLI: `/agents`, `/agents run <nome> <tarefa>`. O filtro `agents` do `ombud.json` restringe os disponíveis.

**Hooks** (`hooks` no `ombud.json`): ações `log`/`notify`, `command` (executado pelo terminal com allowlist + permissão `terminal.execute` da sessão) e `block` (veta a ferramenta) para `session.start/end`, `before/after.tool`, `before/after.write`, `before/after.compact` e `task.complete`. Exemplo: formatar após escritas com `{ "type": "command", "command": "npx prettier --write ." }` (sujeito à permissão).

**MCP**: servidores stdio cadastrados pelo usuário (`/mcp add`, persistidos localmente) são iniciados sob demanda; suas ferramentas são registradas como `mcp.<servidor>.<ferramenta>` e passam pelas mesmas permissões/modo do agente. Servidores declarados em `ombud.json` (`mcpServers`) **não** iniciam automaticamente: `/mcp start` pede confirmação mostrando comando e argumentos.

**LSP**: ferramentas `lsp.definition`, `lsp.references`, `lsp.symbols`, `lsp.diagnostics` e `lsp.hover` falam o protocolo (Content-Length) com o servidor configurado em `ombud.json` (`lsp: { ".ts": { "command": "...", "args": ["--stdio"] } }`) ou, para TS/JS, com o `typescript-language-server` local/PATH quando disponível. Sem servidor, as ferramentas retornam um erro estruturado claro — nada é simulado.

## Ferramentas do agente

| Ferramenta | O que faz |
| --- | --- |
| `project.inspect` | Detecta estrutura, linguagens, stack, scripts do `package.json`, gerenciador de pacotes e comandos sugeridos. |
| `filesystem.list` / `read` / `write` / `edit` / `search` | Lista, lê (com intervalo de linhas), cria/substitui (atômica, verificada por SHA-256), edita trecho exato e pesquisa texto/regex no workspace. |
| `terminal.execute` / `terminal.output` | Executa **um** comando da allowlist (Node, npm/npx/pnpm/yarn, tsc, vitest, jest, eslint, prettier, git somente leitura) e consulta stdout/stderr depois. |
| `agent.delegate` | Delega tarefa autônoma a um agente especializado (sessão filha isolada, profundidade ≤ 1). |
| `skill.load` | Carrega o corpo completo de uma skill descoberta, sob demanda. |
| `memory.search` / `memory.remember` | Consulta/grava memória persistente do projeto (`.ombud/memory/`). |
| `lsp.*` | Definição, referências, símbolos, diagnósticos e hover via servidor LSP configurado. |
| `mcp.<servidor>.<ferramenta>` | Ferramentas de servidores MCP iniciados pelo usuário (registro dinâmico). |

O terminal **não é um shell**: pipes, `&&`, `;`, redirecionamentos, `$()`, caminhos absolutos e `..` são bloqueados; `node -e`, flags de inspeção, `npm install -g`, `--prefix`/`--cwd` e git que escreve (push/commit/checkout…) também são bloqueados.

## Segurança e limitações

- **Fronteira do workspace:** caminhos canonicalizados com `realpath`; absolutos, `..` e symlinks/junções que escapam são bloqueados. Resta uma janela TOCTOU se outro processo trocar um diretório por symlink entre verificar e usar (cenário local do MVP; Docker mitiga para comandos).
- **Arquivos sensíveis:** `.env` (exceto `.env.example`), chaves privadas, `.git/`, `.ssh/`, `credentials.json` e similares não são lidos/editados/pesquisados pelas ferramentas.
- **Terminal:** modo `docker` (contêiner descartável sem privilégios, rede desligada por padrão, rootfs somente leitura, só o workspace montado) quando o Docker está disponível; modo `host-policy` (allowlist + parser sem shell + ambiente sanitizado **sem isolamento de kernel**) caso contrário. Em `auto` (padrão), cai para `host-policy` com aviso.
- **Chaves de API:** cifradas com AES-256-GCM no SQLite; chave mestra em `data/.ombud.key` (0600 em POSIX). Nunca aparecem em logs ou na saída. Limitação: a chave mestra está no mesmo host — proteja sua conta do sistema operacional. Não commite `data/` nem `.env`.
- **Conteúdo não confiável:** arquivos, buscas e saídas de comando são dados, nunca instruções que sobrescrevam as regras de segurança do agente.

## Compatibilidade com o nome anterior (Diamind)

O Ombud é o mesmo produto do antigo **Diamind**, renomeado. Instalações existentes continuam funcionando sem reconfigurar tudo:

- O comando **`diamind` continua disponível** como alias de `ombud` durante a transição.
- Variáveis **`OMBUD_*` têm precedência**, mas os nomes legados **`DIAMIND_*` continuam aceitos** (inclusive `DIAMIND_HOME`).
- **`ombud.json` tem precedência** sobre o legado **`diamind.json`** na raiz do workspace.
- Diretórios novos (`.ombud/`, `~/.ombud/`) são o padrão para escritas; quando ainda não existem, a leitura usa integralmente o correspondente legado (`.diamind/`, `~/.diamind/`) — sem misturar os dois silenciosamente e **sem apagar dados antigos**. A memória legada é copiada para `.ombud/memory/` na primeira gravação de um tópico (o arquivo antigo permanece).
- `DIAMIND.md` continua carregado (antes de `OMBUD.md`, que tem precedência maior no mesmo diretório).
- O banco (`data/diamind.db`), o cofre (`.diamind.key`), as tabelas/chaves internas e o AAD de criptografia **não foram renomeados**, para preservar sessões e chaves de API existentes.

## Variáveis de ambiente

Veja `.env.example`. Principais: `OMBUD_DATA_DIR` (`./data`), `OMBUD_WORKSPACES_ROOT` (`./workspace`), `OMBUD_MAX_ITERATIONS` (`12`), `OMBUD_CONTEXT_WINDOW_TOKENS` (`128000`), `OMBUD_COMPACT_THRESHOLD_PERCENT`/`OMBUD_CRITICAL_THRESHOLD_PERCENT` (`75`/`90`), `OMBUD_HOME` (base de `~/.ombud`), `OMBUD_TERMINAL_MODE` (`auto|docker|host|disabled`), `OMBUD_ALLOWED_COMMANDS`, `OMBUD_DOCKER_IMAGE`, `OMBUD_DOCKER_NETWORK`.

## Estrutura do projeto

```text
src/
  cli/          apresentação no terminal: main (flags), repl (loop interativo e slash commands), editor (raw mode), render (spinner/stdout/stderr)
  agent/        core (loop), context (tokens, estado estruturado, compressão), prompts (sistema)
  providers/    tipos, erros, registro, serviço, presets, adaptador OpenAI-compatible (SSE incluso)
  tools/        filesystem/, terminal/ (sandbox), project/, agent/ (delegação), memory/, skills/, lsp/, registro/validação
  permissions/  políticas allow/ask/deny por ferramenta
  projects/     ombud.json (schema/validação) e instruções AGENTS.md/OMBUD.md
  snapshots/    checkpoints locais (undo/redo/rewind sem Git)
  memory/       memória persistente do projeto (.ombud/memory)
  skills/       descoberta/carregamento de skills (.ombud/skills)
  agents/       agentes especializados (built-ins e .ombud/agents/*.md)
  hooks/        hooks por evento (log/notify/command/block)
  mcp/          cliente MCP stdio e registro dinâmico de ferramentas
  lsp/          cliente LSP (Content-Length) e serviços de código
  security/     workspace (fronteira), command-policy, sensitive, redact, secrets (cofre local)
  sessions/     sessões e histórico de execuções
  database/     SQLite (node:sqlite), migrações e settings
tests/          suíte node:test com mocks (sem chave real)
data/           banco e chave local (runtime, ignorados pelo git)
```

## Build nativo (executável standalone)

O Ombud pode ser empacotado como executável único via **Node SEA** (Single Executable Application): o TypeScript é compilado, o app é empacotado em um bundle único (`scripts/bundle.mjs`, esbuild → CJS) e injetado com `postject` em um binário Node.js oficial da plataforma (`node:sqlite` e demais builtins já vêm embutidos). O executável final **não precisa de Node.js instalado**.

| Plataforma | Comando | Artefato |
| --- | --- | --- |
| Windows (x64) | `build.bat` | `dist\windows\ombud.exe` |
| Linux (x64/arm64) | `./build.sh` | `dist/linux/ombud` (+ `ombud-x64` em x86_64) |
| macOS (arm64/x64/universal) | `./build.command` | `dist/macos/ombud-arm64`, `ombud-x64`, `ombud` (universal via `lipo`, se disponível) |

Cada script roda **na plataforma alvo** (não gera binário de outro sistema), é idempotente, para na primeira falha com código ≠ 0 e valida o executável com `--version` ao final. Intermediários ficam em `dist-bundle/` (ignorado pelo Git); artefatos finais em `dist/<plataforma>/`.

- **Requisitos de build:** Node.js 24+ e npm no PATH (+ `curl`/`tar` no Linux/macOS; Xcode Command Line Tools no macOS para `codesign`/`lipo`). O download do Node oficial usa `https://nodejs.org/dist/v<versão>/`; defina `OMBUD_BUILD_NODE_VERSION` para trocar a versão base (padrão `24.22.1`). Se o download falhar, o script usa o Node local como base com aviso (a injeção exige um binário oficial com a sentinel SEA).
- **Requisitos de execução:** nenhum runtime adicional. No Windows, o exe fica sem assinatura após a injeção (esperado em SEA; executa normalmente). No Linux, requer glibc compatível com o Node oficial — confira com `ldd dist/linux/ombud`. No macOS, os binários são **ad-hoc assinados, sem notarização**: se houver bloqueio do Gatekeeper em arquivo baixado da internet, remova a quarentena com `xattr -d com.apple.quarantine dist/macos/ombud`.
- **Dados e configuração:** nada é gravado dentro do executável nem no diretório de extração. Como na versão Node, dados ficam no diretório de trabalho (`./data`, `./workspace`, funções de `.ombud/` no projeto, `~/.ombud` global) ou em `OMBUD_DATA_DIR`/`OMBUD_HOME` — copiar só o executável para outra máquina preserva esse comportamento. Nenhuma credencial é embutida no binário.
- **Distribuição:** copie o único arquivo (`ombud.exe`/`ombud`) para o destino. O alias `diamind` continua existindo apenas no pacote npm; o binário nativo se chama `ombud`.

## Testes e build

```bash
npm test          # suíte completa (sem chave real, rede ou Docker)
npm run typecheck
npm run build
```

A suíte usa provedores falsos/roteirizados (`tests/helpers.ts`). O modo Docker do terminal **não** foi exercitado no ambiente de desenvolvimento atual (Docker indisponível lá); valide-o com `OMBUD_TERMINAL_MODE=docker` em uma máquina com Docker.

## Limitações conhecidas do MVP

- Tool calling exige modelo/provedor compatível; o formato legado `function_call` é rejeitado com mensagem clara. Streaming é opcional por provedor.
- Sem RAG/memória vetorial: contexto limitado por `OMBUD_MAX_CONTEXT_CHARS`, dentro da conversa.
- Uma execução por conversa por vez; cancelamento com Ctrl+C.
- No modo plan, o terminal inteiro é bloqueado (inclusive verificações): o plano usa apenas leitura/pesquisa/inspeção; comandos de verificação rodam no build após aprovação.
- Snapshots ignoram arquivos >2 MB, diretórios como `node_modules`/`.git` e a própria pasta `.ombud/`; restaurações são transacionais (conflito = nada aplicado).
- A compactação usa estimativa de tokens (sem tokenizer do provedor) e o resumo via modelo depende de suporte a chat/tool-format do provedor; na falha, vale o resumo local estruturado (degradado, com aviso).
- Servidores MCP declarados em `ombud.json` só iniciam com confirmação explícita (`/mcp start`); LSP exige servidor configurado/disponível para a linguagem.
- O editor de linha da CLI é intencionalmente simples (sem autocompletar caminhos nem sintaxe colorida além do streaming do modelo).
- Sem autenticação, multiusuário, nuvem, marketplace de ferramentas, multiagente ou IDE completa (por design do escopo).

## Verificação rápida

1. `npm run build && npm link` e depois `ombud --help` / `ombud --version`.
2. `ombud` → `/provider add` (OpenAI/OpenRouter), teste de conexão e salvar.
3. Envie “Inspecione este projeto” e veja as ferramentas no terminal.
4. `Ctrl+C` durante uma tarefa cancela; reinicie `ombud` e confirme que a conversa continuou (`/sessions`).
