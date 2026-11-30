-- Corrige números consumidos por tentativas de cadastro que falharam.
-- O cadastro do Augusto recebeu TE0018A porque a sequência foi avançada antes
-- de concluir os registros. Reaproveita TE0008A somente se estiver livre.
DO $$
DECLARE
  v_temporada_id uuid;
  v_quantidade integer;
  v_codigo_oito_em_uso boolean;
  v_max_numero bigint;
BEGIN
  SELECT COUNT(*)
    INTO v_quantidade
  FROM public.temporadas
  WHERE upper(trim(coalesce(responsavel_nome, ''))) = 'AUGUSTO KRONBAUER BARCELOS'
    AND codigo = 'TE0018A'
    AND tipo = 'temporada_individual';

  IF v_quantidade <> 1 THEN
    RAISE EXCEPTION 'Esperada exatamente uma temporada individual TE0018A de Augusto Kronbauer Barcelos; encontradas: %.', v_quantidade;
  END IF;

  SELECT id INTO v_temporada_id
  FROM public.temporadas
  WHERE upper(trim(coalesce(responsavel_nome, ''))) = 'AUGUSTO KRONBAUER BARCELOS'
    AND codigo = 'TE0018A'
    AND tipo = 'temporada_individual'
  LIMIT 1;

  SELECT EXISTS (
    SELECT 1 FROM public.temporadas
    WHERE id <> v_temporada_id
      AND (codigo = 'TE0008A' OR matricula = 'TE0008A')
    UNION ALL
    SELECT 1 FROM public.temporadas_participantes
    WHERE temporada_id <> v_temporada_id
      AND matricula = 'TE0008A'
  ) INTO v_codigo_oito_em_uso;

  IF v_codigo_oito_em_uso THEN
    RAISE EXCEPTION 'TE0008A já está em uso. Nenhuma matrícula foi alterada.';
  END IF;

  UPDATE public.temporadas
  SET codigo = 'TE0008A',
      matricula = CASE WHEN matricula IS NULL THEN NULL ELSE 'TE0008A' END
  WHERE id = v_temporada_id;

  UPDATE public.temporadas_participantes
  SET matricula = regexp_replace(matricula, '^TE0018', 'TE0008')
  WHERE temporada_id = v_temporada_id
    AND matricula ~ '^TE0018[A-Z]$';

  -- Reposiciona a sequência no maior código realmente gravado. Números
  -- consumidos por tentativas revertidas deixam de criar saltos desnecessários.
  SELECT COALESCE(MAX(numero), 1)
    INTO v_max_numero
  FROM (
    SELECT (regexp_match(codigo, '^TE([0-9]+)A$'))[1]::bigint AS numero
    FROM public.temporadas
    WHERE codigo ~ '^TE[0-9]+A$'
    UNION ALL
    SELECT (regexp_match(matricula, '^TE([0-9]+)[A-Z]$'))[1]::bigint
    FROM public.temporadas
    WHERE matricula ~ '^TE[0-9]+[A-Z]$'
    UNION ALL
    SELECT (regexp_match(matricula, '^TE([0-9]+)[A-Z]$'))[1]::bigint
    FROM public.temporadas_participantes
    WHERE matricula ~ '^TE[0-9]+[A-Z]$'
  ) codigos;

  PERFORM setval('public.temporadas_codigo_seq', v_max_numero, true);
END $$;
