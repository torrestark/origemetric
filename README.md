# Origemetric

**Rastreamento e atribuição de campanhas, open source e auto-hospedável.** [English](README.en.md)

Origemetric conecta UTMs e eventos de navegação a pedidos autenticados por webhook, investimento em anúncios e indicadores financeiros. Código MIT, sem assinatura obrigatória e sem dependência de uma loja específica.

**Estado: candidato auditado v0.4.1, originado do pacote v0.4.0.** 35 testes automatizados passaram, além de 67 verificações E2E herdadas reexecutadas e 21 verificações independentes no navegador. A validação foi local. A integração externa Meta/gateways e Docker/PostgreSQL via TCP continuam pendentes. Preparação do repositório não é comprovação de publicação. Veja [status](STATUS_REPORT.md) e [auditoria](docs/AUDIT.md).

![Painel com fixtures fictícias de teste](docs/screenshots/01-overview-pt.png)

## Funcionalidades confirmadas localmente

- Captura de UTMs/click IDs, persistência por chave pública e links de checkout com destinos permitidos; modo de consentimento, revogação e first/last touch.
- Coletor com CORS por origem e dashboard, eventos idempotentes e coleta em lote.
- Pedidos com estado/idempotência; adaptadores e validação de assinatura para formatos Hotmart, Kiwify, Stripe e Shopify; envelope genérico para outros checkouts. Compatibilidade de fornecedores ainda requer piloto próprio.
- Atribuição last touch, first touch e linear; financeiro em centavos, gasto por conta de anúncio, exportações e interface PT/EN.
- Sessões HttpOnly, CSRF, papéis owner/admin/member/viewer, limitação de tentativas, tokens cifrados e isolamento entre contas.
- Cliente HTTP real para OAuth/Insights/CAPI Meta, jobs duráveis, retry e falhas terminais reprocessáveis. Nos testes, o transporte Meta é explicitamente simulado.
- Controles de exportação/anonimização de dados e retenção. Esses controles não são certificação de conformidade legal.

## Desenvolvimento local

Node >=22.18 (verificado nesta auditoria com Node 26.14), npm e navegador Edge no Windows ou Chromium Playwright em Linux.

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm start
```

Abra `http://localhost:8787`. Esse modo é desenvolvimento local; configure segredos antes de conectar qualquer integração. SQLite aplica migrações versionadas automaticamente. O identificador JavaScript público continua `window.Tracker`, preservando compatibilidade com instalações anteriores.

Para carregar variáveis: copie `.env.example` para `.env`, substitua todos os placeholders por valores locais fortes e execute `node --env-file=.env src/server.ts`. Nunca versione segredos. O modo privado exige duas autenticações: chave da homologação e login individual.

## Workers + D1 local e homologação restrita

```sh
npm run cf:d1:migrate:local
npx wrangler dev --local --port 8792 --test-scheduled --var PRIVATE_PREVIEW:false
npm run test:browser
```

A desativação acima é exclusivamente para o servidor local de testes. Os arquivos de configuração de deploy têm **PRIVATE_PREVIEW=true** e `run_worker_first=true`: sem segredos, qualquer acesso falha fechado; com segredos, cadastro, painel e APIs privadas exigem cookie de acesso à homologação. O coletor e webhooks continuam superfícies públicas de escrita, com suas próprias validações de origem/token/assinatura.

O [guia Cloudflare](docs/CLOUDFLARE.md) descreve recursos novos, perfis, segredos e limites. Nenhum deploy é automático pelo CI. Não conectar produção nem retirar o bloqueio de homologação sem autorização explícita.

## Instalação independente

```sh
cp .env.example .env
# Preencha os segredos e a senha exclusiva do banco.
docker compose up -d --build
```

O Compose usa `db/postgres-runtime.sql` para banco novo. SQL e fluxos passaram no motor PostgreSQL embarcado PGlite; **a imagem Docker e o driver pg via TCP não foram executados nesta auditoria**. O CI inclui o caminho TCP para futura comprovação. Não aplique schema inicial em banco existente sem migração/backup revisados.

## Integrações e segurança

Leia [API](docs/API.md), [segurança](SECURITY.md), [limitações](docs/LIMITATIONS.md) e [contribuições](CONTRIBUTING.md). Configure origens exatas; links externos só recebem identificadores quando explicitamente permitidos. Purchase exige aprovação, contexto do navegador e consentimento explícito; `isTest` não gera venda nem CAPI. Eventos test-mode reconhecidos de Stripe/Shopify também não entram como vendas reais.

A homologação desativa todas as chamadas Meta. Nunca envie compras fictícias a pixel de produção. Reembolsos parciais e payloads de refund sem snapshot completo são rejeitados para reconciliação, em vez de aplicar baixa financeira incorreta.

## Projeto e licença

[Roadmap](ROADMAP.md), [changelog](CHANGELOG.md), [arquitetura](ARCHITECTURE.md), [avisos de terceiros](THIRD_PARTY_NOTICES.md). Nenhuma adoção, receita, estrela ou contribuição externa é presumida. MIT; os avisos dos autores da base foram preservados em [LICENSE](LICENSE).
