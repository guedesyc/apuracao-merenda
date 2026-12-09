-- =====================================================================
-- Pedidos: horário de entrega (prazo máximo do ajuste das nutricionistas).
--
-- Só ADICIONA uma coluna opcional em orders. Nenhum dado é apagado ou
-- alterado; pedidos antigos ficam sem horário (e, portanto, sem prazo).
-- Pode ser rodado mais de uma vez (if not exists).
--
-- IMPORTANTE: rodar ANTES de publicar o código que usa delivery_time.
--
-- DESFAZER: alter table public.orders drop column if exists delivery_time;
-- =====================================================================

begin;

alter table public.orders add column if not exists delivery_time text;

commit;
