-- Controle individual de recebimento das outras dívidas dos acordos.
-- Mantém os registros já existentes como em aberto e não cria movimentações retroativas.
ALTER TABLE public.acordos_mensalidades_outros_itens
  ADD COLUMN IF NOT EXISTS situacao text NOT NULL DEFAULT 'em_aberto',
  ADD COLUMN IF NOT EXISTS data_pagamento date,
  ADD COLUMN IF NOT EXISTS forma_pagamento text,
  ADD COLUMN IF NOT EXISTS conta_bancaria_id uuid REFERENCES public.contas_bancarias(id),
  ADD COLUMN IF NOT EXISTS movimentacao_id uuid REFERENCES public.movimentacoes_financeiras(id);

CREATE INDEX IF NOT EXISTS idx_acordos_outros_itens_situacao_vencimento
  ON public.acordos_mensalidades_outros_itens (situacao, data_vencimento);
