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

Ao abrir, o Diamind continua a conversa mais recente do workspace (ou cria uma nova). Use `--new-session` ou `/new` para começar outra.

## Modo não interativo (uma tarefa)

```bash
diamind "Crie uma API REST simples em Express com uma rota /health"
diamind --help
diamind --version
diamind --provider openrouter
diamind --model gpt-4.1-mini
diamind --workspace meu-projeto "rode os testes"
diamind --session <id-da-conversa> "continue a tarefa"
```

Respostas do assistente vão para **stdout**; status, ferramentas e erros vão para **stderr**. Códigos de saída: `0` sucesso, `1` falha da tarefa, `2` erro de uso (flag/sessão/workspace inválido), `130` cancelado.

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

## Ferramentas do agente

| Ferramenta | O que faz |
| --- | --- |
| `project.inspect` | Detecta estrutura, linguagens, stack, scripts do `package.json`, gerenciador de pacotes e comandos sugeridos. |
| `filesystem.list` / `read` / `write` / `edit` / `search` | Lista, lê (com intervalo de linhas), cria/substitui (atômica, verificada por SHA-256), edita trecho exato e pesquisa texto/regex no workspace. |
| `terminal.execute` / `terminal.output` | Executa **um** comando da allowlist (Node, npm/npx/pnpm/yarn, tsc, vitest, jest, eslint, prettier, git somente leitura) e consulta stdout/stderr depois. |

O terminal **não é um shell**: pipes, `&&`, `;`, redirecionamentos, `$()`, caminhos absolutos e `..` são bloqueados; `node -e`, flags de inspeção, `npm install -g`, `--prefix`/`--cwd` e git que escreve (push/commit/checkout…) também são bloqueados.

## Segurança e limitações

- **Fronteira do workspace:** caminhos canonicalizados com `realpath`; absolutos, `..` e symlinks/junções que escapam são bloqueados. Resta uma janela TOCTOU se outro processo trocar um diretório por symlink entre verificar e usar (cenário local do MVP; Docker mitiga para comandos).
- **Arquivos sensíveis:** `.env` (exceto `.env.example`), chaves privadas, `.git/`, `.ssh/`, `credentials.json` e similares não são lidos/editados/pesquisados pelas ferramentas.
- **Terminal:** modo `docker` (contêiner descartável sem privilégios, rede desligada por padrão, rootfs somente leitura, só o workspace montado) quando o Docker está disponível; modo `host-policy` (allowlist + parser sem shell + ambiente sanitizado **sem isolamento de kernel**) caso contrário. Em `auto` (padrão), cai para `host-policy` com aviso.
- **Chaves de API:** cifradas com AES-256-GCM no SQLite; chave mestra em `data/.diamind.key` (0600 em POSIX). Nunca aparecem em logs ou na saída. Limitação: a chave mestra está no mesmo host — proteja sua conta do sistema operacional. Não commite `data/` nem `.env`.
- **Conteúdo não confiável:** arquivos, buscas e saídas de comando são dados, nunca instruções que sobrescrevam as regras de segurança do agente.

## Variáveis de ambiente

Veja `.env.example`. Principais: `DIAMIND_DATA_DIR` (`./data`), `DIAMIND_WORKSPACES_ROOT` (`./workspace`), `DIAMIND_MAX_ITERATIONS` (`12`), `DIAMIND_TERMINAL_MODE` (`auto|docker|host|disabled`), `DIAMIND_ALLOWED_COMMANDS`, `DIAMIND_DOCKER_IMAGE`, `DIAMIND_DOCKER_NETWORK`.

## Estrutura do projeto

```text
src/
  cli/          apresentação no terminal: main (flags), repl (loop interativo e slash commands), editor (raw mode), render (spinner/stdout/stderr)
  agent/        core (loop), context (montagem de contexto), prompts (sistema)
  providers/    tipos, erros, registro, serviço, presets, adaptador OpenAI-compatible (SSE incluso)
  tools/        filesystem/, terminal/ (sandbox), project/, registro/validação
  security/     workspace (fronteira), command-policy, sensitive, redact, secrets (cofre local)
  sessions/     sessões e histórico de execuções
  database/     SQLite (node:sqlite) e migrações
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
- O editor de linha da CLI é intencionalmente simples (sem autocompletar caminhos nem sintaxe colorida além do streaming do modelo).
- Sem autenticação, multiusuário, nuvem, marketplace de ferramentas, multiagente ou IDE completa (por design do escopo).

## Verificação rápida

1. `npm run build && npm link` e depois `diamind --help` / `diamind --version`.
2. `diamind` → `/provider add` (OpenAI/OpenRouter), teste de conexão e salvar.
3. Envie “Inspecione este projeto” e veja as ferramentas no terminal.
4. `Ctrl+C` durante uma tarefa cancela; reinicie `diamind` e confirme que a conversa continuou (`/sessions`).
