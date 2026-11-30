-- Geração transacional de matrículas TE.
-- O contador só é confirmado quando a temporada e o titular recebem o código.
CREATE TABLE IF NOT EXISTS public.temporadas_codigo_contador (
  id boolean PRIMARY KEY DEFAULT true CHECK (id = true),
  ultimo_numero integer NOT NULL DEFAULT 0 CHECK (ultimo_numero >= 0)
);

INSERT INTO public.temporadas_codigo_contador (id, ultimo_numero)
SELECT
  true,
  COALESCE(MAX(substring(codigo FROM 3)::integer), 0)
FROM public.temporadas
WHERE codigo ~ '^TE[0-9]+A$'
ON CONFLICT (id) DO UPDATE
SET ultimo_numero = GREATEST(
  public.temporadas_codigo_contador.ultimo_numero,
  EXCLUDED.ultimo_numero
);

CREATE OR REPLACE FUNCTION public.atribuir_codigo_temporada(
  p_temporada_id uuid,
  p_data_pagamento date
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_numero integer;
  v_codigo text;
  v_temporada_id uuid;
BEGIN
  -- UPDATE bloqueia a linha do contador até o fim da transação,
  -- serializando cadastros concorrentes. Em caso de rollback, não há salto.
  UPDATE public.temporadas_codigo_contador
  SET ultimo_numero = ultimo_numero + 1
  WHERE id = true
  RETURNING ultimo_numero INTO v_numero;

  IF v_numero IS NULL THEN
    RAISE EXCEPTION 'Contador de matrículas de temporada não foi inicializado.';
  END IF;

  v_codigo := 'TE' || lpad(v_numero::text, 4, '0') || 'A';

  UPDATE public.temporadas
  SET codigo = v_codigo,
      matricula = v_codigo,
      situacao = 'ativa',
      data_pagamento = p_data_pagamento
  WHERE id = p_temporada_id
  RETURNING id INTO v_temporada_id;

  IF v_temporada_id IS NULL THEN
    RAISE EXCEPTION 'Temporada não encontrada para atribuir matrícula.';
  END IF;

  UPDATE public.temporadas_participantes
  SET matricula = v_codigo
  WHERE temporada_id = p_temporada_id
    AND papel = 'titular';

  RETURN v_codigo;
END;
$$;

REVOKE ALL ON FUNCTION public.atribuir_codigo_temporada(uuid, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.atribuir_codigo_temporada(uuid, date) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atribuir_codigo_temporada(uuid, date) TO service_role;
