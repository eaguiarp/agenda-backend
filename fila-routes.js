// fila-routes.js — Fila FOB de motoristas (AgendaCD)
// Modelo em 2 filas (Guichê -> Carregamento). Sem QR Code, geolocalização ou SAP.
// Uso no server.js (já existente, não precisa mudar):
//   require('./fila-routes')(app, pool);
//
// Variáveis de ambiente (Railway):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:...)  notificações push
//                     (sem elas, ou sem o pacote web-push, o push fica desligado)
//   FILA_MONITOR_KEY  chave da TV da portaria (obrigatória)
//   FILA_ADMIN_KEY    chave da faturista/operadores (obrigatória)
//   FILA_CD_LAT       latitude do CD  (sem LAT e LNG a trava de localização fica desligada)
//   FILA_CD_LNG       longitude do CD
//   FILA_CD_RAIO_M    raio aceito em metros (padrão 300)
//   FILA_VAGAS_PRESENCIAIS  posições da Fila 1 que exigem presença no CD (padrão 10)
//   FILA_COOLDOWN_MINUTOS  intervalo entre saídas consecutivas da mesma placa (padrão 45)
//   FILA_CHAMADA_JANELA_SEG  prazo para comparecer após uma chamada (padrão 120)
//   FILA_SALDO_MARGEM_PALETES  margem de segurança para o farol (padrão 1)
//
// Estados de um ciclo (coluna status):
//   fila_1 / chamado_guiche            aguardando atendimento no guichê
//   fila_2 / chamado_carga / carregando aguardando/em carregamento (TV CARGA)
//   carregado                          saiu carregado, aguardando "Finalizei a entrega"
//   entrega_concluida                  ciclo encerrado (motorista volta a "vazio")
//   ausente / cancelado                ciclo encerrado sem carregar
// "vazio" não é gravado: é a ausência de ciclo aberto para a placa.

const crypto = require('crypto');
const express = require('express');

let webpush = null;
try {
  webpush = require('web-push');
} catch (e) {
  console.warn('[fila] Pacote web-push não instalado: notificações push DESLIGADAS.');
}

const TZ = 'America/Sao_Paulo';
const RE_PLACA = /^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/; // antiga (ABC1234) e Mercosul (ABC1D23)

const FILA1 = ['fila_1', 'chamado_guiche'];
const FILA2 = ['fila_2', 'chamado_carga'];
const FILA2_ATIVOS = [...FILA2, 'carregando'];
const ESPERA = [...FILA1, ...FILA2];
const ABERTOS = [...ESPERA, 'carregando', 'carregado'];
const STATUS_VALIDOS = [...ABERTOS, 'entrega_concluida', 'ausente', 'cancelado'];
const STATUS_COM_MOTIVO = ['ausente', 'cancelado'];
const PRODUTOS = [
  { codigo: 'CPIII-32', apelido: 'CSN CP3' },
  { codigo: 'CPII-F-MA', apelido: 'Mauá' },
  { codigo: 'CPII-E-32', apelido: 'CP2-E' },
  { codigo: 'CPII-F25-MA', apelido: 'Mauázinho' },
  { codigo: 'CPV', apelido: 'CP5' },
];
const CODIGOS_PRODUTO = new Set(PRODUTOS.map((p) => p.codigo));
const ATIVOS_COM_RESERVA = [...ESPERA, 'carregando'];

const cfg = {
  monitorKey: process.env.FILA_MONITOR_KEY || '',
  adminKey: process.env.FILA_ADMIN_KEY || '',
  maxPorIp10min: 15,
  desfazerSeg: 195, // 3 min + folga de rede
  cdLat: parseFloat(process.env.FILA_CD_LAT),
  cdLng: parseFloat(process.env.FILA_CD_LNG),
  cdRaioM: Number(process.env.FILA_CD_RAIO_M) || 300,
  vagasPresenciais: Number(process.env.FILA_VAGAS_PRESENCIAIS) || 10,
  cooldownMinutos: Number.isFinite(Number(process.env.FILA_COOLDOWN_MINUTOS))
    ? Math.max(0, Number(process.env.FILA_COOLDOWN_MINUTOS)) : 45,
  chamadaJanelaSeg: Number.isFinite(Number(process.env.FILA_CHAMADA_JANELA_SEG))
    ? Math.max(10, Number(process.env.FILA_CHAMADA_JANELA_SEG)) : 120,
  saldoMargemPaletes: Number.isFinite(Number(process.env.FILA_SALDO_MARGEM_PALETES))
    ? Math.max(0, Number(process.env.FILA_SALDO_MARGEM_PALETES)) : 1,
};

function igual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length || x.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(x, y);
}

function ipDe(req) {
  const xf = req.headers['x-forwarded-for'];
  const raw = xf ? String(xf).split(',').pop().trim() : req.socket.remoteAddress || '';
  return raw.slice(0, 64);
}

const normPlaca = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const fmt = (col, f = 'DD/MM HH24:MI') => `to_char(${col} AT TIME ZONE '${TZ}', '${f}')`;

const GEO_ATIVA = Number.isFinite(cfg.cdLat) && Number.isFinite(cfg.cdLng);
const PRECISAO_MAX_M = 500; // leitura pior que isso não comprova presença
const TOLERANCIA_MAX_M = 100;

// Erro "de negócio": vira resposta HTTP sem log de falha
class Recusa extends Error {
  constructor(status, corpo) {
    super(corpo.erro || 'Recusado');
    this.status = status;
    this.corpo = corpo;
  }
}

function distanciaMetros(lat1, lng1, lat2, lng2) {
  const rad = (g) => (g * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

// Lê { lat, lng, precisao } do corpo; devolve null se ausente ou inválido
function lerLocalizacao(b) {
  const { lat, lng, precisao } = b;
  if (![lat, lng, precisao].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || precisao < 0) return null;
  return { lat, lng, precisao };
}

// Lança a recusa quando a localização não comprova presença no CD
function exigirPresenca(loc) {
  const base = `As ${cfg.vagasPresenciais} primeiras posições da fila só podem ser registradas no CD.`;
  const recusar = (erro) => { throw new Recusa(403, { erro: `${base} ${erro}`, precisa_localizacao: true }); };
  if (!loc) recusar('Permita o acesso à localização do celular.');
  if (loc.precisao > PRECISAO_MAX_M) recusar('Sinal de localização impreciso. Ative o GPS, vá para área aberta e tente de novo.');
  const d = distanciaMetros(cfg.cdLat, cfg.cdLng, loc.lat, loc.lng);
  if (d - Math.min(loc.precisao, TOLERANCIA_MAX_M) > cfg.cdRaioM) {
    recusar(`Você está a cerca de ${d >= 1000 ? (d / 1000).toFixed(1).replace('.', ',') + ' km' : Math.round(d) + ' m'} do CD.`);
  }
}

const VAPID_PUBLICA = process.env.VAPID_PUBLIC_KEY || '';
let pushAtivo = false;
if (webpush && VAPID_PUBLICA && process.env.VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || '', VAPID_PUBLICA, process.env.VAPID_PRIVATE_KEY);
    pushAtivo = true;
  } catch (e) {
    console.warn('[fila] Chaves VAPID inválidas, push DESLIGADO:', e.message);
  }
}

