-- =====================================================================
-- Portal Merenda · Migração 09 · Perfil "gerente"
-- =====================================================================
-- Libera o perfil "gerente": vê todas as Merendas Escolares com os poderes da
-- coordenação. A conta é criada só pelo banco (scripts/criar_gerente.js), não
-- aparece em Configurações e não pode ser alterada pelo sistema.
--
-- Este script NÃO cria a conta; só permite que ela exista.
--
-- O que faz: troca a regra (check) de profiles.role para aceitar também
-- 'gerente'. Só AMPLIA a regra: nenhum usuário ou dado é alterado.
--
-- Pode ser rodado mais de uma vez. Tudo numa transação.
--
-- DESFAZER (só se não existir nenhum usuário com esse perfil):
--   select count(*) from public.profiles where role = 'gerente';  -- tem que dar 0
--   alter table public.profiles drop constraint if exists profiles_role_check;
--   alter table public.profiles add constraint profiles_role_check
--     check (role in ('admin', 'nutritionist', 'adm', 'manutencao', 'qualidade'));
-- =====================================================================

begin;

do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.profiles'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%role%'
  loop
    execute format('alter table public.profiles drop constraint %I', c.conname);
  end loop;
  alter table public.profiles
    add constraint profiles_role_check check (role in ('admin', 'nutritionist', 'adm', 'manutencao', 'qualidade', 'gerente'));
end $$;

commit;
