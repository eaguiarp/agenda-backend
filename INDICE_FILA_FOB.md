# Índice da Fila FOB

Este índice reúne os principais arquivos da funcionalidade Fila FOB (CarregaFácil).

## Inicialização e rotas

- [server.js](server.js)
  - Monta a API chamando `require('./fila-routes')(app, pool, verificarAcesso)`.
  - Protege `/fila-gestao`, `/fila-gestao.html`, `/fila-impressao` e `/fila-impressao.html`.
  - Serve os arquivos estáticos da pasta `public`.
- [fila-routes.js](fila-routes.js)
  - Implementação principal da API em `/api/fila/*`.
  - Gerencia filas 1 e 2, chamadas cronometradas, cooldown, estoque por produto, carregamento, entrega, bloqueios, avisos, notificações push e SSE.
  - Define o modelo de estados: `fila_1`, `chamado_guiche`, `fila_2`, `chamado_carga`, `carregando`, `carregado`, `entrega_concluida`, `ausente` e `cancelado`.

## Páginas principais

| Arquivo | Uso |
|---|---|
| [public/fila.html](public/fila.html) | PWA do motorista: cadastro com produto/paletes, consulta por placa, posição/farol, cooldown, chamados e notificações push. |
| [public/fila-gestao.html](public/fila-gestao.html) | Painel da faturista/operador: saldo por produto, chamadas/no-show, mudança de status, bloqueios, avisos e inserção manual na fila 2. |
| [public/fila-monitor.html](public/fila-monitor.html) | Tela antiga para geração de QR Code da portaria. |
| [public/fila-impressao.html](public/fila-impressao.html) | Lista oficial imprimível da fila e dos ciclos encerrados. |
| [public/fila-manifest.json](public/fila-manifest.json) | Manifesto PWA da tela do motorista. |
| [public/fila-sw.js](public/fila-sw.js) | Service worker da fila, responsável pelas notificações push e pela abertura do app. |

Os arquivos `fila - Copia.html` e outras versões dentro de `BKPs` são cópias antigas e não devem ser alterados como fonte principal.

## Banco de dados

- [public/fila.sql](public/fila.sql): script de referência para criar as tabelas históricas da fila, tokens, logs e índices.
- A estrutura ativa é assegurada automaticamente por `fila-routes.js`, incluindo migrações da estrutura de status e das novas tabelas.

Principais tabelas:

- `fila_motoristas`: ciclos ativos e encerrados, placa, nome, pedido e status.
- `fila_log`: trilha de auditoria das mudanças de estado.
- `fila_bloqueios`: suspensão de acesso remoto por placa.
- `fila_push`: inscrições de celular para notificações Web Push.
- `fila_saldos` e `fila_saldos_log`: estoque disponível e auditoria de ajustes/baixas.

Quando aplicável, o banco também usa a tabela `fila_tokens` para o fluxo histórico de QR/tokens.

## API da fila

Rotas implementadas em [fila-routes.js](fila-routes.js):

- SSE e estado: `/api/fila/eventos`, `/api/fila/meu-status`.
- Cadastro e saída: `/api/fila/entrar-fob`, `/api/fila/desistir`.
- Entrega: `/api/fila/finalizar-entrega`, `/api/fila/desfazer-entrega`.
- Operação da TV: `/api/fila/tv-lista`.
- Gestão por ID: `/api/fila/:id/carga`, `/api/fila/:id/status`.
- Relatórios: `/api/fila/lista`.
- Estoque: `/api/fila/saldo`, `/api/fila/saldo/:codigo` (protegidos para gestão).
- Avisos da expedição: `/api/fila/aviso`.
- Avisos/entrada manual: `/api/fila/novo-fila2`.
- Bloqueios: `/api/fila/bloqueios`, `/api/fila/bloquear`, `/api/fila/bloquear/:placa`.
- Push: `/api/fila/push/chave`, `/api/fila/push/inscrever`, `/api/fila/push/cancelar`.

## Configuração

Variáveis usadas pela fila em [fila-routes.js](fila-routes.js):

- `FILA_MONITOR_KEY`: chave da tela de monitor.
- `FILA_ADMIN_KEY`: chave administrativa da API.
- `FILA_CD_LAT` e `FILA_CD_LNG`: coordenadas do CD.
- `FILA_CD_RAIO_M`: raio permitido para presença no CD.
- `FILA_VAGAS_PRESENCIAIS`: primeiras posições que exigem presença no CD.
- `FILA_COOLDOWN_MINUTOS`: intervalo após saída, padrão 45 minutos.
- `FILA_CHAMADA_JANELA_SEG`: prazo de resposta por chamada, padrão 120 segundos.
- `FILA_SALDO_MARGEM_PALETES`: margem segura do farol, padrão 1 palete.
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT`: configuração das notificações Web Push.

Sem as coordenadas do CD, a trava de localização fica desativada.
