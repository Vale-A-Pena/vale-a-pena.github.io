# Vale a Pena? — Buscador de Ofertas (Shopee & Amazon)

Site estático pronto para hospedagem **100% gratuita no GitHub Pages**, com estrutura pronta para atualizar automaticamente ofertas da **Shopee** e da **Amazon** usando **GitHub Actions** e **Secrets** seguros.

Instagram oficial: **[@_vale.a.pena_](https://www.instagram.com/_vale.a.pena_/)**  
**CEOS:** Leonardo Schneider Tomaz, Leandro Tomaz

---

## Estrutura de arquivos

```text
├── index.html                           # Site completo (visual escuro + laranja + cards)
├── assets/
│   ├── logo.png                         # Logo oficial recortada (fundo transparente)
│   └── favicon.png                      # Ícone da aba do navegador
├── data/
│   ├── ofertas.json                     # Dados lidos pelo site em tempo real
│   └── manual_ofertas.json              # Cole aqui links reais antes mesmo das APIs!
├── scripts/
│   ├── coletar_ofertas.py               # Coletor Python (Shopee + Amazon + Manuais)
│   ├── config.json                      # Palavras-chave e categorias monitoradas
│   └── requirements.txt                 # Dependência única (requests)
├── .github/workflows/
│   └── atualizar-ofertas.yml            # Automação gratuita no GitHub Actions (a cada 2h)
├── .nojekyll                            # Garante leitura correta de pastas no GitHub Pages
└── README.md
```

---

## Passo 1 — Publicar agora para obter sua URL gratuita

Você precisa da URL do site **antes** de cadastrar nos programas de afiliados. Faça primeiro esta etapa:

1. Crie uma **Organização gratuita** no GitHub (ex.: `vale-a-pena`) em **Settings > Organizations > New organization**.
2. Dentro dela, crie um repositório público chamado exatamente **`vale-a-pena.github.io`**.
3. Envie os arquivos deste pacote para a raiz da branch `main`.
   - **Dica importante:** o upload arrastando pelo navegador às vezes ignora pastas que começam com ponto (como `.github` e `.nojekyll`). Você pode enviar pelo **GitHub Desktop / VS Code**, ou criar `.github/workflows/atualizar-ofertas.yml` clicando em **Add file > Create new file** e colando o conteúdo.
4. No repositório, vá em **Settings > Pages**.
5. Em **Build and deployment**, escolha **Deploy from a branch**, selecione `main` e `/ (root)`, e clique em **Save**.
6. Em 1 a 2 minutos o site estará no ar em **`https://vale-a-pena.github.io`**.

---

## Passo 2 — Cadastrar nos programas Shopee Afiliados e Amazon Associados

Com o site online:

1. Use **`https://vale-a-pena.github.io`** como URL do seu site e **`https://www.instagram.com/_vale.a.pena_/`** como rede social nos formulários da **Shopee Afiliados** e da **Amazon Associados**.
2. O rodapé já inclui a declaração de transparência exigida (inclusive *"Como Associado da Amazon, ganhamos com compras qualificadas"*), além dos links `rel="nofollow sponsored noopener noreferrer"` nas ofertas e os modais de Privacidade e Transparência.

---

## Passo 3 — Colocar produtos reais ANTES da aprovação das APIs

Enquanto as APIs oficiais não são liberadas, você já pode exibir links reais de afiliado editando `data/manual_ofertas.json`:

```json
{
  "ofertas": [
    {
      "titulo": "Nome do Produto Real",
      "loja": "Shopee",
      "categoria": "Casa & Cozinha",
      "preco_de": 299.90,
      "preco_por": 189.90,
      "desconto": 37,
      "pagamento": "Frete grátis com cupom no app",
      "selo": "VALE MUITO",
      "nota_verificacao": "Link verificado",
      "cupom": "",
      "imagem": "https://URL-DA-FOTO-DO-PRODUTO.jpg",
      "link": "https://SEU-LINK-DE-AFILIADO-AQUI",
      "quente": true
    }
  ]
}
```

Depois, rode o workflow manualmente na aba **Actions > Atualizar Ofertas Vale a Pena > Run workflow** (ou edite diretamente `data/ofertas.json`). Assim que existir pelo menos 1 oferta real, o aviso de demonstração some automaticamente.

---

## Passo 4 — Ativar coleta automática via APIs (GitHub Secrets)

Como o repositório gratuito é **público**, nunca cole chaves dentro do código. Vá em **Settings > Secrets and variables > Actions > New repository secret** e cadastre:

**Shopee Afiliados** *(confirme a URL exata no painel Shopee Afiliados > API)*:
- `SHOPEE_APP_ID`
- `SHOPEE_APP_SECRET`
- `SHOPEE_API_URL`

**Amazon Associados** *(confirme host, região, versão/path vigentes na central Amazon Associados após aprovação)*:
- `AMAZON_ACCESS_KEY`
- `AMAZON_SECRET_KEY`
- `AMAZON_PARTNER_TAG`
- `AMAZON_API_HOST`
- `AMAZON_API_REGION` *(opcional; padrão `us-east-1`)*
- `AMAZON_API_PATH` *(opcional)*
- `AMAZON_API_SERVICE` *(opcional)*
- `AMAZON_API_TARGET` *(opcional)*

O workflow roda sozinho a cada 2 horas e só faz commit quando `data/ofertas.json` muda.

---

## Passo 5 — Conectar domínio próprio (.com.br) depois

Quando quiser migrar para seu domínio próprio, basta configurar o DNS apontando para o GitHub Pages e informar o domínio em **Settings > Pages > Custom domain**, mantendo o mesmo código e automação.
