-- Referência PostgreSQL da Fila FOB.
-- O backend também cria/atualiza essas estruturas automaticamente ao iniciar.

CREATE TABLE IF NOT EXISTS fila_motoristas (
  id SERIAL PRIMARY KEY,
  data_fila DATE NOT NULL,
  placa VARCHAR(8) NOT NULL,
  nome VARCHAR(40) NOT NULL,
  pedido VARCHAR(30),
  registrado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip VARCHAR(64),
  user_agent TEXT,
  device_token VARCHAR(80),
  device_id VARCHAR(80),
  justificativa_terceiro VARCHAR(300),
  origem_cadastro VARCHAR(30),
  lat NUMERIC,
  lng NUMERIC,
  status VARCHAR(24) NOT NULL DEFAULT 'fila_1',
  status_alterado_em TIMESTAMPTZ,
  status_alterado_por VARCHAR(60),
  motivo TEXT,
  produto_codigo VARCHAR(24),
  quantidade_paletes INTEGER,
  produto TEXT,
  transportadora TEXT,
  nota_fiscal TEXT,
  quantidade TEXT,
  chamadas_guiche INTEGER NOT NULL DEFAULT 0,
  chamada_count INTEGER NOT NULL DEFAULT 0,
  ultima_chamada_em TIMESTAMPTZ,
  prioridade_em TIMESTAMPTZ,
  liberado_guiche_em TIMESTAMPTZ,
  carregado_em TIMESTAMPTZ,
  saida_em TIMESTAMPTZ,
  entrega_concluida_em TIMESTAMPTZ,
  duracao_minutos INTEGER,
  alerta_tempo VARCHAR(10)
);

ALTER TABLE fila_motoristas
  ALTER COLUMN status TYPE VARCHAR(24),
  ADD COLUMN IF NOT EXISTS pedido VARCHAR(30),
  ADD COLUMN IF NOT EXISTS device_token VARCHAR(80),
  ADD COLUMN IF NOT EXISTS device_id VARCHAR(80),
  ADD COLUMN IF NOT EXISTS justificativa_terceiro VARCHAR(300),
  ADD COLUMN IF NOT EXISTS origem_cadastro VARCHAR(30),
  ADD COLUMN IF NOT EXISTS produto_codigo VARCHAR(24),
  ADD COLUMN IF NOT EXISTS quantidade_paletes INTEGER,
  ADD COLUMN IF NOT EXISTS chamada_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ultima_chamada_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS prioridade_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS saida_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS chamadas_guiche INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS liberado_guiche_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS carregado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS entrega_concluida_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS duracao_minutos INTEGER,
  ADD COLUMN IF NOT EXISTS alerta_tempo VARCHAR(10);

UPDATE fila_motoristas
   SET status = CASE status
         WHEN 'aguardando' THEN 'fila_1'
         WHEN 'chamado' THEN 'chamado_guiche'
         WHEN 'finalizado' THEN 'entrega_concluida'
         ELSE status
       END,
       chamada_count = LEAST(3, GREATEST(chamada_count, chamadas_guiche)),
       chamadas_guiche = LEAST(3, GREATEST(chamada_count, chamadas_guiche)),
       device_id = COALESCE(device_id, device_token),
       prioridade_em = COALESCE(prioridade_em, registrado_em),
       saida_em = COALESCE(saida_em, carregado_em),
       ultima_chamada_em = COALESCE(
         ultima_chamada_em,
         CASE WHEN status IN ('chamado', 'chamado_guiche') THEN status_alterado_em ELSE NULL END
       );

ALTER TABLE fila_motoristas
  DROP CONSTRAINT IF EXISTS fila_motoristas_data_fila_placa_key;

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

CREATE INDEX IF NOT EXISTS idx_fila_data_ordem
  ON fila_motoristas (data_fila, registrado_em, id);
CREATE INDEX IF NOT EXISTS idx_fila_placa_status
  ON fila_motoristas (placa, status);
CREATE INDEX IF NOT EXISTS idx_fila_produto_status
  ON fila_motoristas (produto_codigo, status, prioridade_em, registrado_em);

-- Tokens do QR dinâmico (compatibilidade com fluxos que ainda os utilizem).
CREATE TABLE IF NOT EXISTS fila_tokens (
  token VARCHAR(40) PRIMARY KEY,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  expira_em TIMESTAMPTZ NOT NULL,
  usado_em TIMESTAMPTZ,
  sessao VARCHAR(40),
  sessao_expira TIMESTAMPTZ,
  sessao_usada_em TIMESTAMPTZ,
  ip VARCHAR(64)
);
CREATE INDEX IF NOT EXISTS idx_fila_tokens_sessao ON fila_tokens (sessao);

CREATE TABLE IF NOT EXISTS fila_log (
  id SERIAL PRIMARY KEY,
  fila_id INTEGER NOT NULL REFERENCES fila_motoristas(id),
  status_anterior VARCHAR(24),
  status_novo VARCHAR(24) NOT NULL,
  motivo TEXT,
  operador VARCHAR(60),
  justificativa_terceiro VARCHAR(300),
  origem_cadastro VARCHAR(30),
  em TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE fila_log
  ALTER COLUMN status_anterior TYPE VARCHAR(24),
  ALTER COLUMN status_novo TYPE VARCHAR(24),
  ADD COLUMN IF NOT EXISTS justificativa_terceiro VARCHAR(300),
  ADD COLUMN IF NOT EXISTS origem_cadastro VARCHAR(30);

CREATE TABLE IF NOT EXISTS fila_bloqueios (
  placa VARCHAR(8) PRIMARY KEY,
  ate TIMESTAMPTZ NOT NULL,
  motivo TEXT,
  criado_por VARCHAR(60),
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fila_push (
  endpoint TEXT PRIMARY KEY,
  placa VARCHAR(8) NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fila_saldos (
  produto_codigo VARCHAR(24) PRIMARY KEY,
  saldo_paletes INTEGER NOT NULL DEFAULT 0 CHECK (saldo_paletes >= 0),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_por VARCHAR(60)
);

CREATE TABLE IF NOT EXISTS fila_saldos_log (
  id BIGSERIAL PRIMARY KEY,
  produto_codigo VARCHAR(24) NOT NULL,
  saldo_anterior INTEGER NOT NULL,
  saldo_novo INTEGER NOT NULL,
  operador VARCHAR(60) NOT NULL,
  em TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO fila_saldos (produto_codigo, saldo_paletes)
VALUES
  ('CPIII-32', 0),
  ('CPII-F-MA', 0),
  ('CPII-E-32', 0),
  ('CPII-F25-MA', 0),
  ('CPV', 0)
ON CONFLICT (produto_codigo) DO NOTHING;