// Só aceita endereços dos serviços de push dos navegadores
const HOSTS_PUSH = ['fcm.googleapis.com', '.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];
function endpointValido(v) {
  try {
    const u = new URL(String(v));
    return u.protocol === 'https:' && String(v).length <= 1000 &&
      HOSTS_PUSH.some((h) => (h.startsWith('.') ? u.hostname.endsWith(h) : u.hostname === h));
  } catch (e) {
    return false;
  }
}

const ORDEM_F1 = 'COALESCE(prioridade_em, registrado_em), id';
const ORDEM_F2 = 'COALESCE(liberado_guiche_em, registrado_em), id';

module.exports = function montarFila(app, pool, verificarAcesso) {
  const router = express.Router();
  const filaSseClients = new Set();

  async function broadcastFilaUpdate(type, placa, paraTodos = false) {
    const placaNormalizada = placa ? normPlaca(placa) : null;
    const ts = Date.now();
    const base = { type, placa: placaNormalizada, ts };

    for (const client of Array.from(filaSseClients)) {
      if (!paraTodos && placaNormalizada && client.placa && client.placa !== placaNormalizada) continue;
      try {
        const payload = paraTodos
          ? { type, placa: null, ts }
          : { ...base };
        if (paraTodos) {
          client.res.write(`event: fila-update\ndata: ${JSON.stringify(payload)}\n\n`);
          continue;
        }
        if (client.placa) {
          const estado = await montarEstado(pool, client.placa);
          payload.pulos = estado.pulos;
          payload.posicao = estado.posicao;
          payload.farol = estado.farol;
          payload.cooldown_restante_ms = estado.cooldown_restante_ms;
        }
        client.res.write(`event: fila-update\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch (e) {
        console.error('fila SSE update', e);
        clearInterval(client.heartbeat);
        filaSseClients.delete(client);
        client.res.end();
      }
    }
  }

  function broadcastChamada(evento, chamada) {
    const placaChamada = normPlaca(chamada.placa);
    for (const client of Array.from(filaSseClients)) {
      try {
        const payload = !client.placa || client.placa === placaChamada
          ? chamada
          : { ts: chamada.ts, replay: chamada.replay || false };
        const message = `event: ${evento}\ndata: ${JSON.stringify(payload)}\n\n`;
        client.res.write(message);
      } catch (e) {
        clearInterval(client.heartbeat);
        filaSseClients.delete(client);
        client.res.end();
      }
    }
  }

  // ---------- NOTIFICAÇÕES PUSH (celular bloqueado ou app fechado) ----------
  async function enviarPush(inscricoes, dados, ttl) {
    await Promise.all(inscricoes.map(async (i) => {
      try {
        await webpush.sendNotification(
          { endpoint: i.endpoint, keys: { p256dh: i.p256dh, auth: i.auth } },
          JSON.stringify(dados),
          { TTL: ttl, urgency: 'high', timeout: 10000 }
        );
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { // inscrição que não existe mais
          await pool.query(`DELETE FROM fila_push WHERE endpoint = $1`, [i.endpoint]);
        } else {
          console.warn('[fila] push falhou:', e.statusCode || e.message);
        }
      }
    }));
  }

  // Disparos em segundo plano: uma falha no push nunca atrapalha a faturista
  function pushDaPlaca(placa, dados) {
    if (!pushAtivo) return;
    pool.query(`SELECT endpoint, p256dh, auth FROM fila_push WHERE placa = $1`, [placa])
      .then((r) => enviarPush(r.rows, dados, 600))
      .catch((e) => console.error('fila push chamada', e));
  }

  // Aviso: só para quem está aguardando ou carregando
  function pushDoAviso(dados, ttl) {
    if (!pushAtivo) return;
    pool.query(
      `SELECT p.endpoint, p.p256dh, p.auth FROM fila_push p
        WHERE EXISTS (SELECT 1 FROM fila_motoristas f
                       WHERE f.placa = p.placa AND f.status = ANY($1::text[]))`,
      [[...ESPERA, 'carregando']]
    )
      .then((r) => enviarPush(r.rows, dados, ttl))
      .catch((e) => console.error('fila push aviso', e));
  }

  // ---------- AVISOS PARA A TV (escritos pela expedição) ----------
  // Um aviso por vez, só em memória (some se o servidor reiniciar) e expira sozinho.
  const AVISO_TIPOS = ['aviso', 'atencao'];
  const AVISO_MAX_CARACTERES = 200;
  let avisoAtual = null; // { id, tipo, texto, operador, fim }
  let avisoTimer = null;

  function avisoPublico(a) {
    return {
      id: a.id,
      tipo: a.tipo,
      texto: a.texto,
      operador: a.operador,
      // tempo restante medido pelo servidor: a TV não depende do próprio relógio
      restante_ms: Math.max(0, a.fim - Date.now()),
    };
  }

  // Vai para todos os conectados: TV, painel de gestão e PWA dos motoristas.
  function broadcastAviso(evento, dados) {
    const message = `event: ${evento}\ndata: ${JSON.stringify(dados)}\n\n`;
    for (const client of Array.from(filaSseClients)) {
      try {
        client.res.write(message);
      } catch (e) {
        clearInterval(client.heartbeat);
        filaSseClients.delete(client);
        client.res.end();
      }
    }
  }

  router.use(express.json({ limit: '10kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // ---------- ESTRUTURA DO BANCO ----------

  async function garantirEstrutura() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fila_motoristas (
        id SERIAL PRIMARY KEY,
        data_fila DATE NOT NULL,
        placa VARCHAR(8) NOT NULL,
        nome VARCHAR(40) NOT NULL,
        registrado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
        ip VARCHAR(64),
        user_agent TEXT,
        lat NUMERIC,
        lng NUMERIC,
        status VARCHAR(24) NOT NULL DEFAULT 'fila_1',
        status_alterado_em TIMESTAMPTZ,
        status_alterado_por VARCHAR(60),
        motivo TEXT
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fila_log (
        id SERIAL PRIMARY KEY,
        fila_id INTEGER NOT NULL REFERENCES fila_motoristas(id),
        status_anterior VARCHAR(24),
        status_novo VARCHAR(24) NOT NULL,
        motivo TEXT,
        operador VARCHAR(60),
        em TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    // status passa a caber 'entrega_concluida' (17 caracteres)
    await pool.query(`ALTER TABLE fila_motoristas ALTER COLUMN status TYPE VARCHAR(24)`);
    await pool.query(`ALTER TABLE fila_motoristas ALTER COLUMN status SET DEFAULT 'fila_1'`);
    await pool.query(`ALTER TABLE fila_log ALTER COLUMN status_anterior TYPE VARCHAR(24)`);
    await pool.query(`ALTER TABLE fila_log ALTER COLUMN status_novo TYPE VARCHAR(24)`);

    await pool.query(`
      ALTER TABLE fila_motoristas
        ADD COLUMN IF NOT EXISTS pedido varchar(30),
        ADD COLUMN IF NOT EXISTS device_token varchar(80),
        ADD COLUMN IF NOT EXISTS device_id varchar(80),
        ADD COLUMN IF NOT EXISTS justificativa_terceiro varchar(300),
        ADD COLUMN IF NOT EXISTS origem_cadastro varchar(30),
        ADD COLUMN IF NOT EXISTS produto text,
        ADD COLUMN IF NOT EXISTS produto_codigo varchar(24),
        ADD COLUMN IF NOT EXISTS quantidade_paletes integer,
        ADD COLUMN IF NOT EXISTS transportadora text,
        ADD COLUMN IF NOT EXISTS nota_fiscal text,
        ADD COLUMN IF NOT EXISTS quantidade text,
        ADD COLUMN IF NOT EXISTS chamadas_guiche int NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS chamada_count int NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS ultima_chamada_em timestamptz,
        ADD COLUMN IF NOT EXISTS prioridade_em timestamptz,
        ADD COLUMN IF NOT EXISTS liberado_guiche_em timestamptz,
        ADD COLUMN IF NOT EXISTS carregado_em timestamptz,
        ADD COLUMN IF NOT EXISTS saida_em timestamptz,
        ADD COLUMN IF NOT EXISTS entrega_concluida_em timestamptz,
        ADD COLUMN IF NOT EXISTS duracao_minutos int,
        ADD COLUMN IF NOT EXISTS alerta_tempo varchar(10)
    `);
    await pool.query(`
      ALTER TABLE fila_log
        ADD COLUMN IF NOT EXISTS justificativa_terceiro varchar(300),
        ADD COLUMN IF NOT EXISTS origem_cadastro varchar(30)
    `);
    await pool.query(`
      UPDATE fila_motoristas
         SET chamada_count = LEAST(3, GREATEST(chamada_count, chamadas_guiche)),
             chamadas_guiche = LEAST(3, GREATEST(chamada_count, chamadas_guiche)),
             device_id = COALESCE(device_id, device_token),
             prioridade_em = COALESCE(prioridade_em, registrado_em),
             saida_em = COALESCE(saida_em, carregado_em),
             ultima_chamada_em = COALESCE(
               ultima_chamada_em,
               CASE WHEN status IN ('chamado', 'chamado_guiche') THEN status_alterado_em ELSE NULL END
             )
       WHERE chamada_count <> LEAST(3, GREATEST(chamada_count, chamadas_guiche))
          OR chamadas_guiche <> LEAST(3, GREATEST(chamada_count, chamadas_guiche))
          OR (device_id IS NULL AND device_token IS NOT NULL)
          OR prioridade_em IS NULL OR (saida_em IS NULL AND carregado_em IS NOT NULL)
          OR (status IN ('chamado', 'chamado_guiche') AND ultima_chamada_em IS NULL)
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fila_saldos (
        produto_codigo varchar(24) PRIMARY KEY,
        saldo_paletes integer NOT NULL DEFAULT 0 CHECK (saldo_paletes >= 0),
        atualizado_em timestamptz NOT NULL DEFAULT now(),
        atualizado_por varchar(60)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fila_saldos_log (
        id BIGSERIAL PRIMARY KEY,
        produto_codigo varchar(24) NOT NULL,
        saldo_anterior integer NOT NULL,
        saldo_novo integer NOT NULL,
        operador varchar(60) NOT NULL,
        em timestamptz NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      INSERT INTO fila_saldos (produto_codigo, saldo_paletes)
      SELECT unnest($1::varchar[]), 0
      ON CONFLICT (produto_codigo) DO NOTHING
    `, [PRODUTOS.map((p) => p.codigo)]);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_fila_produto_status
        ON fila_motoristas (produto_codigo, status, prioridade_em, registrado_em)
    `);

    // Bloqueio de acesso remoto é por PLACA (vale mesmo sem ciclo aberto)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fila_bloqueios (
        placa VARCHAR(8) PRIMARY KEY,
        ate TIMESTAMPTZ NOT NULL,
        motivo TEXT,
        criado_por VARCHAR(60),
        criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    // Celulares que aceitaram receber notificações
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fila_push (
        endpoint TEXT PRIMARY KEY,
        placa VARCHAR(8) NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_fila_placa_status ON fila_motoristas (placa, status)`);

    // Remove índice/constraint único diário antigo (permite vários ciclos por dia)
    await pool.query(`
      ALTER TABLE fila_motoristas
        DROP CONSTRAINT IF EXISTS fila_motoristas_data_fila_placa_key
    `);
    await pool.query(`
      DO $$
      DECLARE r record;
      BEGIN
        FOR r IN (
          SELECT indexname
          FROM pg_indexes
          WHERE tablename = 'fila_motoristas'
            AND indexdef ILIKE '%UNIQUE%'
            AND indexdef ILIKE '%placa%'
            AND indexdef ILIKE '%data_fila%'
        ) LOOP
          EXECUTE format('DROP INDEX IF EXISTS %I', r.indexname);
        END LOOP;
      END $$;
    `);

    // Migra status do modelo antigo (roda sem efeito quando não há linhas antigas)
    await pool.query(`
      UPDATE fila_motoristas
         SET status = CASE status
               WHEN 'aguardando' THEN 'fila_1'
               WHEN 'chamado'    THEN 'chamado_guiche'
               WHEN 'finalizado' THEN 'entrega_concluida'
             END
       WHERE status IN ('aguardando', 'chamado', 'finalizado')
    `);
  }

  let estruturaPronta = null;
  function assegurarBanco() {
    if (!estruturaPronta) {
      estruturaPronta = garantirEstrutura().catch((e) => {
        estruturaPronta = null;
        throw e;
      });
    }
    return estruturaPronta;
  }

  const exigirMonitor = (req, res, next) => {
    if (igual(req.query.chave || req.headers['x-fila-chave'], cfg.monitorKey)) {
      next();
    } else {
      res.status(401).json({ erro: 'Chave do monitor inválida.' });
    }
  };

  const exigirAdmin = async (req, res, next) => {
    if (igual(req.headers['x-fila-admin'], cfg.adminKey)) {
      req.usuarioFila = null;
      return next();
    }

    const header = String(req.headers.authorization || '');
    if (header.toLowerCase().startsWith('basic ') && verificarAcesso) {
      try {
        const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        if (sep >= 0) {
          const usuario = decoded.slice(0, sep);
          const senha = decoded.slice(sep + 1);
          const autorizado = await verificarAcesso(usuario, senha, 2);
          if (autorizado) {
            req.usuarioFila = usuario;
            return next();
          }
        }
      } catch (e) {
        console.error('fila auth basic', e);
      }
    }

    res.status(401).json({ erro: 'Autenticação inválida.' });
  };

  // ---------- RELÓGIO / JANELA SEMANAL ----------

  async function infoRelogio() {
    await assegurarBanco();
    const { rows } = await pool.query(`
      SELECT
        (now() AT TIME ZONE $1)::date::text AS hoje,
        extract(dow FROM now() AT TIME ZONE $1)::int AS dia_semana,
        extract(hour FROM now() AT TIME ZONE $1)::int AS hora,
        extract(minute FROM now() AT TIME ZONE $1)::int AS minuto
    `, [TZ]);
    return rows[0];
  }

  async function janela() {
    const r = await infoRelogio();
    const aberta = r.dia_semana >= 1 && r.dia_semana <= 5 ||
      r.dia_semana === 6 && (r.hora < 12 || r.hora === 12 && r.minuto === 0);
    return { aberta };
  }

  const msgFechada = () =>
    'Fila online fechada. A entrada funciona de segunda-feira (00h) a sábado (12h), no horário de Brasília.';

  async function executarCiclo() {
    const rel = await infoRelogio();
    const fechamentoSemanal = rel.dia_semana === 0 ||
      rel.dia_semana === 6 && (rel.hora > 12 || rel.hora === 12 && rel.minuto >= 1);
    const client = await pool.connect();
    let placasEncerradas = [];
    let placasNoShow = [];
    try {
      await client.query('BEGIN');

      if (fechamentoSemanal) {
        const encerradas = await client.query(`
        WITH alvo AS (
          SELECT id, placa, status AS anterior
            FROM fila_motoristas
           WHERE status = ANY($1::text[])
             FOR UPDATE
        ), upd AS (
          UPDATE fila_motoristas f
             SET status = 'cancelado',
                 motivo = 'Fila encerrada no fechamento semanal (sábado 12h)',
                 status_alterado_em = now(),
                 status_alterado_por = 'sistema'
            FROM alvo
           WHERE f.id = alvo.id
          RETURNING f.id, f.placa, alvo.anterior
        ), logs AS (
          INSERT INTO fila_log (fila_id, status_anterior, status_novo, motivo, operador)
          SELECT id, anterior, 'cancelado',
                 'Fila encerrada no fechamento semanal (sábado 12h)', 'sistema'
            FROM upd
          RETURNING fila_id
        )
        SELECT upd.placa FROM upd JOIN logs ON logs.fila_id = upd.id
        `, [FILA1]);
        placasEncerradas = encerradas.rows.map((r) => r.placa);
      }

      const expiradas = await client.query(`
        WITH alvo AS (
          SELECT id, placa, status AS anterior, chamada_count
            FROM fila_motoristas
           WHERE status = 'chamado_guiche'
             AND ultima_chamada_em <= now() - ($1 * interval '1 second')
           FOR UPDATE SKIP LOCKED
        ), upd AS (
          UPDATE fila_motoristas f
             SET status = CASE WHEN alvo.chamada_count >= 3 THEN 'ausente' ELSE 'fila_1' END,
                 prioridade_em = CASE WHEN alvo.chamada_count >= 3 THEN prioridade_em ELSE now() END,
                 motivo = CASE WHEN alvo.chamada_count >= 3
                               THEN '3 chamadas no guichê sem comparecimento'
                               ELSE 'Sem atendimento à chamada ' || alvo.chamada_count || '/3; posição movida ao fim da fila'
                          END,
                 status_alterado_em = now(),
                 status_alterado_por = 'sistema'
            FROM alvo
           WHERE f.id = alvo.id
          RETURNING f.id, f.placa, alvo.anterior, f.status, alvo.chamada_count, f.motivo
        ), logs AS (
          INSERT INTO fila_log (fila_id, status_anterior, status_novo, motivo, operador)
          SELECT id, anterior, status,
                 CASE WHEN status = 'ausente'
                      THEN 'No-show da chamada ' || chamada_count || '/3; motorista marcado como ausente'
                      ELSE 'No-show da chamada ' || chamada_count || '/3; motorista movido ao fim da fila'
                  END,
                 'sistema'
            FROM upd
          RETURNING fila_id
        )
        SELECT upd.placa, upd.status FROM upd JOIN logs ON logs.fila_id = upd.id
      `, [cfg.chamadaJanelaSeg]);
      placasNoShow = expiradas.rows;

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return { placasEncerradas, placasNoShow };
  }

  // Executa a verificação no máximo a cada 15s.
  let cicloPromise = null;
  let cicloUltimo = 0;
  function processarCiclo() {
    if (Date.now() - cicloUltimo < 15000) {
      return Promise.resolve();
    }
    if (!cicloPromise) {
      cicloPromise = executarCiclo()
        .then(({ placasEncerradas, placasNoShow }) => {
          cicloUltimo = Date.now();
          for (const placa of placasEncerradas) broadcastFilaUpdate('fechamento-semanal', placa);
          for (const item of placasNoShow) {
            broadcastFilaUpdate('no-show', item.placa);
            if (item.status === 'ausente') {
              pushDaPlaca(normPlaca(item.placa), {
                titulo: 'Chamada encerrada',
                corpo: 'Você não compareceu após 3 chamadas e foi marcado como ausente.',
                tag: 'fila-no-show'
              });
            }
          }
        })
        .finally(() => { cicloPromise = null; });
    }
    return cicloPromise;
  }

  function listarCompromissos(db, produtoCodigo) {
    return db.query(`
      SELECT id, quantidade_paletes, status
        FROM fila_motoristas
       WHERE produto_codigo = $1 AND status = ANY($2::text[])
       ORDER BY CASE
                  WHEN status = 'carregando' THEN 0
                  WHEN status = ANY($3::text[]) THEN 1
                  ELSE 2
                END,
                CASE WHEN status = ANY($3::text[])
                     THEN COALESCE(liberado_guiche_em, registrado_em)
                     ELSE COALESCE(prioridade_em, registrado_em)
                 END,
                id
    `, [produtoCodigo, ATIVOS_COM_RESERVA, FILA2]);
  }

  // ---------- ESTADO DA PLACA (contrato do PWA) ----------

  async function montarEstado(db, placa) {
    const { rows } = await db.query(`
      SELECT id, placa, nome, pedido, status, motivo, status_alterado_por,
             chamadas_guiche, chamada_count, ultima_chamada_em,
             produto_codigo, quantidade_paletes,
             ${fmt('registrado_em')} AS registrado_txt,
             ${fmt('liberado_guiche_em')} AS liberado_txt,
             ${fmt('carregado_em')} AS carregado_txt,
             (EXTRACT(EPOCH FROM ultima_chamada_em) * 1000)::bigint AS ultima_chamada_ts
        FROM fila_motoristas
       WHERE placa = $1 AND status = ANY($2::text[])
       ORDER BY id DESC
       LIMIT 1
    `, [placa, ABERTOS]);

    if (!rows.length) {
      const espera = await db.query(`
        SELECT
          GREATEST(0, CEIL(EXTRACT(EPOCH FROM (
            COALESCE(saida_em, carregado_em, entrega_concluida_em)
            + ($2 * interval '1 minute') - now()
          )) * 1000)::bigint) AS cooldown_restante_ms,
          (EXTRACT(EPOCH FROM (
            COALESCE(saida_em, carregado_em, entrega_concluida_em)
            + ($2 * interval '1 minute')
          )) * 1000)::bigint AS cooldown_ate_ts,
          (status = 'entrega_concluida'
            AND status_alterado_por = 'motorista'
            AND entrega_concluida_em > now() - ($3 * interval '1 second')) AS pode_desfazer,
          CASE WHEN status = 'entrega_concluida' AND entrega_concluida_em IS NOT NULL
                 THEN (EXTRACT(EPOCH FROM (entrega_concluida_em + ($3 * interval '1 second'))) * 1000)::bigint
                 ELSE NULL
            END AS pode_desfazer_ate_ts
        FROM fila_motoristas
        WHERE placa = $1 AND status IN ('carregado', 'entrega_concluida')
          AND COALESCE(saida_em, carregado_em, entrega_concluida_em)
              + ($2 * interval '1 minute') > now()
        ORDER BY id DESC
        LIMIT 1
      `, [placa, cfg.cooldownMinutos, cfg.desfazerSeg]);
      const b = await db.query(`
        SELECT motivo, ${fmt('ate')} AS ate_txt
          FROM fila_bloqueios
         WHERE placa = $1 AND ate > now()
      `, [placa]);
      const encerramento = await db.query(
        `SELECT status, motivo FROM fila_motoristas WHERE placa = $1 ORDER BY id DESC LIMIT 1`,
        [placa]
      );
      const bloqueado = b.rowCount > 0;
      return {
        status: 'vazio',
        placa,
        nome: null,
        pedido: null,
        posicao: null,
        previsao_minutos: null,
        chamadas_guiche: 0,
        chamada_count: 0,
        chamada_expirada: false,
        chamada_perdida_ativa: false,
        pulos: 0,
        cooldown_ativo: espera.rowCount > 0,
        cooldown_restante_ms: espera.rowCount ? Number(espera.rows[0].cooldown_restante_ms) : 0,
        cooldown_ate_ts: espera.rowCount ? Number(espera.rows[0].cooldown_ate_ts) : null,
        pode_desfazer: espera.rowCount ? espera.rows[0].pode_desfazer : false,
        pode_desfazer_ate_ts: espera.rowCount && espera.rows[0].pode_desfazer_ate_ts
          ? Number(espera.rows[0].pode_desfazer_ate_ts) : null,
        janela_chamada_seg: cfg.chamadaJanelaSeg,
        farol: null,
        ultimo_status: encerramento.rowCount ? encerramento.rows[0].status : null,
        ultimo_motivo: encerramento.rowCount ? encerramento.rows[0].motivo : null,
        registrado_em: null,
        liberado_guiche_em: null,
        carregado_em: null,
        bloqueado_remoto: bloqueado,
        motivo_bloqueio: bloqueado
          ? `Acesso remoto suspenso até ${b.rows[0].ate_txt}${b.rows[0].motivo ? ' — ' + b.rows[0].motivo : ''}.`
          : null,
      };
    }

    const r = rows[0];
    const naFila1 = FILA1.includes(r.status);
    const naFila2 = FILA2_ATIVOS.includes(r.status);
    const count = Number(r.chamada_count) || 0;
    const chamadaExpirada = r.status === 'fila_1' && count >= 1 && count < 3 &&
      r.status_alterado_por === 'sistema' &&
      typeof r.motivo === 'string' &&
      r.motivo.startsWith('Sem atendimento à chamada ');
    const chamadaPerdidaAtiva = chamadaExpirada;

    let posicao = null;
    let previsao = null;
    let pulos = 0;
    let farol = null;
    if (naFila1 || naFila2) {
      const p = await db.query(`
        SELECT pos FROM (
          SELECT id, row_number() OVER (ORDER BY ${naFila1 ? ORDEM_F1 : ORDEM_F2})::int AS pos
            FROM fila_motoristas
           WHERE status = ANY($2::text[])
        ) t WHERE id = $1
      `, [r.id, naFila1 ? FILA1 : FILA2_ATIVOS]);
      posicao = p.rows[0] ? p.rows[0].pos : 1;

      // Previsão da Fila 1: ritmo médio de liberações no guichê nas últimas 4h
      if (naFila1) {
        const v = await db.query(`
          SELECT count(*)::int AS n,
                 extract(epoch FROM (max(liberado_guiche_em) - min(liberado_guiche_em))) / 60 AS span
            FROM fila_motoristas
           WHERE liberado_guiche_em > now() - interval '4 hours'
        `);
        const n = v.rows[0].n;
        if (n >= 3 && v.rows[0].span > 0) {
          const media = Math.min(30, Math.max(0.5, v.rows[0].span / (n - 1)));
          previsao = Math.max(1, Math.round(posicao * media));
        }
      }

      const pulosQuery = await db.query(`
        SELECT count(*)::int AS total
          FROM fila_log l
          JOIN fila_motoristas f ON f.id = l.fila_id
         WHERE f.id <> $1
           AND f.registrado_em <= (
             SELECT registrado_em FROM fila_motoristas WHERE id = $1
           )
           AND l.em >= (
             SELECT registrado_em FROM fila_motoristas WHERE id = $1
           )
           AND l.motivo LIKE 'No-show da chamada %'
      `, [r.id]);
      pulos = pulosQuery.rows[0].total;

      if (r.produto_codigo && r.quantidade_paletes != null && CODIGOS_PRODUTO.has(r.produto_codigo)) {
        const [saldo, compromissos] = await Promise.all([
          db.query(`SELECT saldo_paletes FROM fila_saldos WHERE produto_codigo = $1`, [r.produto_codigo]),
          listarCompromissos(db, r.produto_codigo)
        ]);
        let comprometido = 0;
        for (const item of compromissos.rows) {
          comprometido += Number(item.quantidade_paletes) || 0;
          if (item.id === r.id) break;
        }
        const disponivel = saldo.rowCount ? Number(saldo.rows[0].saldo_paletes) : 0;
        farol = disponivel - comprometido >= cfg.saldoMargemPaletes ? 'verde' : 'amarelo';
      }
    }

    return {
      status: r.status,
      placa: r.placa,
      nome: r.nome,
      pedido: r.pedido,
      posicao,
      previsao_minutos: previsao,
      chamadas_guiche: r.chamada_count,
      chamada_count: r.chamada_count,
      ultima_chamada_ts: r.ultima_chamada_ts ? Number(r.ultima_chamada_ts) : null,
      janela_chamada_seg: cfg.chamadaJanelaSeg,
      chamada_expirada: chamadaExpirada,
      chamada_perdida_ativa: chamadaPerdidaAtiva,
      pulos,
      produto_codigo: r.produto_codigo,
      quantidade_paletes: r.quantidade_paletes,
      farol,
      cooldown_ativo: false,
      cooldown_restante_ms: 0,
      registrado_em: r.registrado_txt,
      liberado_guiche_em: r.liberado_txt,
      carregado_em: r.carregado_txt,
      bloqueado_remoto: false, // com ciclo aberto o motorista segue normalmente
      motivo_bloqueio: null,
    };
  }

  async function logar(client, id, anterior, novo, motivo, operador, cadastro) {
    await client.query(
      `INSERT INTO fila_log
         (fila_id, status_anterior, status_novo, motivo, operador, justificativa_terceiro, origem_cadastro)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id, anterior, novo, motivo || null, operador,
        cadastro && cadastro.justificativa_terceiro || null,
        cadastro && cadastro.origem_cadastro || null,
      ]
    );
  }

  // Abre transação com trava por placa (evita ciclos duplicados em cliques simultâneos)
  async function comTravaDaPlaca(placa, fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['fila:' + placa]);
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  function responderErro(res, e, rotulo) {
    if (e instanceof Recusa) {
      return res.status(e.status).json(e.corpo);
    }
    console.error(rotulo, e);
    return res.status(500).json({ erro: 'Erro interno.' });
  }

  // ---------- MOTORISTA (PWA) ----------

  router.get('/eventos', async (req, res) => {
    const placa = req.query.placa ? normPlaca(req.query.placa) : null;
    if (req.query.placa && !placa) {
      return res.status(400).json({ erro: 'Placa inválida.' });
    }

    let chamadaRecente = null;
    let estadoInicial = null;
    if (!placa) {
      try {
        await assegurarBanco();
        const resultado = await pool.query(
          `SELECT id, placa, nome, chamadas_guiche,
                  status_alterado_por AS operador,
                  (EXTRACT(EPOCH FROM status_alterado_em) * 1000)::bigint AS ts
             FROM fila_motoristas
            WHERE status = 'chamado_guiche'
              AND status_alterado_em >= now() - interval '15 seconds'
            ORDER BY status_alterado_em DESC, id DESC
            LIMIT 1`
        );
        chamadaRecente = resultado.rows[0] || null;
      } catch (e) {
        responderErro(res, e, 'fila eventos');
        return;
      }
    } else {
      try {
        estadoInicial = await montarEstado(pool, placa);
      } catch (e) {
        responderErro(res, e, 'fila eventos motorista');
        return;
      }
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    const client = { res, placa: placa || null, heartbeat: null };
    client.heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch (e) {
        clearInterval(client.heartbeat);
        filaSseClients.delete(client);
        res.end();
      }
    }, 15000);
    filaSseClients.add(client);

    if (estadoInicial) {
      res.write(`event: fila-update\ndata: ${JSON.stringify({
        type: 'estado',
        placa,
        ts: Date.now(),
        pulos: estadoInicial.pulos,
        posicao: estadoInicial.posicao,
        farol: estadoInicial.farol,
        cooldown_restante_ms: estadoInicial.cooldown_restante_ms
      })}\n\n`);
    }

    if (chamadaRecente) {
      res.write(`event: guiche-call\ndata: ${JSON.stringify({
        ...chamadaRecente,
        replay: true
      })}\n\n`);
    }

    // Quem conectou (ou reconectou) com um aviso no ar: reexibe sem tocar o som
    if (avisoAtual && avisoAtual.fim > Date.now()) {
      res.write(`event: aviso\ndata: ${JSON.stringify({ ...avisoPublico(avisoAtual), replay: true })}\n\n`);
    }

    res.on('close', () => {
      clearInterval(client.heartbeat);
      filaSseClients.delete(client);
    });
  });

  router.get('/push/chave', (req, res) => {
    res.json({ chave: pushAtivo ? VAPID_PUBLICA : null });
  });

  router.post('/push/inscrever', async (req, res) => {
    const b = req.body || {};
    const placa = normPlaca(b.placa);
    const s = b.inscricao || {};
    const k = s.keys || {};
    const chaveOk = (v) => typeof v === 'string' && /^[A-Za-z0-9_+/=-]{10,200}$/.test(v);
    if (!pushAtivo) {
      return res.status(503).json({ erro: 'Notificações indisponíveis no momento.' });
    }
    if (!RE_PLACA.test(placa) || !endpointValido(s.endpoint) || !chaveOk(k.p256dh) || !chaveOk(k.auth)) {
      return res.status(400).json({ erro: 'Inscrição inválida.' });
    }
    try {
      await assegurarBanco();
      const aberto = await pool.query(
        `SELECT 1 FROM fila_motoristas WHERE placa = $1 AND status = ANY($2::text[]) LIMIT 1`,
        [placa, ABERTOS]
      );
      if (!aberto.rowCount) {
        return res.status(409).json({ erro: 'Entre na fila antes de ativar as notificações.' });
      }
      await pool.query(
        `INSERT INTO fila_push (endpoint, placa, p256dh, auth) VALUES ($1, $2, $3, $4)
         ON CONFLICT (endpoint) DO UPDATE
            SET placa = EXCLUDED.placa, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, criado_em = now()`,
        [s.endpoint, placa, k.p256dh, k.auth]
      );
      // no máximo 3 aparelhos por placa
      await pool.query(
        `DELETE FROM fila_push WHERE placa = $1 AND endpoint NOT IN
           (SELECT endpoint FROM fila_push WHERE placa = $1 ORDER BY criado_em DESC LIMIT 3)`,
        [placa]
      );
      res.json({ ok: true });
    } catch (e) {
      responderErro(res, e, 'fila push inscrever');
    }
  });

  router.post('/push/cancelar', async (req, res) => {
    const endpoint = req.body && req.body.endpoint;
    if (!endpointValido(endpoint)) {
      return res.status(400).json({ erro: 'Inscrição inválida.' });
    }
    try {
      await assegurarBanco();
      await pool.query(`DELETE FROM fila_push WHERE endpoint = $1`, [endpoint]);
      res.json({ ok: true });
    } catch (e) {
      responderErro(res, e, 'fila push cancelar');
    }
  });

  router.get('/meu-status', async (req, res) => {
    try {
      const placa = normPlaca(req.query.placa);
      if (!RE_PLACA.test(placa)) {
        return res.status(400).json({ erro: 'Placa inválida. Exemplos: ABC1234 ou ABC1D23.' });
      }
      res.json(await montarEstado(pool, placa));
    } catch (e) {
      responderErro(res, e, 'fila meu-status');
    }
  });

  router.post('/entrar-fob', async (req, res) => {
    const b = req.body || {};
    const placa = normPlaca(b.placa);
    const nome = String(b.nome || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    const pedido = String(b.pedido || '').trim().slice(0, 30);
    const deviceId = String(b.device_id || b.device_token || '').trim().slice(0, 80) || null;
    const justificativaTerceiro = String(b.justificativa_terceiro || '').trim().replace(/\s+/g, ' ').slice(0, 300);
    const celularTerceiro = b.celular_terceiro === true;
    const produtoCodigo = String(b.produto_codigo || '').trim().toUpperCase();
    const quantidadePaletes = Number(b.quantidade_paletes);
    const loc = lerLocalizacao(b);

    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida. Exemplos: ABC1234 ou ABC1D23.' });
    }
    if (nome.length < 2 || !/^\p{L}[\p{L}' .-]*$/u.test(nome)) {
      return res.status(400).json({ erro: 'Informe o nome do motorista.' });
    }
    if (!/^[A-Za-z0-9./-]{3,30}$/.test(pedido)) {
      return res.status(400).json({ erro: 'Informe o número do pedido.' });
    }
    if (!deviceId || !/^[A-Za-z0-9._:-]{8,80}$/.test(deviceId)) {
      return res.status(400).json({ erro: 'Identificador do aparelho inválido. Recarregue o app e tente novamente.' });
    }
    if (!CODIGOS_PRODUTO.has(produtoCodigo)) {
      return res.status(400).json({ erro: 'Selecione um produto válido.' });
    }
    if (!Number.isSafeInteger(quantidadePaletes) || quantidadePaletes < 1 || quantidadePaletes > 500) {
      return res.status(400).json({ erro: 'Informe a quantidade de paletes (de 1 a 500).' });
    }

    try {
      await processarCiclo();
      const j = await janela();
      if (!j.aberta) {
        return res.status(403).json({ erro: msgFechada() });
      }

      const lim = await pool.query(
        `SELECT count(*)::int AS n FROM fila_motoristas
          WHERE ip = $1 AND registrado_em > now() - interval '10 minutes'`,
        [ipDe(req)]
      );
      if (lim.rows[0].n >= cfg.maxPorIp10min) {
        return res.status(429).json({ erro: 'Muitos registros deste aparelho. Procure o guichê da expedição.' });
      }

      await comTravaDaPlaca(placa, async (client) => {
        const atual = await montarEstado(client, placa);
        if (atual.cooldown_ativo) {
          throw new Recusa(429, {
            erro: 'Esta placa ainda está no intervalo obrigatório após a saída.',
            cooldown_ativo: true,
            cooldown_restante_ms: atual.cooldown_restante_ms,
            cooldown_ate_ts: atual.cooldown_ate_ts,
          });
        }
        if (atual.status !== 'vazio') {
          throw new Recusa(409, { erro: `A placa ${placa} já tem um ciclo em andamento.`, estado_atual: atual });
        }
        if (atual.bloqueado_remoto) {
          throw new Recusa(403, {
            erro: `${atual.motivo_bloqueio} Compareça ao guichê da expedição.`,
            bloqueado_remoto: true,
          });
        }
        if (GEO_ATIVA) {
          // trava global: duas placas ao mesmo tempo não disputam a mesma vaga
          await client.query(`SELECT pg_advisory_xact_lock(hashtext('fila:vagas'))`);
          const f1 = await client.query(
            `SELECT count(*)::int AS n FROM fila_motoristas WHERE status = ANY($1::text[])`,
            [FILA1]
          );
          if (f1.rows[0].n < cfg.vagasPresenciais) exigirPresenca(loc);
        }
        const historico = await client.query(
          `SELECT device_id FROM fila_motoristas
            WHERE placa = $1 AND device_id IS NOT NULL
            ORDER BY id DESC LIMIT 1`,
          [placa]
        );
        const celularDeTerceiro = celularTerceiro ||
          Boolean(historico.rowCount && historico.rows[0].device_id !== deviceId);
        if (celularDeTerceiro && justificativaTerceiro.length < 5) {
          throw new Recusa(400, {
            erro: 'Informe uma justificativa (mínimo 5 caracteres) para cadastrar usando celular de terceiros.',
            exige_justificativa_terceiro: true,
          });
        }
        const rel = await infoRelogio();
        const ins = await client.query(
          `INSERT INTO fila_motoristas
             (data_fila, placa, nome, pedido, ip, user_agent, device_token, device_id,
              justificativa_terceiro, origem_cadastro, produto_codigo, quantidade_paletes,
              prioridade_em, status, lat, lng)
           VALUES ($1::date, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11, now(), 'fila_1', $12, $13)
           RETURNING id`,
          [
            rel.hoje, placa, nome, pedido, ipDe(req),
            String(req.headers['user-agent'] || '').slice(0, 300),
            deviceId,
            celularDeTerceiro ? justificativaTerceiro : null,
            celularDeTerceiro ? 'celular_terceiro' : 'celular_proprio',
            produtoCodigo,
            quantidadePaletes,
            loc ? loc.lat : null,
            loc ? loc.lng : null,
          ]
        );
        await logar(
          client, ins.rows[0].id, null, 'fila_1',
          celularDeTerceiro ? 'Entrada pelo PWA usando celular de terceiros' : 'Entrada pelo PWA',
          'motorista',
          {
            justificativa_terceiro: celularDeTerceiro ? justificativaTerceiro : null,
            origem_cadastro: celularDeTerceiro ? 'celular_terceiro' : 'celular_proprio',
          }
        );
        await client.query(`DELETE FROM fila_push WHERE placa = $1`, [placa]);
      });

      broadcastFilaUpdate('entrar-fob', placa);
      res.json(await montarEstado(pool, placa));
    } catch (e) {
      responderErro(res, e, 'fila entrar-fob');
    }
  });

  router.post('/desistir', async (req, res) => {
    const placa = normPlaca(req.body && req.body.placa);
    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida.' });
    }
    try {
      let mudou = false;
      await comTravaDaPlaca(placa, async (client) => {
        const { rows } = await client.query(
          `SELECT id, status FROM fila_motoristas
            WHERE placa = $1 AND status = ANY($2::text[])
            ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [placa, ABERTOS]
        );
        if (!rows.length) {
          return; // já está vazio
        }
        if (!FILA1.includes(rows[0].status)) {
          throw new Recusa(409, { erro: 'Só é possível sair da fila enquanto aguarda o guichê.' });
        }
        await client.query(
          `UPDATE fila_motoristas
              SET status = 'cancelado', motivo = 'Desistência do motorista',
                  status_alterado_em = now(), status_alterado_por = 'motorista'
            WHERE id = $1`,
          [rows[0].id]
        );
        await logar(client, rows[0].id, rows[0].status, 'cancelado', 'Desistência do motorista', 'motorista');
        mudou = true;
      });
      if (mudou) broadcastFilaUpdate('desistir', placa);
      res.json(await montarEstado(pool, placa));
    } catch (e) {
      responderErro(res, e, 'fila desistir');
    }
  });

  router.post('/finalizar-entrega', async (req, res) => {
    const placa = normPlaca(req.body && req.body.placa);
    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida.' });
    }
    try {
      await comTravaDaPlaca(placa, async (client) => {
        const { rows } = await client.query(
          `SELECT id, status FROM fila_motoristas
            WHERE placa = $1 AND status = ANY($2::text[])
            ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [placa, ABERTOS]
        );
        if (!rows.length) {
          throw new Recusa(404, { erro: 'Nenhuma entrega pendente para esta placa.' });
        }
        if (rows[0].status !== 'carregado') {
          throw new Recusa(409, { erro: 'Este veículo ainda não consta como carregado.' });
        }
        const u = await client.query(
          `UPDATE fila_motoristas
              SET status = 'entrega_concluida',
                  entrega_concluida_em = now(),
                  saida_em = COALESCE(saida_em, now()),
                  duracao_minutos = CASE WHEN carregado_em IS NULL THEN NULL
                                         ELSE round(extract(epoch FROM (now() - carregado_em)) / 60)::int END,
                  alerta_tempo = CASE
                                   WHEN carregado_em IS NULL THEN NULL
                                   WHEN now() - carregado_em < interval '30 minutes' THEN 'vermelho'
                                   WHEN now() - carregado_em < interval '60 minutes' THEN 'amarelo'
                                   ELSE NULL
                                 END,
                  status_alterado_em = now(), status_alterado_por = 'motorista'
            WHERE id = $1
            RETURNING duracao_minutos, alerta_tempo`,
          [rows[0].id]
        );
        const d = u.rows[0];
        await logar(
          client, rows[0].id, 'carregado', 'entrega_concluida',
          d.duracao_minutos != null
            ? `Entrega em ${d.duracao_minutos} min${d.alerta_tempo ? ' (alerta ' + d.alerta_tempo + ')' : ''}`
            : 'Entrega concluída',
          'motorista'
        );
      });
      broadcastFilaUpdate('finalizar-entrega', placa);
      res.json({ ok: true, ...await montarEstado(pool, placa) });
    } catch (e) {
      responderErro(res, e, 'fila finalizar-entrega');
    }
  });

  router.post('/desfazer-entrega', async (req, res) => {
    const placa = normPlaca(req.body && req.body.placa);
    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida.' });
    }
    try {
      await comTravaDaPlaca(placa, async (client) => {
        const aberto = await client.query(
          `SELECT 1 FROM fila_motoristas WHERE placa = $1 AND status = ANY($2::text[]) LIMIT 1`,
          [placa, ABERTOS]
        );
        if (aberto.rowCount) {
          throw new Recusa(409, { erro: 'Esta placa já entrou em uma nova fila.' });
        }
        const { rows } = await client.query(
          `SELECT id FROM fila_motoristas
            WHERE placa = $1
              AND status = 'entrega_concluida'
              AND status_alterado_por = 'motorista'
              AND entrega_concluida_em > now() - make_interval(secs => $2)
            ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [placa, cfg.desfazerSeg]
        );
        if (!rows.length) {
          throw new Recusa(409, { erro: 'O prazo de 3 minutos para desfazer já passou.' });
        }
        await client.query(
          `UPDATE fila_motoristas
              SET status = 'carregado', entrega_concluida_em = NULL,
                  duracao_minutos = NULL, alerta_tempo = NULL,
                  status_alterado_em = now(), status_alterado_por = 'motorista'
            WHERE id = $1`,
          [rows[0].id]
        );
        await logar(client, rows[0].id, 'entrega_concluida', 'carregado', 'Entrega desfeita pelo motorista', 'motorista');
      });
      broadcastFilaUpdate('desfazer-entrega', placa);
      res.json(await montarEstado(pool, placa));
    } catch (e) {
      responderErro(res, e, 'fila desfazer-entrega');
    }
  });

  // TV da portaria: apenas Fila 2 (coluna CARGA)
  router.get('/tv-lista', exigirMonitor, async (req, res) => {
    try {
      await processarCiclo();
      const { rows } = await pool.query(
        `SELECT row_number() OVER (ORDER BY ${ORDEM_F2})::int AS posicao,
                id, placa, nome, status,
                ${fmt('COALESCE(liberado_guiche_em, registrado_em)', 'HH24:MI:SS')} AS hora
           FROM fila_motoristas
          WHERE status = ANY($1::text[])
          ORDER BY ${ORDEM_F2}`,
        [FILA2_ATIVOS]
      );
      res.json({ itens: rows });
    } catch (e) {
      responderErro(res, e, 'fila tv-lista');
    }
  });

  router.get('/:id/carga', exigirAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ erro: 'Registro inválido.' });
    }

    try {
      await assegurarBanco();
      const resultado = await pool.query(
        `SELECT id, placa, nome, status, produto, transportadora, nota_fiscal, quantidade
           FROM fila_motoristas
          WHERE id = $1`,
        [id]
      );
      if (!resultado.rowCount) {
        return res.status(404).json({ erro: 'Veículo não encontrado na fila.' });
      }
      if (!['fila_2', 'chamado_carga', 'carregando'].includes(resultado.rows[0].status)) {
        return res.status(409).json({ erro: 'Este veículo não está mais ativo na Fila 2.' });
      }
      res.json(resultado.rows[0]);
    } catch (e) {
      responderErro(res, e, 'fila carga get');
    }
  });

  router.put('/:id/carga', exigirAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ erro: 'Registro inválido.' });
    }

    const nome = String(b.nome || '').trim().replace(/\s+/g, ' ');
    const transportadora = String(b.transportadora || '').trim();
    const operador = String(req.usuarioFila || b.operador || '').trim().slice(0, 60);
    if (nome && (nome.length < 2 || nome.length > 40 || !/^\p{L}[\p{L}' .-]*$/u.test(nome))) {
      return res.status(400).json({ erro: 'Nome do motorista inválido.' });
    }
    if (transportadora.length > 120) {
      return res.status(400).json({ erro: 'Nome da transportadora muito longo.' });
    }
    if (!operador) {
      return res.status(400).json({ erro: 'Informe o nome do operador.' });
    }
    if (!Array.isArray(b.produtos) || b.produtos.length < 1 || b.produtos.length > 20) {
      return res.status(400).json({ erro: 'Informe os produtos da carga.' });
    }

    const produtos = [];
    for (const item of b.produtos) {
      const produto = String(item && item.produto || '').trim();
      const quantidade = String(item && item.quantidade || '').trim();
      const nf = String(item && item.nf || '').trim();
      if (!produto || produto.length > 100 || !quantidade || quantidade.length > 80 || !nf || nf.length > 80) {
        return res.status(400).json({ erro: 'Revise produto, quantidade e nota fiscal.' });
      }
      produtos.push({ produto, quantidade, nf });
    }

    let client;
    try {
      await assegurarBanco();
      client = await pool.connect();
      await client.query('BEGIN');
      const atual = await client.query(
        `SELECT placa, status FROM fila_motoristas WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!atual.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ erro: 'Veículo não encontrado na fila.' });
      }
      if (!['fila_2', 'chamado_carga', 'carregando'].includes(atual.rows[0].status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ erro: 'Este veículo não está mais ativo na Fila 2.' });
      }

      const primeiroProduto = produtos[0];
      await client.query(
        `UPDATE fila_motoristas
            SET nome = COALESCE(NULLIF($2, ''), nome),
                produto = $3,
                transportadora = $4,
                nota_fiscal = $5,
                quantidade = $6
          WHERE id = $1`,
        [
          id,
          nome,
          JSON.stringify(produtos),
          transportadora || null,
          primeiroProduto.nf,
          primeiroProduto.quantidade
        ]
      );
      await logar(
        client,
        id,
        atual.rows[0].status,
        atual.rows[0].status,
        'Dados da carga FOB atualizados',
        operador
      );
      await client.query('COMMIT');

      const placa = normPlaca(atual.rows[0].placa);
      broadcastFilaUpdate('carga', placa);
      res.json({
        ok: true,
        id,
        placa,
        nome: nome || undefined,
        produto: JSON.stringify(produtos),
        transportadora: transportadora || null,
        nota_fiscal: primeiroProduto.nf,
        quantidade: primeiroProduto.quantidade,
        operador
      });
    } catch (e) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      responderErro(res, e, 'fila carga put');
    } finally {
      if (client) client.release();
    }
  });

  router.get('/saldo', exigirAdmin, async (req, res) => {
    try {
      await assegurarBanco();
      const resultado = await pool.query(`
        SELECT p.codigo, p.apelido, COALESCE(s.saldo_paletes, 0)::int AS saldo_paletes,
               s.atualizado_em, s.atualizado_por,
               COALESCE((
                 SELECT sum(f.quantidade_paletes)
                   FROM fila_motoristas f
                  WHERE f.produto_codigo = p.codigo AND f.status = ANY($3::text[])
               ), 0)::int AS comprometido_paletes
          FROM unnest($1::varchar[], $2::varchar[]) AS p(codigo, apelido)
          LEFT JOIN fila_saldos s ON s.produto_codigo = p.codigo
         ORDER BY p.codigo
      `, [PRODUTOS.map((p) => p.codigo), PRODUTOS.map((p) => p.apelido), ATIVOS_COM_RESERVA]);
      res.json({ itens: resultado.rows });
    } catch (e) {
      responderErro(res, e, 'fila saldo get');
    }
  });

  router.put('/saldo/:codigo', exigirAdmin, async (req, res) => {
    const codigo = String(req.params.codigo || '').trim().toUpperCase();
    const saldoNovo = Number(req.body && req.body.saldo_paletes);
    const operador = String(req.usuarioFila || (req.body && req.body.operador) || '').trim().slice(0, 60);
    if (!CODIGOS_PRODUTO.has(codigo)) {
      return res.status(400).json({ erro: 'Produto inválido.' });
    }
    if (!Number.isSafeInteger(saldoNovo) || saldoNovo < 0 || saldoNovo > 1000000) {
      return res.status(400).json({ erro: 'O saldo deve ser um número inteiro entre 0 e 1.000.000 paletes.' });
    }
    if (!operador) {
      return res.status(400).json({ erro: 'Informe o nome do operador.' });
    }

    let client;
    try {
      await assegurarBanco();
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        ['fila:saldo:' + codigo]
      );
      const atual = await client.query(
        `SELECT saldo_paletes FROM fila_saldos WHERE produto_codigo = $1 FOR UPDATE`,
        [codigo]
      );
      const saldoAnterior = atual.rowCount ? Number(atual.rows[0].saldo_paletes) : 0;
      const novo = await client.query(
        `INSERT INTO fila_saldos (produto_codigo, saldo_paletes, atualizado_em, atualizado_por)
         VALUES ($1, $2, now(), $3)
         ON CONFLICT (produto_codigo) DO UPDATE
           SET saldo_paletes = EXCLUDED.saldo_paletes,
               atualizado_em = now(), atualizado_por = EXCLUDED.atualizado_por
         RETURNING saldo_paletes, atualizado_em, atualizado_por`,
        [codigo, saldoNovo, operador]
      );
      await client.query(
        `INSERT INTO fila_saldos_log (produto_codigo, saldo_anterior, saldo_novo, operador)
         VALUES ($1, $2, $3, $4)`,
        [codigo, saldoAnterior, saldoNovo, operador]
      );
      await client.query('COMMIT');
      broadcastFilaUpdate('saldo', null);
      res.json({ ok: true, codigo, ...novo.rows[0] });
    } catch (e) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      responderErro(res, e, 'fila saldo put');
    } finally {
      if (client) client.release();
    }
  });

  router.get('/lista', exigirAdmin, async (req, res) => {
    try {
      await processarCiclo();
      const data = /^\d{4}-\d{2}-\d{2}$/.test(req.query.data || '') ? req.query.data : null;
      const { rows } = await pool.query(
        `SELECT id, placa, nome, pedido, status, motivo,
                chamada_count AS chamadas_guiche, chamada_count, ultima_chamada_em,
                (EXTRACT(EPOCH FROM ultima_chamada_em) * 1000)::bigint AS ultima_chamada_ts,
                produto_codigo, quantidade_paletes, justificativa_terceiro, origem_cadastro,
                ${fmt('registrado_em', 'HH24:MI:SS')} AS hora,
                ${fmt('registrado_em', 'DD/MM/YYYY HH24:MI:SS')} AS registrado_txt,
                ${fmt('liberado_guiche_em', 'HH24:MI:SS')} AS liberado_hora,
                ${fmt('carregado_em', 'HH24:MI:SS')} AS carregado_hora,
                ${fmt('entrega_concluida_em', 'HH24:MI:SS')} AS entrega_hora,
                duracao_minutos, alerta_tempo,
                ${fmt('status_alterado_em', 'HH24:MI:SS')} AS alterado_hora,
                status_alterado_por,
                EXISTS (
                  SELECT 1 FROM fila_bloqueios b
                   WHERE b.placa = fila_motoristas.placa AND b.ate > now()
                ) AS bloqueio_ativo
           FROM fila_motoristas
          WHERE status = ANY($2::text[])
             OR data_fila = COALESCE($1::date, (now() AT TIME ZONE '${TZ}')::date)
          ORDER BY CASE
                     WHEN status = ANY($3::text[]) THEN 0
                     WHEN status = ANY($4::text[]) THEN 1
                     WHEN status = 'carregado' THEN 2
                     ELSE 3
                   END,
                   CASE
                     WHEN status = ANY($3::text[]) THEN registrado_em
                     WHEN status = ANY($4::text[]) THEN COALESCE(liberado_guiche_em, registrado_em)
                     ELSE registrado_em
                   END,
                   id`,
        [data, ABERTOS, FILA1, FILA2_ATIVOS]
      );
      const [saldos, compromissos] = await Promise.all([
        pool.query(`SELECT produto_codigo, saldo_paletes FROM fila_saldos`),
        pool.query(`
          SELECT id, produto_codigo, quantidade_paletes, status
            FROM fila_motoristas
           WHERE produto_codigo = ANY($1::varchar[]) AND status = ANY($2::text[])
           ORDER BY produto_codigo,
                    CASE
                      WHEN status = 'carregando' THEN 0
                      WHEN status = ANY($3::text[]) THEN 1
                      ELSE 2
                    END,
                    CASE WHEN status = ANY($3::text[])
                         THEN COALESCE(liberado_guiche_em, registrado_em)
                         ELSE COALESCE(prioridade_em, registrado_em)
                     END,
                    id
        `, [PRODUTOS.map((p) => p.codigo), ATIVOS_COM_RESERVA, FILA2])
      ]);
      const saldoPorProduto = new Map(
        saldos.rows.map((item) => [item.produto_codigo, Number(item.saldo_paletes)])
      );
      const comprometidoPorProduto = new Map();
      const farolPorId = new Map();
      for (const item of compromissos.rows) {
        if (item.quantidade_paletes == null) continue;
        const quantidade = Number(item.quantidade_paletes) || 0;
        const acumulado = (comprometidoPorProduto.get(item.produto_codigo) || 0) + quantidade;
        const saldo = saldoPorProduto.get(item.produto_codigo) || 0;
        farolPorId.set(
          item.id,
          saldo - acumulado >= cfg.saldoMargemPaletes ? 'verde' : 'amarelo'
        );
        comprometidoPorProduto.set(item.produto_codigo, acumulado);
      }
      rows.forEach((item) => { item.farol = farolPorId.get(item.id) || null; });
      const d = await pool.query(
        `SELECT to_char(COALESCE($1::date, (now() AT TIME ZONE '${TZ}')::date), 'DD/MM/YYYY') AS data_txt,
                to_char(now() AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI:SS') AS emitido_em`,
        [data]
      );
      res.json({
        data: d.rows[0].data_txt,
        emitido_em: d.rows[0].emitido_em,
        janela_chamada_seg: cfg.chamadaJanelaSeg,
        total: rows.length,
        itens: rows,
      });
    } catch (e) {
      responderErro(res, e, 'fila lista');
    }
  });

  // Troca de status pela operação (painel do faturista).
  // Transições permitidas (destino <- origens):
  const TRANSICOES = {
    fila_1: ['chamado_guiche'],
    chamado_guiche: FILA1,
    fila_2: [...FILA1, 'chamado_carga', 'carregando'], // liberar para Fila 2 (ou voltar à espera)
    chamado_carga: FILA2,
    carregando: FILA2,
    carregado: ['fila_2', 'chamado_carga', 'carregando'],
    ausente: ESPERA,
    cancelado: [...ESPERA, 'carregando'], // estorno: só antes de carregar
  };

  // Regras:
  //   chamado_guiche: soma 1 em chamada_count e inicia o prazo; os dois primeiros no-shows
  //                   voltam ao fim da Fila 1, o terceiro encerra como ausente.
  //   fila_2:         grava liberado_guiche_em (só na primeira vez)
  //   carregado:      grava carregado_em (some da TV)
  router.post('/:id/status', exigirAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { status, motivo, operador } = req.body || {};
    if (!Number.isInteger(id)) {
      return res.status(400).json({ erro: 'Registro inválido.' });
    }
    if (!TRANSICOES[status]) {
      return res.status(400).json({ erro: 'Status inválido.' });
    }
    const op = String(req.usuarioFila || operador || '').trim().slice(0, 60);
    if (!op) {
      return res.status(400).json({ erro: 'Informe o nome do operador.' });
    }
    let mot = String(motivo || '').trim().slice(0, 300);
    if (STATUS_COM_MOTIVO.includes(status) && mot.length < 3) {
      return res.status(400).json({ erro: 'Informe o motivo.' });
    }

    const client = await pool.connect();
    try {
      await assegurarBanco();
      await client.query('BEGIN');
      const atual = await client.query(
        `SELECT placa, nome, status, chamadas_guiche, chamada_count,
                produto_codigo, quantidade_paletes
           FROM fila_motoristas WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!atual.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ erro: 'Não encontrado.' });
      }
      const de = atual.rows[0].status;
      if (!TRANSICOES[status].includes(de)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ erro: `Não é possível passar de "${de}" para "${status}".` });
      }

      let novo = status;
      let chamadas = atual.rows[0].chamada_count;

      if (status === 'chamado_guiche') {
        if (chamadas >= 3) {
          await client.query('ROLLBACK');
          return res.status(409).json({ erro: 'As 3 chamadas já foram feitas. Aguarde o fim do prazo da última chamada.' });
        }
        chamadas += 1;
      }

      if (status === 'carregado' && atual.rows[0].produto_codigo && atual.rows[0].quantidade_paletes) {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext($1))`,
          ['fila:saldo:' + atual.rows[0].produto_codigo]
        );
        const estoque = await client.query(
          `SELECT saldo_paletes FROM fila_saldos WHERE produto_codigo = $1 FOR UPDATE`,
          [atual.rows[0].produto_codigo]
        );
        const demanda = Number(atual.rows[0].quantidade_paletes);
        const saldoAtual = estoque.rowCount ? Number(estoque.rows[0].saldo_paletes) : 0;
        const filaProduto = await listarCompromissos(client, atual.rows[0].produto_codigo);
        let comprometidoAFrente = 0;
        for (const item of filaProduto.rows) {
          if (item.id === id) break;
          comprometidoAFrente += Number(item.quantidade_paletes) || 0;
        }
        const coberturaDoVeiculo = saldoAtual - comprometidoAFrente;
        if (coberturaDoVeiculo < demanda) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            erro: `Saldo sem cobertura para esta posição: disponíveis após compromissos anteriores ${Math.max(0, coberturaDoVeiculo)}, necessários ${demanda}.`,
            saldo_insuficiente: true,
          });
        }
        await client.query(
          `UPDATE fila_saldos
              SET saldo_paletes = saldo_paletes - $2, atualizado_em = now(), atualizado_por = $3
            WHERE produto_codigo = $1`,
          [atual.rows[0].produto_codigo, demanda, op]
        );
        await client.query(
          `INSERT INTO fila_saldos_log (produto_codigo, saldo_anterior, saldo_novo, operador)
           VALUES ($1, $2, $3, $4)`,
          [atual.rows[0].produto_codigo, saldoAtual, saldoAtual - demanda, op]
        );
      }

      await client.query(
        `UPDATE fila_motoristas
            SET status = $2::text,
                motivo = $3,
                status_alterado_em = now(),
                status_alterado_por = $4,
                chamadas_guiche = $5,
                chamada_count = $5,
                ultima_chamada_em = CASE WHEN $2::text = 'chamado_guiche' THEN now() ELSE ultima_chamada_em END,
                prioridade_em = CASE WHEN $2::text = 'fila_2'
                                     THEN COALESCE(prioridade_em, now()) ELSE prioridade_em END,
                liberado_guiche_em = CASE WHEN $2::text = 'fila_2'
                                          THEN COALESCE(liberado_guiche_em, now()) ELSE liberado_guiche_em END,
                carregado_em = CASE WHEN $2::text = 'carregado' THEN now() ELSE carregado_em END,
                saida_em = CASE WHEN $2::text = 'carregado' THEN now() ELSE saida_em END
          WHERE id = $1`,
        [id, novo, mot || null, op, chamadas]
      );
      await logar(
        client, id, de, novo,
        novo === 'chamado_guiche' ? `Chamada ${chamadas}/3${mot ? ' — ' + mot : ''}` : mot,
        op
      );
      await client.query('COMMIT');
      const placaAtual = atual.rows[0].placa || null;
      if (placaAtual) {
        if (novo === 'chamado_guiche') {
          pushDaPlaca(normPlaca(placaAtual), {
            titulo: 'Compareça à expedição',
            corpo: `Chamada ${chamadas} de 3 no guichê. Placa ${normPlaca(placaAtual)}.`,
            tag: 'fila-chamada'
          });
        } else if (novo === 'chamado_carga') {
          pushDaPlaca(normPlaca(placaAtual), {
            titulo: 'Sua vez de carregar',
            corpo: `Dirija-se à área de carregamento. Placa ${normPlaca(placaAtual)}.`,
            tag: 'fila-chamada'
          });
        }
        const chamadaEmitida = novo === 'chamado_guiche' || novo === 'chamado_carga';
        broadcastFilaUpdate('status', placaAtual, chamadaEmitida);
        if (chamadaEmitida) {
          broadcastChamada(novo === 'chamado_carga' ? 'carga-call' : 'guiche-call', {
            id,
            placa: normPlaca(placaAtual),
            nome: atual.rows[0].nome || '',
            chamadas_guiche: chamadas,
            operador: op,
            ts: Date.now(),
            replay: false
          });
        }
      }
      res.json({ ok: true, status: novo, chamadas_guiche: chamadas, chamada_count: chamadas });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if (e instanceof Recusa) {
        return res.status(e.status).json(e.corpo);
      }
      console.error('fila status', e);
      res.status(500).json({ erro: 'Erro interno.' });
    } finally {
      client.release();
    }
  });

  // Aviso para a TV da portaria. Corpo: { tipo: 'aviso' | 'atencao', texto, segundos?, operador? }
  // O nome no rodapé da TV é o usuário autenticado (req.usuarioFila); 'operador' só vale
  // quando o acesso é pela chave x-fila-admin.
  router.post('/aviso', exigirAdmin, (req, res) => {
    const b = req.body || {};
    const tipo = String(b.tipo || '').trim().toLowerCase();
    const texto = String(b.texto || '').replace(/\s+/g, ' ').trim();
    const op = String(req.usuarioFila || b.operador || '').trim().slice(0, 60);
    let seg = Math.round(Number(b.segundos));
    if (!Number.isFinite(seg)) seg = 60;
    seg = Math.min(1800, Math.max(10, seg));

    if (!AVISO_TIPOS.includes(tipo)) {
      return res.status(400).json({ erro: 'Escolha o tipo: Aviso ou Atenção.' });
    }
    if (texto.length < 3) {
      return res.status(400).json({ erro: 'Escreva a mensagem do aviso.' });
    }
    if (texto.length > AVISO_MAX_CARACTERES) {
      return res.status(400).json({ erro: `A mensagem pode ter no máximo ${AVISO_MAX_CARACTERES} caracteres.` });
    }
    if (!op) {
      return res.status(400).json({ erro: 'Não foi possível identificar quem está enviando.' });
    }

    const aviso = { id: Date.now(), tipo, texto, operador: op, fim: Date.now() + seg * 1000 };
    avisoAtual = aviso;
    clearTimeout(avisoTimer);
    avisoTimer = setTimeout(() => {
      if (avisoAtual && avisoAtual.id === aviso.id) avisoAtual = null;
    }, seg * 1000);

    console.log(`[fila] aviso TV (${tipo}) por ${op}: ${texto}`);
    const dados = avisoPublico(aviso);
    broadcastAviso('aviso', dados);
    pushDoAviso({
      titulo: tipo === 'atencao' ? 'ATENÇÃO — Expedição' : 'Aviso da expedição',
      corpo: texto,
      tag: 'fila-aviso'
    }, seg);
    res.json({ ok: true, ...dados });
  });

  // Tira o aviso da TV
  router.delete('/aviso', exigirAdmin, (req, res) => {
    avisoAtual = null;
    clearTimeout(avisoTimer);
    broadcastAviso('aviso-limpar', { ts: Date.now() });
    res.json({ ok: true });
  });

  // Cadastro rápido de motorista novo/esporádico direto na Fila 2 (sem passar pelo PWA).
  // Não é barrado por bloqueio remoto: é exatamente o caminho do motorista penalizado.
  router.post('/novo-fila2', exigirAdmin, async (req, res) => {
    const b = req.body || {};
    const placa = normPlaca(b.placa);
    const nome = String(b.nome || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    const pedido = String(b.pedido || '').trim().slice(0, 30) || null;
    const produtoCodigo = String(b.produto_codigo || '').trim().toUpperCase();
    const quantidadePaletes = Number(b.quantidade_paletes);
    const op = String(req.usuarioFila || b.operador || '').trim().slice(0, 60);

    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida. Exemplos: ABC1234 ou ABC1D23.' });
    }
    if (nome.length < 2 || !/^\p{L}[\p{L}' .-]*$/u.test(nome)) {
      return res.status(400).json({ erro: 'Informe o nome do motorista.' });
    }
    if (!op) {
      return res.status(400).json({ erro: 'Informe o nome do operador.' });
    }
    if (!CODIGOS_PRODUTO.has(produtoCodigo)) {
      return res.status(400).json({ erro: 'Selecione um produto válido.' });
    }
    if (!Number.isSafeInteger(quantidadePaletes) || quantidadePaletes < 1 || quantidadePaletes > 500) {
      return res.status(400).json({ erro: 'Informe a quantidade de paletes (de 1 a 500).' });
    }

    try {
      await processarCiclo();
      const id = await comTravaDaPlaca(placa, async (client) => {
        const atual = await montarEstado(client, placa);
        if (atual.cooldown_ativo) {
          throw new Recusa(429, {
            erro: 'Esta placa ainda está no intervalo obrigatório após a saída.',
            cooldown_ativo: true,
            cooldown_restante_ms: atual.cooldown_restante_ms,
            cooldown_ate_ts: atual.cooldown_ate_ts,
          });
        }
        if (atual.status !== 'vazio') {
          throw new Recusa(409, {
            erro: `A placa ${placa} já tem um ciclo em andamento (${atual.status}). Use as ações da linha dela.`,
            estado_atual: atual,
          });
        }
        const rel = await infoRelogio();
        const ins = await client.query(
          `INSERT INTO fila_motoristas
             (data_fila, placa, nome, pedido, ip, user_agent,
              produto_codigo, quantidade_paletes, prioridade_em, origem_cadastro,
              status, liberado_guiche_em, status_alterado_em, status_alterado_por)
           VALUES ($1::date, $2, $3, $4, $5, 'painel', $6, $7, now(), 'painel',
                   'fila_2', now(), now(), $8)
           RETURNING id`,
          [rel.hoje, placa, nome, pedido, ipDe(req), produtoCodigo, quantidadePaletes, op]
        );
        await logar(
          client, ins.rows[0].id, null, 'fila_2', 'Cadastro direto na Fila 2 pelo painel', op,
          { origem_cadastro: 'painel' }
        );
        return ins.rows[0].id;
      });
      broadcastFilaUpdate('novo-fila2', placa);
      res.json({ ok: true, id, estado: await montarEstado(pool, placa) });
    } catch (e) {
      responderErro(res, e, 'fila novo-fila2');
    }
  });

  // Bloqueios de acesso remoto ativos (para a aba Relatório/Auditoria)
  router.get('/bloqueios', exigirAdmin, async (req, res) => {
    try {
      await assegurarBanco();
      const { rows } = await pool.query(
        `SELECT placa, motivo, criado_por,
                ${fmt('ate', 'DD/MM/YYYY HH24:MI')} AS ate_txt,
                ${fmt('criado_em', 'DD/MM/YYYY HH24:MI')} AS criado_txt
           FROM fila_bloqueios
          WHERE ate > now()
          ORDER BY ate`
      );
      res.json({ itens: rows });
    } catch (e) {
      responderErro(res, e, 'fila bloqueios');
    }
  });

  // Aplica (ou renova) restrição de acesso remoto por placa.
  // Corpo: { placa, horas | ate, motivo, operador }
  //   horas: número (ex.: 24)              ate: "2026-12-05T18:00" (horário de Brasília) ou ISO com fuso
  router.post('/bloquear', exigirAdmin, async (req, res) => {
    const b = req.body || {};
    const placa = normPlaca(b.placa);
    const op = String(req.usuarioFila || b.operador || '').trim().slice(0, 60);
    const mot = String(b.motivo || '').trim().slice(0, 300);

    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida.' });
    }
    if (!op) {
      return res.status(400).json({ erro: 'Informe o nome do operador.' });
    }
    if (mot.length < 3) {
      return res.status(400).json({ erro: 'Informe o motivo do bloqueio.' });
    }

    let ate;
    if (b.ate) {
      let s = String(b.ate).trim();
      if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
        s += '-03:00'; // sem fuso informado = horário de Brasília
      }
      ate = new Date(s);
    } else if (Number.isFinite(Number(b.horas)) && Number(b.horas) > 0) {
      ate = new Date(Date.now() + Number(b.horas) * 3600 * 1000);
    }
    if (!ate || Number.isNaN(ate.getTime())) {
      return res.status(400).json({ erro: 'Informe "horas" ou uma data/hora válida em "ate".' });
    }
    if (ate.getTime() <= Date.now()) {
      return res.status(400).json({ erro: 'A data/hora do bloqueio precisa estar no futuro.' });
    }
    if (ate.getTime() > Date.now() + 365 * 24 * 3600 * 1000) {
      return res.status(400).json({ erro: 'O bloqueio não pode passar de 1 ano.' });
    }

    try {
      await assegurarBanco();
      const { rows } = await pool.query(
        `INSERT INTO fila_bloqueios (placa, ate, motivo, criado_por)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (placa) DO UPDATE
            SET ate = EXCLUDED.ate, motivo = EXCLUDED.motivo,
                criado_por = EXCLUDED.criado_por, criado_em = now()
         RETURNING placa, ${fmt('ate', 'DD/MM/YYYY HH24:MI')} AS ate_txt`,
        [placa, ate.toISOString(), mot, op]
      );
      broadcastFilaUpdate('bloqueio', placa);
      res.json({ ok: true, placa: rows[0].placa, ate: rows[0].ate_txt });
    } catch (e) {
      responderErro(res, e, 'fila bloquear');
    }
  });

  // Remove a restrição de acesso remoto da placa
  router.delete('/bloquear/:placa', exigirAdmin, async (req, res) => {
    const placa = normPlaca(req.params.placa);
    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida.' });
    }
    try {
      await assegurarBanco();
      const r = await pool.query(`DELETE FROM fila_bloqueios WHERE placa = $1`, [placa]);
      if (!r.rowCount) {
        return res.status(404).json({ erro: 'Esta placa não tem bloqueio ativo.' });
      }
      broadcastFilaUpdate('desbloqueio', placa);
      res.json({ ok: true, placa });
    } catch (e) {
      responderErro(res, e, 'fila desbloquear');
    }
  });

  if (!GEO_ATIVA) {
    console.warn('[fila] FILA_CD_LAT/FILA_CD_LNG ausentes: trava de localização DESLIGADA.');
  }

  if (!cfg.monitorKey || !cfg.adminKey) {
    console.warn('[fila] Defina FILA_MONITOR_KEY e FILA_ADMIN_KEY.');
  }

  const cicloTimer = setInterval(() => {
    processarCiclo().catch((e) => console.error('fila ciclo automático', e));
  }, 15000);
  cicloTimer.unref();

  app.use('/api/fila', router);
};
