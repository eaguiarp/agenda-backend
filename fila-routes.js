// fila-routes.js — Fila FOB de motoristas (AgendaCD)
// Modelo em 2 filas (Guichê -> Carregamento). Sem QR Code, geolocalização ou SAP.
// Uso no server.js (já existente, não precisa mudar):
//   require('./fila-routes')(app, pool);
//
// Variáveis de ambiente (Railway):
//   FILA_MONITOR_KEY  chave da TV da portaria (obrigatória)
//   FILA_ADMIN_KEY    chave da faturista/operadores (obrigatória)
//   FILA_HORA_INICIO  hora de abertura da entrada pelo PWA, padrão 0
//   FILA_HORA_FIM     hora de fechamento da entrada pelo PWA, padrão 23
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

const TZ = 'America/Sao_Paulo';
const RE_PLACA = /^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/; // antiga (ABC1234) e Mercosul (ABC1D23)

const FILA1 = ['fila_1', 'chamado_guiche'];
const FILA2 = ['fila_2', 'chamado_carga'];
const ESPERA = [...FILA1, ...FILA2];
const ABERTOS = [...ESPERA, 'carregando', 'carregado'];
const STATUS_VALIDOS = [...ABERTOS, 'entrega_concluida', 'ausente', 'cancelado'];
const STATUS_COM_MOTIVO = ['ausente', 'cancelado'];

