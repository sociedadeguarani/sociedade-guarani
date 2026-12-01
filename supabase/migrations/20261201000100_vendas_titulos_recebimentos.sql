-- Permite dividir o recebimento de uma entrada de venda de título em várias formas/contas.
-- Cada linha gera uma movimentação financeira independente, vinculada à parcela de entrada.

CREATE TABLE IF NOT EXISTS public.vendas_titulos_recebimentos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parcela_id uuid NOT NULL REFERENCES public.vendas_titulos_parcelas(id) ON DELETE RESTRICT,
  valor numeric(12,2) NOT NULL CHECK (valor > 0),
  forma_pagamento text NOT NULL CHECK (forma_pagamento IN
    ('pix', 'dinheiro', 'transferencia', 'boleto', 'debito_em_conta', 'cheque', 'cartao', 'outro')),
  conta_bancaria_id uuid NOT NULL REFERENCES public.contas_bancarias(id) ON DELETE RESTRICT,
  data_pagamento date NOT NULL,
  movimentacao_id uuid REFERENCES public.movimentacoes_financeiras(id) ON DELETE RESTRICT,
  comprovante_url text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT venda_titulo_recebimento_movimento_unico UNIQUE (movimentacao_id)
);

CREATE INDEX IF NOT EXISTS vendas_titulos_recebimentos_parcela_idx
  ON public.vendas_titulos_recebimentos (parcela_id, created_at);

ALTER TABLE public.vendas_titulos_recebimentos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.vendas_titulos_recebimentos FROM anon, authenticated;
GRANT ALL ON TABLE public.vendas_titulos_recebimentos TO service_role;

COMMENT ON TABLE public.vendas_titulos_recebimentos IS
  'Composição dos recebimentos de uma parcela de venda de título, permitindo múltiplas formas de pagamento e contas.';
