# Vale a Pena? — Buscador de Ofertas (Mercado Livre)

Site estático pronto para hospedagem **100% gratuita no GitHub Pages**. No momento exibe apenas ofertas selecionadas do **Mercado Livre** em uma interface única, com filtros por loja, categoria, desconto, preço e busca. **Shopee e Amazon estão temporariamente desativadas** até a configuração das APIs/afiliados delas.

As ofertas do Mercado Livre são coletadas por **OAuth 2.0 (Authorization Code, Server side)** em `scripts/ml-auth.mjs` + `scripts/fetch-ml.mjs`, gravadas em arquivos estáticos e exibidas pelo site. **O navegador nunca chama a API do Mercado Livre** e nenhum segredo vai para o front-end.

Instagram oficial: **[@_vale.a.pena_](https://www.instagram.com/_vale.a.pena_/)**  
**CEOS:** Leonardo Schneider Tomaz, Leandro Tomaz

---

## Estrutura de arquivos

```text
├── index.html                        # Site completo (visual escuro + laranja + cards)
├── callback.html                     # Página estática de callback do OAuth do Mercado Livre
├── assets/
│   ├── logo.png                      # Logo oficial
│   └── favicon.png                   # Ícone da aba
├── data/
│   ├── ofertas.json                  # (desativado) Ofertas Shopee/Amazon/manuais (coletor Python)
│   ├── manual_ofertas.json           # (desativado) Ofertas cadastradas à mão (Shopee/Amazon)
│   ├── ofertas-ml.json               # Ofertas do Mercado Livre (fonte da verdade, com price_history)
│   ├── ofertas-ml.js                 # Snapshot das ofertas ML para abrir o site via file://
│   └── historico-ml.json             # Histórico diário de preços por produto (até 180 dias)
├── scripts/
│   ├── ml-auth.mjs                   # OAuth 2.0 Mercado Livre (CLI + módulo)
│   ├── ml-token-store.mjs            # Criptografa/descriptografa o token (AES-256-GCM + scrypt)
│   ├── ml-token.enc.json             # Token do ML criptografado (criado após o login; seguro para commit)
│   ├── fetch-ml.mjs                  # Coletor Mercado Livre -> data/ofertas-ml.json + .js + historico-ml.json
│   ├── coletar_ofertas.py            # (desativado) Coletor Python (Shopee + Amazon + manuais)
│   ├── config.json                   # Termos monitorados e limites
│   └── requirements.txt              # (desativado) Dependência do Python (requests)
├── .env.example                      # Modelo de configuração do Mercado Livre (sem segredos)
├── .github/workflows/
│   └── atualizar-ofertas.yml         # Automação no GitHub Actions (a cada 5 min)
├── .nojekyll                         # Garante leitura correta de pastas no GitHub Pages
└── README.md
```

Requisitos para os scripts do Mercado Livre: **Node.js 18+** (sem dependências externas). O coletor Python usa Python 3.12 + `requests`.

---

## Rodar o site localmente

- **Abrindo direto (file://):** dê dois cliques em `index.html`. O navegador bloqueia `fetch()` de arquivos locais, então o site usa o snapshot `data/ofertas-ml.js`. As 14 ofertas do Mercado Livre aparecem normalmente.
- **Via HTTP local (recomendado para testar como em produção):**
  ```bash
  python -m http.server 8000
  # abra http://localhost:8000
  ```
  Via HTTP local o site busca `data/ofertas-ml.json` atualizado e usa o `.js` apenas como reserva. Em produção (GitHub Pages/domínio próprio) o site busca primeiro o JSON direto do repositório (`raw.githubusercontent.com`), para refletir o commit do workflow a cada 5 min sem depender do rebuild do Pages; se falhar, usa o `data/ofertas-ml.json` do Pages e, por último, o snapshot `.js`.

Sempre que `data/ofertas-ml.json` for editado à mão (ex.: para preencher `affiliate_url`), rode:

```bash
node scripts/fetch-ml.mjs --sync-js
```

para regenerar `data/ofertas-ml.js` (não chama a API).

---

## Mercado Livre — deixar a coleta real funcionando

Sem credenciais de um aplicativo do Mercado Livre e sem a autorização de uma conta administradora **não é possível obter ofertas ao vivo** (a API responde 401/403). O fluxo completo é:

### 1. Criar o aplicativo no DevCenter

1. Acesse **<https://developers.mercadolivre.com.br/devcenter>** com a conta **administradora** da conta Mercado Livre (operadores/colaboradores não podem autorizar; usuários de teste não podem criar aplicativos).
2. Em **Minhas aplicações → Criar nova aplicação**, preencha o formulário (sugestões prontas):
   - **Nome:** `Vale a Pena Ofertas` (precisa ser único no site)
   - **Nome curto:** `vale-a-pena` (vira parte da URL do app)
   - **Descrição (até 150 caracteres):** `Buscador de ofertas do Mercado Livre para o site vale-a-pena.github.io.`
   - **Logo:** `assets/logo.png` (PNG 512×512, 346 KB — limite 1 MB)
   - **Propósito da solução:** `Pessoal` (ou `Negócios`, se preferir tratar como projeto comercial)
   - **Quantidade de usuários:** a menor faixa disponível (o site usa apenas a sua conta)
   - **Uso previsto / O que o aplicativo fará (até 200 caracteres):** `Exibe ofertas publicas do Mercado Livre no site vale-a-pena.github.io, atualizando precos e descontos a cada 5 minutos.`
   - **Link de demonstração:** `https://vale-a-pena.github.io`
   - **É aplicativo de teste:** deixe desmarcado (a conta que vai autorizar é real).
3. Na etapa **Configuração e permissões**:
   - **URIs de redirecionamento:** cadastre um endereço **HTTPS** (o DevCenter exige HTTPS). Use a página de callback deste projeto:
     ```text
     https://vale-a-pena.github.io/callback.html
     ```
     Se o formulário recusar endereços com caminho e exigir apenas a raiz do domínio, cadastre `https://vale-a-pena.github.io` e troque `ML_REDIRECT_URI` no `.env` para `https://vale-a-pena.github.io` — nesse caso o próprio site exibe o painel de copiar a URL de retorno. (Os dois `redirect_uri` precisam ser **idênticos** ao cadastrado.)
   - **Permissões funcionais:** habilite **Leitura e escrita** (inclui leitura); a permissão **Usuários** já vem ativa por padrão. O `offline_access` é pedido no login.
   - **PKCE:** se marcar/deixar habilitado no app, use `ML_PKCE=1` (ou `--pkce`); se não estiver habilitado, deixe `ML_PKCE=0` (`--no-pkce`, padrão do `.env.example`).
   - **Configuração de notificações:** não é necessária para o coletor; pode deixar em branco.
4. Aceite os **Termos e Condições** e a **Declaração de Privacidade**, conclua a verificação de segurança e envie.
5. **Aguarde a revisão:** segundo a documentação oficial (dez/2026), a aplicação fica na aba **Em revisão** por até **3 dias úteis** e, enquanto estiver em revisão, os fluxos de login e emissão de tokens retornam erro. Quando ela aparecer em **Produção** (habilitada), copie o **App ID** (Client ID) e a **Secret Key** (Client Secret). Se for rejeitada, crie uma nova preenchendo o formulário com o máximo de detalhes (os motivos não são informados).

> O `redirect_uri` enviado no login precisa ser **idêntico** ao cadastrado no app. Se o seu app aceitar `http://localhost:8787/callback`, também é possível usar o modo local (`node scripts/ml-auth.mjs login`), que sobe um servidor temporário em loopback.

### 2. Configurar o `.env`

```bash
cp .env.example .env
```

Edite `.env` (já ignorado pelo git):

```dotenv
ML_CLIENT_ID=seu_app_id
ML_CLIENT_SECRET=seu_client_secret
ML_REDIRECT_URI=https://vale-a-pena.github.io/callback.html
ML_SCOPE=offline_access read write
ML_PKCE=0
```

Confira o diagnóstico:

```bash
node scripts/ml-auth.mjs doctor
```

### 3. Autorizar (login OAuth)

```bash
node scripts/ml-auth.mjs login --manual
```

1. O comando imprime a **URL de autorização** do Mercado Livre. Abra-a no navegador.
2. Entre com a conta administradora e autorize o aplicativo.
3. O Mercado Livre redireciona para `https://vale-a-pena.github.io/callback.html?code=...&state=...` (ou para a raiz, `https://vale-a-pena.github.io/?code=...&state=...`, se foi esse o `redirect_uri` cadastrado — nesse caso o próprio site abre o mesmo painel).
4. A página mostra a **URL completa** e um botão **Copiar URL completa**.
5. Cole essa URL no terminal quando o comando pedir. O script valida origem, caminho e `state`, troca o `code` por tokens e salva em `scripts/ml-auth.local.json` (permissão restrita, ignorado pelo git).

Se o seu aplicativo permitir `http://localhost:8787/callback`, rode `node scripts/ml-auth.mjs login` (sem `--manual`): o navegador abre sozinho e o servidor local recebe o callback.

Depois do login, criptografe o token para uso no GitHub Actions (o arquivo gerado pode ser commitado com segurança):

```bash
node scripts/ml-token-store.mjs encrypt
# gera scripts/ml-token.enc.json (AES-256-GCM; chave derivada do ML_CLIENT_SECRET via scrypt)

node scripts/ml-token-store.mjs decrypt   # restaura o token local a partir do arquivo criptografado
```

O `scripts/ml-token.enc.json` **não** contém tokens em texto puro: sem o `ML_CLIENT_SECRET` (que fica só no GitHub Secrets e no `.env` local) o conteúdo é inutilizável. Se você trocar/rotacionar o `ML_CLIENT_SECRET` no DevCenter, refaça o login local e rode `encrypt` novamente.

### 4. Coletar as ofertas

```bash
node scripts/fetch-ml.mjs
```

O coletor:

- usa o token salvo, renovando automaticamente via `refresh_token` quando expirado (e repete a busca uma vez em caso de 401);
- busca os termos de `scripts/config.json` (ou os termos passados por argumento);
- grava `data/ofertas-ml.json`, `data/ofertas-ml.js` e `data/historico-ml.json` (1 ponto de preço por dia por produto, até 180 dias, preservando produtos mesmo quando saem da busca);
- embute o `price_history` em cada oferta para alimentar o gráfico nos cards e no modal de detalhes (ajudando a identificar descontos reais, preços estáveis ou subidas antes do "desconto");
- preserva `affiliate_url` já preenchido (casado por `id` ou, na falta dele, por `permalink`);
- se nada funcionar ou nenhuma oferta for aproveitada, **mantém os arquivos atuais intactos** e sai com código 1.

Exemplos:

```bash
node scripts/fetch-ml.mjs "air fryer" "fone bluetooth" --limit=10 --min-discount=0
node scripts/fetch-ml.mjs --sync-js   # só regenera o snapshot JS a partir do JSON
```

**Estratégia de endpoints (2026):** o coletor tenta primeiro `/sites/MLB/search?q=...&limit=...`. Se essa busca retornar **HTTP 403** (bloqueio `PolicyAgent`, comum em 2026), ele cai automaticamente para `/products/search?site_id=MLB&status=active&q=...` e complementa cada produto com `/products/{id}` (`buy_box_winner` + `pictures`). Produtos sem preço disponível são ignorados. Se os dois caminhos falharem, os dados anteriores são preservados.

### Comandos do `ml-auth.mjs`

| Comando | O que faz |
| --- | --- |
| `node scripts/ml-auth.mjs doctor` | Diagnostica `.env`, credenciais, `redirect_uri`, PKCE e token (sem expor segredos) |
| `node scripts/ml-auth.mjs login [--manual] [--no-browser] [--pkce\|--no-pkce] [--scope=...] [--redirect-uri=...]` | Fluxo Authorization Code completo |
| `node scripts/ml-auth.mjs refresh` | Troca o `refresh_token` (uso único) por um novo par de tokens |
| `node scripts/ml-auth.mjs status` | Mostra usuário, escopo, validade e presença de `refresh_token` (mascarado) |
| `node scripts/ml-auth.mjs logout` | Remove o token local (não revoga a autorização no Mercado Livre) |

Variáveis aceitas (ambiente ou `.env`): `ML_CLIENT_ID`, `ML_CLIENT_SECRET`, `ML_REDIRECT_URI`, `ML_SCOPE`, `ML_PKCE`, `ML_TOKEN_FILE`, `ML_ACCESS_TOKEN` (Bearer avulso, sem renovação; tem prioridade), `ML_AUTH_URL` e `ML_OAUTH_URL` (sobrescritas para testes), `ML_API_URL` (endpoint de busca do `fetch-ml`; o fallback usa o mesmo origin).

### Erros comuns

| Erro | Causa provável | O que fazer |
| --- | --- | --- |
| `invalid_client` | `client_id`/`client_secret` errados ou de apps diferentes | Confira `ML_CLIENT_ID` e `ML_CLIENT_SECRET` no `.env` |
| `invalid_grant` | `code` expirado/reutilizado, `redirect_uri` diferente do cadastrado ou `refresh_token` já usado | Refaça `login --manual`; confira o `ML_REDIRECT_URI` idêntico ao DevCenter |
| `redirect_uri` inválido / `invalid_request` | URL de retorno não confere | Cadastre exatamente o mesmo valor no app e no `.env` |
| `access_denied` | Autorização cancelada na tela do Mercado Livre | Rode o login novamente e autorize |
| `invalid_scope` | Escopo não permitido para o app | Use `offline_access read write` ou deixe `ML_SCOPE` vazio |
| `forbidden` (403 PolicyAgent) | Endpoint bloqueado por política ou token sem permissão | O `fetch-ml` tenta o fallback `/products/search`; se persistir, verifique permissões do app e tente mais tarde |
| `local_rate_limited` (429) | Muitas requisições | Aguarde alguns segundos e tente de novo |
| `unauthorized_client` / `invalid_operator_user_id` | Quem autorizou não é administrador ou o app não tem o grant | Autorize com a conta administradora; revise as configurações do app |
| `Não foi possível descriptografar o token` | `ML_CLIENT_SECRET` diferente do usado ao criptografar, arquivo adulterado ou ausente | Confira o secret; se trocou o secret no DevCenter, refaça o login local e `node scripts/ml-token-store.mjs encrypt` |
| `ML_ACCESS_TOKEN` expirado | Bearer avulso não renova | Faça login OAuth ou defina um token novo |

### Segurança

- `.env` e `scripts/**/*.local.json` estão no `.gitignore` — **nunca** commite esses arquivos.
- O arquivo de token é gravado com permissão `0600` e escrito de forma atômica.
- `logout` remove apenas o arquivo local. Para revogar de fato, use **Administrar Permissões** no painel Meus Aplicativos do Mercado Livre.
- O `refresh_token` é de **uso único**: cada renovação devolve um novo, que é salvo automaticamente no lugar do anterior.
- O `scripts/ml-token.enc.json` é criptografado com AES-256-GCM e chave derivada do `ML_CLIENT_SECRET` (scrypt, salt/IV aleatórios por gravação). Ainda assim, trate-o como sensível: quem tiver o arquivo **e** o `ML_CLIENT_SECRET` tem acesso ao refresh token.

---

## GitHub Actions + Mercado Livre

O workflow `.github/workflows/atualizar-ofertas.yml` roda **a cada 5 minutos** (`cron: '*/5 * * * *'`) para buscar novas ofertas do Mercado Livre. Esse é o intervalo mínimo permitido pelo agendamento do GitHub Actions. Para ativar, cadastre em **Settings → Secrets and variables → Actions**:

| Secret | Valor |
| --- | --- |
| `ML_CLIENT_ID` | App ID do aplicativo (obrigatório) |
| `ML_CLIENT_SECRET` | Secret Key do aplicativo (obrigatório; também é a chave que descriptografa o token) |
| `ML_REFRESH_TOKEN` | Opcional: usado só no primeiro bootstrap se `scripts/ml-token.enc.json` ainda não existir |

Não é mais necessário `GH_PAT`. O workflow descriptografa `scripts/ml-token.enc.json` em um arquivo local temporário do runner, roda o coletor (que renova o `access_token`/`refresh_token` via OAuth), criptografa de volta o token rotacionado e commita apenas o que mudou (`data/ofertas-ml.json`, `data/ofertas-ml.js`, `data/historico-ml.json`, `scripts/ml-token.enc.json`) usando o `GITHUB_TOKEN` nativo (`permissions: contents: write`). O token em texto puro é sempre apagado do runner no último passo (`if: always()`).

> Como o `GITHUB_TOKEN` não dispara novos builds do GitHub Pages, o `index.html` em produção busca o JSON direto de `raw.githubusercontent.com` (com cache de até ~5 min); assim as ofertas novas aparecem sem precisar de rebuild do Pages.

Se `ML_CLIENT_ID`/`ML_CLIENT_SECRET` não estiverem configurados, a etapa do Mercado Livre é ignorada de propósito e o workflow termina com sucesso sem alterar nada. Se você preferir não usar o workflow para o ML, basta rodar `node scripts/fetch-ml.mjs` localmente e commitar `data/ofertas-ml.json` + `data/ofertas-ml.js` + `data/historico-ml.json`.

O workflow só faz commit quando os arquivos mudam, e usa `concurrency` para não ter duas execuções simultâneas consumindo o mesmo `refresh_token`. Ele também está pronto para a volta da Shopee/Amazon (ver seção abaixo), mas hoje atualiza somente o Mercado Livre.

**Limites importantes do cron de 5 minutos:**

- O GitHub não garante pontualidade: em horários de pico a execução pode atrasar (normalmente alguns minutos, às vezes mais). O intervalo mínimo real fica em torno de 5–15 min.
- Em repositório **público** o Actions é gratuito (ilimitado para runners padrão). Em repositório **privado**, cada execução consome minutos do plano gratuito (2.000 min/mês) e 288 execuções/dia estouram rapidamente a cota — use repositório público ou aumente o intervalo.
- 288 execuções/dia fazem 288 buscas por termo (8 termos no `scripts/config.json`). Se a API do Mercado Livre responder `429 local_rate_limited`, o coletor aguarda e tenta de novo; se os bloqueios aumentarem, aumente o intervalo do cron.
- Em repositório público, agendamentos podem ser desativados pelo GitHub após 60 dias sem atividade no repositório; um commit do próprio workflow conta como atividade.

**Cupons:** a API pública do Mercado Livre não expõe códigos de cupom de comprador (cupons são campanhas de vendedor via `/seller-promotions`, que exigem token de vendedor). Por isso o site não lista códigos de cupom do ML — o modal de Cupons explica que eles aparecem na página do produto/fechamento da compra. Cupons da Shopee/Amazon voltam junto com as APIs delas.

---

## Shopee e Amazon (temporariamente desativadas)

A interface e o workflow atuais exibem/coletam **apenas Mercado Livre**. Os arquivos da Shopee/Amazon foram mantidos no repositório para reaproveitar quando as APIs/afiliados forem liberados:

- `scripts/coletar_ofertas.py`, `scripts/requirements.txt`, `scripts/config.json`
- `data/manual_ofertas.json` e `data/ofertas.json`

Para reativar depois:

1. Cadastre os secrets da Shopee (`SHOPEE_APP_ID`, `SHOPEE_APP_SECRET`, `SHOPEE_API_URL`) e da Amazon (`AMAZON_ACCESS_KEY`, `AMAZON_SECRET_KEY`, `AMAZON_PARTNER_TAG`, `AMAZON_API_HOST`, `AMAZON_API_REGION`, `AMAZON_API_PATH`, `AMAZON_API_SERVICE`, `AMAZON_API_TARGET`).
2. Acrescente novamente ao workflow as etapas de Python (`setup-python`, `pip install -r scripts/requirements.txt`, `python scripts/coletar_ofertas.py`) e inclua `data/ofertas.json` no `git add`.
3. Em `index.html`, volte a carregar `data/ofertas.json` junto com as ofertas do Mercado Livre, adicione os selos/cores de Shopee e Amazon no hero e nos cards e atualize os textos dos modais e do rodapé (o histórico do repositório tem o código anterior).
4. Use `https://vale-a-pena.github.io` como URL do site e `https://www.instagram.com/_vale.a.pena_/` como rede social nos formulários da **Shopee Afiliados** e da **Amazon Associados**. Os links devem continuar com `rel="nofollow sponsored noopener noreferrer"`.

---

## Publicar no GitHub Pages

1. Crie/organize o repositório público `vale-a-pena.github.io` (ou use o repositório atual).
2. Envie os arquivos para a branch `main`, incluindo `callback.html`, `data/ofertas-ml.json`, `data/ofertas-ml.js`, `data/historico-ml.json`, `scripts/` e `.github/workflows/atualizar-ofertas.yml`.
3. Em **Settings → Pages**, escolha **Deploy from a branch** → `main` → `/ (root)` → **Save**.
4. Em 1–2 minutos o site estará em **<https://vale-a-pena.github.io>**.

O `.env` e o `scripts/ml-auth.local.json` **não** devem ser enviados (já estão no `.gitignore`).

## Domínio próprio (.com.br)

Configure o DNS apontando para o GitHub Pages e informe o domínio em **Settings → Pages → Custom domain**. Depois atualize `ML_REDIRECT_URI` e o Redirect URI no DevCenter se quiser usar o callback no domínio novo.