const cfg = {
  monitorKey: process.env.FILA_MONITOR_KEY || '',
  adminKey: process.env.FILA_ADMIN_KEY || '',
  horaInicio: parseInt(process.env.FILA_HORA_INICIO || '0', 10),
  horaFim: parseInt(process.env.FILA_HORA_FIM || '23', 10),
  maxPorIp10min: 15,
  desfazerSeg: 195, // 3 min + folga de rede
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

// Ordem das filas: retidos revalidados, retidos pendentes, demais.
const TIER = `
  CASE
    WHEN retido_de IS NOT NULL AND revalidado_em IS NOT NULL THEN 0
    WHEN retido_de IS NOT NULL AND revalidado_em IS NULL THEN 1
    ELSE 2
  END`;
const ORDEM_F1 = `${TIER}, registrado_em, id`;
const ORDEM_F2 = `${TIER}, COALESCE(liberado_guiche_em, registrado_em), id`;

module.exports = function montarFila(app, pool, verificarAcesso) {
  const router = express.Router();
  const filaSseClients = new Set();

  function broadcastFilaUpdate(type, placa) {
    const placaNormalizada = placa ? normPlaca(placa) : null;
    const payload = JSON.stringify({
      type,
      placa: placaNormalizada,
      ts: Date.now()
    });
    const message = `event: fila-update\ndata: ${payload}\n\n`;

    for (const client of Array.from(filaSseClients)) {
      if (placaNormalizada && client.placa && client.placa !== placaNormalizada) continue;
      try {
        client.res.write(message);
      } catch (e) {
        clearInterval(client.heartbeat);
        filaSseClients.delete(client);
        client.res.end();
      }
    }
  }

  function broadcastChamadaGuiche(chamada) {
    const message = `event: guiche-call\ndata: ${JSON.stringify(chamada)}\n\n`;
    for (const client of Array.from(filaSseClients)) {
      if (client.placa && client.placa !== chamada.placa) continue;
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
      CREATE TABLE IF NOT EXISTS fila_config (
        id int PRIMARY KEY DEFAULT 1,
        modo text NOT NULL DEFAULT 'normal',
        alterado_em timestamptz NOT NULL DEFAULT now(),
        alterado_por text
      )
    `);
    await pool.query(`
      INSERT INTO fila_config (id, modo, alterado_por)
      VALUES (1, 'normal', 'sistema')
      ON CONFLICT (id) DO NOTHING
    `);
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
        ADD COLUMN IF NOT EXISTS em_contingencia boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS retido_de date,
        ADD COLUMN IF NOT EXISTS revalidado_em timestamptz,
        ADD COLUMN IF NOT EXISTS pedido varchar(30),
        ADD COLUMN IF NOT EXISTS device_token varchar(80),
        ADD COLUMN IF NOT EXISTS produto text,
        ADD COLUMN IF NOT EXISTS transportadora text,
        ADD COLUMN IF NOT EXISTS nota_fiscal text,
        ADD COLUMN IF NOT EXISTS quantidade text,
        ADD COLUMN IF NOT EXISTS chamadas_guiche int NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS liberado_guiche_em timestamptz,
        ADD COLUMN IF NOT EXISTS carregado_em timestamptz,
        ADD COLUMN IF NOT EXISTS entrega_concluida_em timestamptz,
        ADD COLUMN IF NOT EXISTS duracao_minutos int,
        ADD COLUMN IF NOT EXISTS alerta_tempo varchar(10)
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

  // ---------- RELÓGIO / MODO ----------

  async function infoRelogio() {
    await assegurarBanco();
    const { rows } = await pool.query(`
      SELECT
        (now() AT TIME ZONE $1)::date::text AS hoje,
        ((now() AT TIME ZONE $1)::date - 1)::text AS ontem,
        extract(hour FROM now() AT TIME ZONE $1)::int AS hora
    `, [TZ]);
    return rows[0];
  }

  async function janela() {
    const r = await infoRelogio();
    return { aberta: r.hora >= cfg.horaInicio && r.hora < cfg.horaFim, hora: r.hora };
  }

  const msgFechada = () =>
    `Fila online fechada. Funciona das ${String(cfg.horaInicio).padStart(2, '0')}h às ${String(cfg.horaFim).padStart(2, '0')}h.`;

  async function obterModo() {
    await assegurarBanco();
    const { rows } = await pool.query(
      `SELECT modo, to_char(alterado_em AT TIME ZONE $1, 'DD/MM/YYYY HH24:MI:SS') AS alterado_em, alterado_por
         FROM fila_config WHERE id = 1`,
      [TZ]
    );
    return rows[0] || { modo: 'normal', alterado_em: null, alterado_por: null };
  }

  // ---------- CONTINGÊNCIA / VIRADA DO DIA ----------
  // 1) Retém na virada quem estava em fila_1/fila_2 no modo contingência (registrado 00h–18h)
  //    e exige revalidação das 06h às 06h59. Veículos 'carregado' e 'carregando' não entram.
  // 2) Quem não foi retido e ficou em espera de dia anterior é cancelado.
  // 3) Após 07h, retido que não revalidou vira 'ausente'.

  async function executarCiclo() {
    const rel = await infoRelogio();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(`
        UPDATE fila_motoristas
           SET data_fila = $1::date,
               retido_de = data_fila,
               revalidado_em = NULL
         WHERE data_fila = $2::date
           AND retido_de IS NULL
           AND em_contingencia = true
           AND status = ANY($4::text[])
           AND extract(hour FROM registrado_em AT TIME ZONE $3)::int < 18
      `, [rel.hoje, rel.ontem, TZ, ESPERA]);

      await client.query(`
        WITH alvo AS (
          SELECT id, status AS anterior
            FROM fila_motoristas
           WHERE data_fila < $1::date
             AND status = ANY($2::text[])
             FOR UPDATE
        ), upd AS (
          UPDATE fila_motoristas f
             SET status = 'cancelado',
                 motivo = 'Fila encerrada na virada do dia',
                 status_alterado_em = now(),
                 status_alterado_por = 'sistema'
            FROM alvo
           WHERE f.id = alvo.id
          RETURNING f.id, alvo.anterior
        )
        INSERT INTO fila_log (fila_id, status_anterior, status_novo, motivo, operador)
        SELECT id, anterior, 'cancelado', 'Fila encerrada na virada do dia', 'sistema' FROM upd
      `, [rel.hoje, ESPERA]);

      if (rel.hora >= 7) {
        await client.query(`
          WITH alvo AS (
            SELECT id, status AS anterior
              FROM fila_motoristas
             WHERE data_fila = $1::date
               AND retido_de IS NOT NULL
               AND revalidado_em IS NULL
               AND status = ANY($2::text[])
               FOR UPDATE
          ), upd AS (
            UPDATE fila_motoristas f
               SET status = 'ausente',
                   motivo = 'Não revalidou entre 06h e 07h',
                   status_alterado_em = now(),
                   status_alterado_por = 'sistema'
              FROM alvo
             WHERE f.id = alvo.id
            RETURNING f.id, alvo.anterior
          )
          INSERT INTO fila_log (fila_id, status_anterior, status_novo, motivo, operador)
          SELECT id, anterior, 'ausente', 'Não revalidou entre 06h e 07h', 'sistema' FROM upd
        `, [rel.hoje, ESPERA]);
      }

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  // Executa no máximo a cada 15s (os motoristas consultam a cada 12s)
  let cicloPromise = null;
  let cicloUltimo = 0;
  function processarCiclo() {
    if (Date.now() - cicloUltimo < 15000) {
      return Promise.resolve();
    }
    if (!cicloPromise) {
      cicloPromise = executarCiclo()
        .then(() => { cicloUltimo = Date.now(); })
        .finally(() => { cicloPromise = null; });
    }
    return cicloPromise;
  }

  // ---------- ESTADO DA PLACA (contrato do PWA) ----------

  async function montarEstado(db, placa) {
    const rel = await infoRelogio();
    const { rows } = await db.query(`
      SELECT id, placa, nome, pedido, status, chamadas_guiche, retido_de,
             (revalidado_em IS NOT NULL) AS revalidado,
             ${fmt('registrado_em')} AS registrado_txt,
             ${fmt('liberado_guiche_em')} AS liberado_txt,
             ${fmt('carregado_em')} AS carregado_txt
        FROM fila_motoristas
       WHERE placa = $1 AND status = ANY($2::text[])
       ORDER BY id DESC
       LIMIT 1
    `, [placa, ABERTOS]);

    if (!rows.length) {
      const b = await db.query(`
        SELECT motivo, ${fmt('ate')} AS ate_txt
          FROM fila_bloqueios
         WHERE placa = $1 AND ate > now()
      `, [placa]);
      const bloqueado = b.rowCount > 0;
      return {
        status: 'vazio',
        placa,
        nome: null,
        pedido: null,
        posicao: null,
        previsao_minutos: null,
        chamadas_guiche: 0,
        registrado_em: null,
        liberado_guiche_em: null,
        carregado_em: null,
        bloqueado_remoto: bloqueado,
        motivo_bloqueio: bloqueado
          ? `Acesso remoto suspenso até ${b.rows[0].ate_txt}${b.rows[0].motivo ? ' — ' + b.rows[0].motivo : ''}.`
          : null,
        precisa_revalidar: false,
      };
    }

    const r = rows[0];
    const naFila1 = FILA1.includes(r.status);
    const naFila2 = FILA2.includes(r.status);

    let posicao = null;
    let previsao = null;
    if (naFila1 || naFila2) {
      const p = await db.query(`
        SELECT pos FROM (
          SELECT id, row_number() OVER (ORDER BY ${naFila1 ? ORDEM_F1 : ORDEM_F2})::int AS pos
            FROM fila_motoristas
           WHERE data_fila = (SELECT data_fila FROM fila_motoristas WHERE id = $1)
             AND status = ANY($2::text[])
        ) t WHERE id = $1
      `, [r.id, naFila1 ? FILA1 : FILA2]);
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
    }

    return {
      status: r.status,
      placa: r.placa,
      nome: r.nome,
      pedido: r.pedido,
      posicao,
      previsao_minutos: previsao,
      chamadas_guiche: r.chamadas_guiche,
      registrado_em: r.registrado_txt,
      liberado_guiche_em: r.liberado_txt,
      carregado_em: r.carregado_txt,
      bloqueado_remoto: false, // com ciclo aberto o motorista segue normalmente
      motivo_bloqueio: null,
      precisa_revalidar: rel.hora === 6 && !!r.retido_de && !r.revalidado && ESPERA.includes(r.status),
    };
  }

  async function logar(client, id, anterior, novo, motivo, operador) {
    await client.query(
      `INSERT INTO fila_log (fila_id, status_anterior, status_novo, motivo, operador)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, anterior, novo, motivo || null, operador]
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

  // Erro "de negócio": vira resposta HTTP sem log de falha
  class Recusa extends Error {
    constructor(status, corpo) {
      super(corpo.erro || 'Recusado');
      this.status = status;
      this.corpo = corpo;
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

    if (chamadaRecente) {
      res.write(`event: guiche-call\ndata: ${JSON.stringify({
        ...chamadaRecente,
        replay: true
      })}\n\n`);
    }

    req.on('close', () => {
      clearInterval(client.heartbeat);
      filaSseClients.delete(client);
    });
  });

  router.get('/meu-status', async (req, res) => {
    try {
      const placa = normPlaca(req.query.placa);
      if (!RE_PLACA.test(placa)) {
        return res.status(400).json({ erro: 'Placa inválida. Exemplos: ABC1234 ou ABC1D23.' });
      }
      await processarCiclo();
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
    const deviceToken = String(b.device_token || '').slice(0, 80) || null;

    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida. Exemplos: ABC1234 ou ABC1D23.' });
    }
    if (nome.length < 2 || !/^\p{L}[\p{L}' .-]*$/u.test(nome)) {
      return res.status(400).json({ erro: 'Informe o nome do motorista.' });
    }
    if (!/^[A-Za-z0-9./-]{3,30}$/.test(pedido)) {
      return res.status(400).json({ erro: 'Informe o número do pedido.' });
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
        if (atual.status !== 'vazio') {
          throw new Recusa(409, { erro: `A placa ${placa} já tem um ciclo em andamento.`, estado_atual: atual });
        }
        if (atual.bloqueado_remoto) {
          throw new Recusa(403, {
            erro: `${atual.motivo_bloqueio} Compareça ao guichê da expedição.`,
            bloqueado_remoto: true,
          });
        }
        const modo = await obterModo();
        const rel = await infoRelogio();
        const ins = await client.query(
          `INSERT INTO fila_motoristas
             (data_fila, placa, nome, pedido, ip, user_agent, device_token, em_contingencia, status)
           VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, 'fila_1')
           RETURNING id`,
          [
            rel.hoje, placa, nome, pedido, ipDe(req),
            String(req.headers['user-agent'] || '').slice(0, 300),
            deviceToken, modo.modo === 'contingencia',
          ]
        );
        await logar(client, ins.rows[0].id, null, 'fila_1', 'Entrada pelo PWA', 'motorista');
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
      res.json({ ok: true, status: 'vazio', placa });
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

  // Revalidação da contingência (06h–06h59)
  router.post('/revalidar', async (req, res) => {
    const placa = normPlaca(req.body && req.body.placa);
    if (!RE_PLACA.test(placa)) {
      return res.status(400).json({ erro: 'Placa inválida.' });
    }
    try {
      await processarCiclo();
      const rel = await infoRelogio();
      if (rel.hora !== 6) {
        return res.status(403).json({ erro: 'A revalidação de presença ocorre das 06h às 07h.' });
      }
      const u = await pool.query(
        `UPDATE fila_motoristas
            SET revalidado_em = COALESCE(revalidado_em, now())
          WHERE placa = $1
            AND data_fila = $2::date
            AND retido_de IS NOT NULL
            AND status = ANY($3::text[])
          RETURNING id`,
        [placa, rel.hoje, ESPERA]
      );
      if (!u.rowCount) {
        return res.status(404).json({ erro: 'Nenhuma retenção pendente de revalidação encontrada para esta placa.' });
      }
      broadcastFilaUpdate('revalidar', placa);
      res.json(await montarEstado(pool, placa));
    } catch (e) {
      responderErro(res, e, 'fila revalidar');
    }
  });

  // ---------- FATURISTA / OPERAÇÃO (versão mínima; painel novo vem na próxima etapa) ----------

  router.get('/modo', exigirAdmin, async (req, res) => {
    try {
      await processarCiclo();
      const rel = await infoRelogio();
      const m = await obterModo();
      res.json({
        modo: m.modo,
        alterado_em: m.alterado_em,
        alterado_por: m.alterado_por,
        pode_alterar: rel.hora >= 6 && rel.hora < 18,
      });
    } catch (e) {
      responderErro(res, e, 'fila modo get');
    }
  });

  router.post('/modo', exigirAdmin, async (req, res) => {
    try {
      await processarCiclo();
      const rel = await infoRelogio();
      const novoModo = String((req.body && req.body.modo) || '').trim().toLowerCase();
      const op = String(req.usuarioFila || (req.body && req.body.operador) || '').trim().slice(0, 60);

      if (rel.hora < 6 || rel.hora >= 18) {
        return res.status(403).json({
          erro: 'A chave de modo (Normal / Contingência) só pode ser alterada entre 06h e 18h.',
        });
      }
      if (novoModo !== 'normal' && novoModo !== 'contingencia') {
        return res.status(400).json({ erro: 'Modo inválido. Use normal ou contingencia.' });
      }
      if (!op) {
        return res.status(400).json({ erro: 'Informe o nome do operador.' });
      }

      const modoAtual = await obterModo();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE fila_config SET modo = $1, alterado_em = now(), alterado_por = $2 WHERE id = 1`,
          [novoModo, op]
        );
        let afetados = 0;
        if (novoModo === 'contingencia') {
          const upd = await client.query(
            `UPDATE fila_motoristas SET em_contingencia = true
              WHERE data_fila = $1::date AND status = ANY($2::text[])`,
            [rel.hoje, ESPERA]
          );
          afetados = upd.rowCount || 0;
        }
        await client.query('COMMIT');
        if (modoAtual.modo !== novoModo) broadcastFilaUpdate('modo');
        res.json({ ok: true, modo: novoModo, afetados_aguardando: afetados });
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      responderErro(res, e, 'fila modo post');
    }
  });

  // TV da portaria: apenas Fila 2 (coluna CARGA)
  router.get('/tv-lista', exigirMonitor, async (req, res) => {
    try {
      await processarCiclo();
      const rel = await infoRelogio();
      const { rows } = await pool.query(
        `SELECT row_number() OVER (ORDER BY ${ORDEM_F2})::int AS posicao,
                id, placa, nome, status, em_contingencia, retido_de,
                (revalidado_em IS NOT NULL) AS revalidado,
                ${fmt('COALESCE(liberado_guiche_em, registrado_em)', 'HH24:MI:SS')} AS hora
           FROM fila_motoristas
          WHERE data_fila = $1::date
            AND status IN ('fila_2', 'chamado_carga', 'carregando')
          ORDER BY ${ORDEM_F2}`,
        [rel.hoje]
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

  router.get('/lista', exigirAdmin, async (req, res) => {
    try {
      await processarCiclo();
      const data = /^\d{4}-\d{2}-\d{2}$/.test(req.query.data || '') ? req.query.data : null;
      const { rows } = await pool.query(
        `SELECT id, placa, nome, pedido, status, motivo, chamadas_guiche,
                em_contingencia, retido_de, (revalidado_em IS NOT NULL) AS revalidado,
                ${fmt('registrado_em', 'HH24:MI:SS')} AS hora,
                ${fmt('registrado_em', 'DD/MM/YYYY HH24:MI:SS')} AS registrado_txt,
                ${fmt('liberado_guiche_em', 'HH24:MI:SS')} AS liberado_hora,
                ${fmt('carregado_em', 'HH24:MI:SS')} AS carregado_hora,
                ${fmt('entrega_concluida_em', 'HH24:MI:SS')} AS entrega_hora,
                duracao_minutos, alerta_tempo,
                ${fmt('status_alterado_em', 'HH24:MI:SS')} AS alterado_hora,
                status_alterado_por
           FROM fila_motoristas
          WHERE data_fila = COALESCE($1::date, (now() AT TIME ZONE '${TZ}')::date)
          ORDER BY ${ORDEM_F1}`,
        [data]
      );
      const d = await pool.query(
        `SELECT to_char(COALESCE($1::date, (now() AT TIME ZONE '${TZ}')::date), 'DD/MM/YYYY') AS data_txt,
                to_char(now() AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI:SS') AS emitido_em`,
        [data]
      );
      const modoInfo = await obterModo();
      res.json({
        data: d.rows[0].data_txt,
        emitido_em: d.rows[0].emitido_em,
        modo: modoInfo.modo,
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
  //   chamado_guiche: soma 1 em chamadas_guiche (1/3, 2/3, 3/3). Se a placa já recebeu as 3
  //                   chamadas e o faturista chama de novo (sem comparecimento), cai para 'ausente'.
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
        `SELECT placa, nome, status, chamadas_guiche FROM fila_motoristas WHERE id = $1 FOR UPDATE`,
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
      let chamadas = atual.rows[0].chamadas_guiche;
      let derrubado = false;

      if (status === 'chamado_guiche') {
        if (chamadas >= 3) {
          novo = 'ausente';
          derrubado = true;
          mot = '3 chamadas no guichê sem comparecimento';
        } else {
          chamadas += 1;
        }
      }

      await client.query(
        `UPDATE fila_motoristas
            SET status = $2::text,
                motivo = $3,
                status_alterado_em = now(),
                status_alterado_por = $4,
                chamadas_guiche = $5,
                liberado_guiche_em = CASE WHEN $2::text = 'fila_2'
                                          THEN COALESCE(liberado_guiche_em, now()) ELSE liberado_guiche_em END,
                carregado_em = CASE WHEN $2::text = 'carregado' THEN now() ELSE carregado_em END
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
        broadcastFilaUpdate('status', placaAtual);
        if (status === 'chamado_guiche' && novo === 'chamado_guiche') {
          broadcastChamadaGuiche({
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
      res.json({ ok: true, status: novo, chamadas_guiche: chamadas, derrubado });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('fila status', e);
      res.status(500).json({ erro: 'Erro interno.' });
    } finally {
      client.release();
    }
  });

  // Cadastro rápido de motorista novo/esporádico direto na Fila 2 (sem passar pelo PWA).
  // Não é barrado por bloqueio remoto: é exatamente o caminho do motorista penalizado.
  router.post('/novo-fila2', exigirAdmin, async (req, res) => {
    const b = req.body || {};
    const placa = normPlaca(b.placa);
    const nome = String(b.nome || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    const pedido = String(b.pedido || '').trim().slice(0, 30) || null;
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

    try {
      await processarCiclo();
      const id = await comTravaDaPlaca(placa, async (client) => {
        const atual = await montarEstado(client, placa);
        if (atual.status !== 'vazio') {
          throw new Recusa(409, {
            erro: `A placa ${placa} já tem um ciclo em andamento (${atual.status}). Use as ações da linha dela.`,
            estado_atual: atual,
          });
        }
        const modo = await obterModo();
        const rel = await infoRelogio();
        const ins = await client.query(
          `INSERT INTO fila_motoristas
             (data_fila, placa, nome, pedido, ip, user_agent, em_contingencia,
              status, liberado_guiche_em, status_alterado_em, status_alterado_por)
           VALUES ($1::date, $2, $3, $4, $5, 'painel', $6, 'fila_2', now(), now(), $7)
           RETURNING id`,
          [rel.hoje, placa, nome, pedido, ipDe(req), modo.modo === 'contingencia', op]
        );
        await logar(client, ins.rows[0].id, null, 'fila_2', 'Cadastro direto na Fila 2 pelo painel', op);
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

  if (!cfg.monitorKey || !cfg.adminKey) {
    console.warn('[fila] Defina FILA_MONITOR_KEY e FILA_ADMIN_KEY.');
  }

  app.use('/api/fila', router);
};
