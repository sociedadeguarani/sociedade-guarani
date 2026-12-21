-- Impede dois lançamentos da mesma competência para o mesmo sócio.
-- Já aplicado manualmente em produção em 21/12/2026 após limpar as duplicadas
-- de novembro/2026 (backup em public.backup_mensalidades_duplicadas).
CREATE UNIQUE INDEX IF NOT EXISTS mensalidade_unica_por_socio_mes
  ON public.mensalidades (socio_id, competencia)
  WHERE dependente_id IS NULL AND situacao <> 'cancelado';
