-- ============================================================
-- English Samurai Bot: схема базы данных для Supabase
-- Выполнить один раз: supabase db query --remote=<REF> --file supabase/schema.sql
--
-- Таблицы и функции имеют префикс engbot_, чтобы соседствовать с todo-tg
-- в одном проекте Supabase и не задевать его данные.
-- ============================================================

create extension if not exists pgcrypto;
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ---------- Пользователи Telegram ----------
create table if not exists public.engbot_users (
  telegram_id bigint primary key,
  reminders_enabled boolean not null default true,
  last_word_id bigint,
  created_at timestamptz not null default now()
);

-- ---------- Слова пользователя ----------
create table if not exists public.engbot_words (
  id bigserial primary key,
  user_id bigint not null references public.engbot_users(telegram_id) on delete cascade,
  english text not null,
  russian text not null,
  score integer not null default 0,
  seen_count integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- Регистр не важен: apple и Apple — одно слово.
create unique index if not exists engbot_words_user_english_idx
  on public.engbot_words (user_id, lower(english));
create index if not exists engbot_words_user_active_idx
  on public.engbot_words (user_id, active);

do $$
begin
  alter table public.engbot_users
    add constraint engbot_users_last_word_fk
    foreign key (last_word_id) references public.engbot_words(id) on delete set null;
exception
  when duplicate_object then null;
  when duplicate_table then null;
end $$;

-- ---------- Отложенный импорт файла ----------
-- Пользователь присылает файл, бот показывает кнопки «Заменить/Добавить»,
-- выбранный набор слов временно лежит здесь.
create table if not exists public.engbot_imports (
  telegram_id bigint primary key references public.engbot_users(telegram_id) on delete cascade,
  words jsonb not null default '[]'::jsonb,
  skipped integer not null default 0,
  duplicates integer not null default 0,
  created_at timestamptz not null default now()
);

-- ---------- Журнал напоминаний ----------
create table if not exists public.engbot_reminder_log (
  id bigserial primary key,
  telegram_id bigint,
  sent_at timestamptz not null default now(),
  telegram_ok boolean not null default false,
  error text
);

-- ============================================================
-- Функции, которые вызывают Edge Functions через service-role.
-- ============================================================

create or replace function public.engbot_ensure_user(p_telegram_id bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.engbot_users (telegram_id)
  values (p_telegram_id)
  on conflict (telegram_id) do nothing;
end $$;

create or replace function public.engbot_add_words(p_telegram_id bigint, p_words jsonb)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_inserted integer;
begin
  perform public.engbot_ensure_user(p_telegram_id);

  insert into public.engbot_words (user_id, english, russian)
  select
    p_telegram_id,
    btrim(w ->> 'english'),
    btrim(w ->> 'russian')
  from jsonb_array_elements(coalesce(p_words, '[]'::jsonb)) as w
  where nullif(btrim(coalesce(w ->> 'english', '')), '') is not null
    and nullif(btrim(coalesce(w ->> 'russian', '')), '') is not null
  on conflict (user_id, lower(english)) do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted;
end $$;

create or replace function public.engbot_replace_pool(p_telegram_id bigint, p_words jsonb)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_inserted integer;
begin
  perform public.engbot_ensure_user(p_telegram_id);
  delete from public.engbot_words where user_id = p_telegram_id;
  update public.engbot_users set last_word_id = null where telegram_id = p_telegram_id;
  select public.engbot_add_words(p_telegram_id, p_words) into v_inserted;
  return v_inserted;
end $$;

-- После 5 правильных ответов слово «выходит из пула».
-- Один «не помню» снижает счёт сразу на 2 шага.
create or replace function public.engbot_record_answer(
  p_telegram_id bigint,
  p_word_id bigint,
  p_known boolean
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_word public.engbot_words%rowtype;
  v_score integer;
  v_active boolean;
begin
  perform public.engbot_ensure_user(p_telegram_id);

  select * into v_word
  from public.engbot_words
  where id = p_word_id and user_id = p_telegram_id;

  if not found then
    return null;
  end if;

  v_score := v_word.score;
  if p_known then
    v_score := v_score + 1;
    v_active := v_score < 5;
  else
    v_score := greatest(0, v_score - 2);
    v_active := true;
  end if;

  update public.engbot_words
     set score = v_score,
         active = v_active,
         seen_count = seen_count + 1
   where id = v_word.id;

  return jsonb_build_object(
    'english', v_word.english,
    'russian', v_word.russian,
    'score', v_score,
    'active', v_active
  );
end $$;

create or replace function public.engbot_reset_progress(p_telegram_id bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.engbot_ensure_user(p_telegram_id);
  update public.engbot_words
     set score = 0, active = true, seen_count = 0
   where user_id = p_telegram_id;
  update public.engbot_users
     set last_word_id = null
   where telegram_id = p_telegram_id;
end $$;

create or replace function public.engbot_set_reminders(p_telegram_id bigint, p_enabled boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.engbot_ensure_user(p_telegram_id);
  update public.engbot_users
     set reminders_enabled = p_enabled
   where telegram_id = p_telegram_id;
end $$;

-- Только сервисная роль из Edge Functions может вызывать эти функции.
revoke all on function public.engbot_ensure_user(bigint) from public, anon, authenticated;
revoke all on function public.engbot_add_words(bigint, jsonb) from public, anon, authenticated;
revoke all on function public.engbot_replace_pool(bigint, jsonb) from public, anon, authenticated;
revoke all on function public.engbot_record_answer(bigint, bigint, boolean) from public, anon, authenticated;
revoke all on function public.engbot_reset_progress(bigint) from public, anon, authenticated;
revoke all on function public.engbot_set_reminders(bigint, boolean) from public, anon, authenticated;

grant execute on function public.engbot_ensure_user(bigint) to service_role;
grant execute on function public.engbot_add_words(bigint, jsonb) to service_role;
grant execute on function public.engbot_replace_pool(bigint, jsonb) to service_role;
grant execute on function public.engbot_record_answer(bigint, bigint, boolean) to service_role;
grant execute on function public.engbot_reset_progress(bigint) to service_role;
grant execute on function public.engbot_set_reminders(bigint, boolean) to service_role;

-- ============================================================
-- Row Level Security: данные бота доступны только сервисной роли.
-- Политик для anon/authenticated намеренно нет.
-- ============================================================
alter table public.engbot_users enable row level security;
alter table public.engbot_words enable row level security;
alter table public.engbot_imports enable row level security;
alter table public.engbot_reminder_log enable row level security;

-- В новых проектах Supabase права на таблицы не выдаются автоматически:
-- сервисная роль Edge Functions должна явно их получить (RLS она обходит).
grant all on public.engbot_users to service_role;
grant all on public.engbot_words to service_role;
grant all on public.engbot_imports to service_role;
grant all on public.engbot_reminder_log to service_role;
grant usage, select on sequence public.engbot_words_id_seq to service_role;
grant usage, select on sequence public.engbot_reminder_log_id_seq to service_role;
