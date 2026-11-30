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
  active_pack_id bigint,
  created_at timestamptz not null default now()
);

-- ---------- Паки слов ----------
create table if not exists public.engbot_packs (
  id bigserial primary key,
  user_id bigint not null references public.engbot_users(telegram_id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------- Слова пользователя ----------
create table if not exists public.engbot_words (
  id bigserial primary key,
  user_id bigint not null references public.engbot_users(telegram_id) on delete cascade,
  pack_id bigint,
  english text not null,
  russian text not null,
  score integer not null default 0,
  seen_count integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- Миграция существующей базы: у пользователей без пака появляется «Основной»,
-- все старые слова переносятся в него. Повторный запуск ничего не меняет.
alter table public.engbot_users add column if not exists active_pack_id bigint;
alter table public.engbot_words add column if not exists pack_id bigint;

do $$
declare
  v_user record;
  v_pack_id bigint;
begin
  for v_user in select telegram_id from public.engbot_users loop
    select active_pack_id into v_pack_id
      from public.engbot_users where telegram_id = v_user.telegram_id;

    if v_pack_id is null then
      select id into v_pack_id from public.engbot_packs
       where user_id = v_user.telegram_id and lower(name) = 'основной' limit 1;
    end if;

    if v_pack_id is null then
      select id into v_pack_id from public.engbot_packs
       where user_id = v_user.telegram_id order by id limit 1;
    end if;

    if v_pack_id is null then
      insert into public.engbot_packs (user_id, name)
      values (v_user.telegram_id, 'Основной') returning id into v_pack_id;
    end if;

    update public.engbot_words set pack_id = v_pack_id
     where user_id = v_user.telegram_id and pack_id is null;

    update public.engbot_users set active_pack_id = v_pack_id
     where telegram_id = v_user.telegram_id and active_pack_id is null;
  end loop;
end $$;

-- Регистр не важен, одно и то же слово может жить в разных паках независимо.
drop index if exists public.engbot_words_user_english_idx;
create unique index if not exists engbot_packs_user_name_idx
  on public.engbot_packs (user_id, lower(name));
create index if not exists engbot_packs_user_idx
  on public.engbot_packs (user_id);
create unique index if not exists engbot_words_user_pack_english_idx
  on public.engbot_words (user_id, pack_id, lower(english));
create index if not exists engbot_words_user_pack_active_idx
  on public.engbot_words (user_id, pack_id, active);

do $$
begin
  alter table public.engbot_words
    add constraint engbot_words_pack_fk
    foreign key (pack_id) references public.engbot_packs(id) on delete cascade;
exception when duplicate_object then null; end $$;

do $$
begin
  alter table public.engbot_users
    add constraint engbot_users_active_pack_fk
    foreign key (active_pack_id) references public.engbot_packs(id) on delete set null;
exception when duplicate_object then null; end $$;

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
-- Пользователь присылает файл, бот показывает кнопки «Новый пак/В текущий»,
-- выбранный набор слов временно лежит здесь.
create table if not exists public.engbot_imports (
  telegram_id bigint primary key references public.engbot_users(telegram_id) on delete cascade,
  file_name text,
  words jsonb not null default '[]'::jsonb,
  skipped integer not null default 0,
  duplicates integer not null default 0,
  created_at timestamptz not null default now()
);
alter table public.engbot_imports add column if not exists file_name text;

-- ---------- Ожидающий ввод (имя пака при создании/переименовании) ----------
create table if not exists public.engbot_pending_actions (
  telegram_id bigint primary key,
  action text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

do $$
begin
  alter table public.engbot_pending_actions
    add constraint engbot_pending_actions_user_fk
    foreign key (telegram_id) references public.engbot_users(telegram_id) on delete cascade;
exception when duplicate_object then null; end $$;

-- ---------- Сообщения бота со словами ----------
-- По reply_to_message.message_id находим именно сообщение со словом,
-- даже если Telegram не прислал reply_markup или кнопки уже убраны после ответа.
create table if not exists public.engbot_word_messages (
  telegram_id bigint not null,
  chat_id bigint not null,
  message_id bigint not null,
  created_at timestamptz not null default now(),
  primary key (chat_id, message_id)
);
create index if not exists engbot_word_messages_user_idx
  on public.engbot_word_messages (telegram_id, created_at);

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

-- Старые сигнатуры заменяются новыми, учитывающими паки.
drop function if exists public.engbot_add_words(bigint, jsonb);
drop function if exists public.engbot_replace_pool(bigint, jsonb);
drop function if exists public.engbot_reset_progress(bigint);

create or replace function public.engbot_ensure_user(p_telegram_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_pack_id bigint;
begin
  insert into public.engbot_users (telegram_id)
  values (p_telegram_id)
  on conflict (telegram_id) do nothing;

  select active_pack_id into v_pack_id
    from public.engbot_users where telegram_id = p_telegram_id;

  if v_pack_id is null then
    select id into v_pack_id from public.engbot_packs
     where user_id = p_telegram_id and lower(name) = 'основной' limit 1;
  end if;

  if v_pack_id is null then
    select id into v_pack_id from public.engbot_packs
     where user_id = p_telegram_id order by id limit 1;
  end if;

  if v_pack_id is null then
    insert into public.engbot_packs (user_id, name)
    values (p_telegram_id, 'Основной') returning id into v_pack_id;
  end if;

  update public.engbot_users set active_pack_id = v_pack_id
   where telegram_id = p_telegram_id and active_pack_id is null;
end $$;

-- Создать отдельный пак (по умолчанию пустой) и сразу сделать его текущим.
create or replace function public.engbot_create_pack(
  p_telegram_id bigint,
  p_name text default null,
  p_switch boolean default true
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_base text;
  v_name text;
  v_id bigint;
  v_i integer := 2;
begin
  perform public.engbot_ensure_user(p_telegram_id);

  v_base := nullif(btrim(coalesce(p_name, '')), '');
  if v_base is null then
    select 'Пак ' || (count(*) + 1)::text into v_base
      from public.engbot_packs where user_id = p_telegram_id;
  end if;
  v_base := left(v_base, 60);
  v_name := v_base;

  while exists (
    select 1 from public.engbot_packs
     where user_id = p_telegram_id and lower(name) = lower(v_name)
  ) loop
    v_name := left(v_base, 55) || ' (' || v_i || ')';
    v_i := v_i + 1;
  end loop;

  insert into public.engbot_packs (user_id, name)
  values (p_telegram_id, v_name) returning id into v_id;

  if p_switch then
    update public.engbot_users
       set active_pack_id = v_id, last_word_id = null
     where telegram_id = p_telegram_id;
  end if;

  return jsonb_build_object('id', v_id, 'name', v_name, 'active', p_switch);
end $$;

create or replace function public.engbot_rename_pack(
  p_telegram_id bigint,
  p_pack_id bigint,
  p_name text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_name text := left(btrim(coalesce(p_name, '')), 60);
  v_id bigint;
begin
  if v_name is null or v_name = '' then
    return null;
  end if;

  select id into v_id from public.engbot_packs
   where id = p_pack_id and user_id = p_telegram_id;
  if not found then
    return null;
  end if;

  if exists (
    select 1 from public.engbot_packs
     where user_id = p_telegram_id and id <> p_pack_id
       and lower(name) = lower(v_name)
  ) then
    return jsonb_build_object('error', 'duplicate');
  end if;

  update public.engbot_packs
     set name = v_name, updated_at = now()
   where id = v_id;

  return jsonb_build_object('id', v_id, 'name', v_name);
end $$;

create or replace function public.engbot_set_active_pack(
  p_telegram_id bigint,
  p_pack_id bigint
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_name text;
  v_count integer;
begin
  select name into v_name from public.engbot_packs
   where id = p_pack_id and user_id = p_telegram_id;
  if not found then
    return null;
  end if;

  update public.engbot_users
     set active_pack_id = p_pack_id, last_word_id = null
   where telegram_id = p_telegram_id;

  select count(*) into v_count from public.engbot_words
   where user_id = p_telegram_id and pack_id = p_pack_id;

  return jsonb_build_object('id', p_pack_id, 'name', v_name, 'words', v_count);
end $$;

create or replace function public.engbot_list_packs(p_telegram_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_result jsonb;
begin
  perform public.engbot_ensure_user(p_telegram_id);

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'name', p.name,
        'words', (select count(*) from public.engbot_words w where w.pack_id = p.id),
        'active', p.id = u.active_pack_id
      ) order by p.id
    ),
    '[]'::jsonb
  )
  into v_result
  from public.engbot_packs p
  join public.engbot_users u on u.telegram_id = p.user_id
  where p.user_id = p_telegram_id;

  return v_result;
end $$;

create or replace function public.engbot_set_pending_action(
  p_telegram_id bigint,
  p_action text,
  p_payload jsonb default '{}'::jsonb
)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.engbot_ensure_user(p_telegram_id);
  insert into public.engbot_pending_actions (telegram_id, action, payload, created_at)
  values (p_telegram_id, p_action, coalesce(p_payload, '{}'::jsonb), now())
  on conflict (telegram_id) do update
     set action = excluded.action,
         payload = excluded.payload,
         created_at = excluded.created_at;
end $$;

create or replace function public.engbot_take_pending_action(p_telegram_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_action text;
  v_payload jsonb;
begin
  delete from public.engbot_pending_actions
   where telegram_id = p_telegram_id and created_at < now() - interval '10 minutes';

  select action, payload into v_action, v_payload
    from public.engbot_pending_actions where telegram_id = p_telegram_id;
  if not found then
    return null;
  end if;

  delete from public.engbot_pending_actions where telegram_id = p_telegram_id;
  return jsonb_build_object('action', v_action, 'payload', v_payload);
end $$;

create or replace function public.engbot_track_word_message(
  p_telegram_id bigint,
  p_chat_id bigint,
  p_message_id bigint
)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.engbot_word_messages
   where created_at < now() - interval '48 hours';

  insert into public.engbot_word_messages (telegram_id, chat_id, message_id, created_at)
  values (p_telegram_id, p_chat_id, p_message_id, now())
  on conflict (chat_id, message_id) do update set created_at = excluded.created_at;
end $$;

-- Возвращает не null, если это было сообщение бота со словом; запись удаляем,
-- чтобы повторный ответ на уже удалённое сообщение ничего не делал.
create or replace function public.engbot_take_word_message(
  p_telegram_id bigint,
  p_chat_id bigint,
  p_message_id bigint
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_found boolean;
begin
  delete from public.engbot_word_messages
   where telegram_id = p_telegram_id
     and chat_id = p_chat_id
     and message_id = p_message_id;

  get diagnostics v_found = row_count;
  if v_found then
    return jsonb_build_object('message_id', p_message_id);
  end if;
  return null;
end $$;

-- p_pack_id = null означает текущий пак пользователя.
create or replace function public.engbot_add_words(
  p_telegram_id bigint,
  p_words jsonb,
  p_pack_id bigint default null
)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_inserted integer;
  v_target bigint;
begin
  perform public.engbot_ensure_user(p_telegram_id);

  if p_pack_id is not null then
    select id into v_target from public.engbot_packs
     where id = p_pack_id and user_id = p_telegram_id;
    if not found then
      return -1;
    end if;
  else
    select active_pack_id into v_target from public.engbot_users
     where telegram_id = p_telegram_id;
  end if;

  insert into public.engbot_words (user_id, pack_id, english, russian)
  select
    p_telegram_id,
    v_target,
    btrim(w ->> 'english'),
    btrim(w ->> 'russian')
  from jsonb_array_elements(coalesce(p_words, '[]'::jsonb)) as w
  where nullif(btrim(coalesce(w ->> 'english', '')), '') is not null
    and nullif(btrim(coalesce(w ->> 'russian', '')), '') is not null
  on conflict (user_id, pack_id, lower(english)) do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted;
end $$;

create or replace function public.engbot_replace_pool(
  p_telegram_id bigint,
  p_words jsonb,
  p_pack_id bigint default null
)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_inserted integer;
  v_target bigint;
begin
  perform public.engbot_ensure_user(p_telegram_id);

  if p_pack_id is not null then
    select id into v_target from public.engbot_packs
     where id = p_pack_id and user_id = p_telegram_id;
    if not found then
      return -1;
    end if;
  else
    select active_pack_id into v_target from public.engbot_users
     where telegram_id = p_telegram_id;
  end if;

  delete from public.engbot_words
   where user_id = p_telegram_id and pack_id = v_target;
  update public.engbot_users set last_word_id = null where telegram_id = p_telegram_id;

  select public.engbot_add_words(p_telegram_id, p_words, v_target) into v_inserted;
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

-- Сброс прогресса только в текущем (или явно указанном) паке.
create or replace function public.engbot_reset_progress(
  p_telegram_id bigint,
  p_pack_id bigint default null
)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_target bigint;
begin
  perform public.engbot_ensure_user(p_telegram_id);

  if p_pack_id is not null then
    select id into v_target from public.engbot_packs
     where id = p_pack_id and user_id = p_telegram_id;
    if not found then
      return;
    end if;
  else
    select active_pack_id into v_target from public.engbot_users
     where telegram_id = p_telegram_id;
  end if;

  update public.engbot_words
     set score = 0, active = true, seen_count = 0
   where user_id = p_telegram_id and pack_id = v_target;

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
revoke all on function public.engbot_create_pack(bigint, text, boolean) from public, anon, authenticated;
revoke all on function public.engbot_rename_pack(bigint, bigint, text) from public, anon, authenticated;
revoke all on function public.engbot_set_active_pack(bigint, bigint) from public, anon, authenticated;
revoke all on function public.engbot_list_packs(bigint) from public, anon, authenticated;
revoke all on function public.engbot_set_pending_action(bigint, text, jsonb) from public, anon, authenticated;
revoke all on function public.engbot_take_pending_action(bigint) from public, anon, authenticated;
revoke all on function public.engbot_track_word_message(bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function public.engbot_take_word_message(bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function public.engbot_add_words(bigint, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.engbot_replace_pool(bigint, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.engbot_record_answer(bigint, bigint, boolean) from public, anon, authenticated;
revoke all on function public.engbot_reset_progress(bigint, bigint) from public, anon, authenticated;
revoke all on function public.engbot_set_reminders(bigint, boolean) from public, anon, authenticated;

grant execute on function public.engbot_ensure_user(bigint) to service_role;
grant execute on function public.engbot_create_pack(bigint, text, boolean) to service_role;
grant execute on function public.engbot_rename_pack(bigint, bigint, text) to service_role;
grant execute on function public.engbot_set_active_pack(bigint, bigint) to service_role;
grant execute on function public.engbot_list_packs(bigint) to service_role;
grant execute on function public.engbot_set_pending_action(bigint, text, jsonb) to service_role;
grant execute on function public.engbot_take_pending_action(bigint) to service_role;
grant execute on function public.engbot_track_word_message(bigint, bigint, bigint) to service_role;
grant execute on function public.engbot_take_word_message(bigint, bigint, bigint) to service_role;
grant execute on function public.engbot_add_words(bigint, jsonb, bigint) to service_role;
grant execute on function public.engbot_replace_pool(bigint, jsonb, bigint) to service_role;
grant execute on function public.engbot_record_answer(bigint, bigint, boolean) to service_role;
grant execute on function public.engbot_reset_progress(bigint, bigint) to service_role;
grant execute on function public.engbot_set_reminders(bigint, boolean) to service_role;

-- ============================================================
-- Row Level Security: данные бота доступны только сервисной роли.
-- Политик для anon/authenticated намеренно нет.
-- ============================================================
alter table public.engbot_users enable row level security;
alter table public.engbot_packs enable row level security;
alter table public.engbot_words enable row level security;
alter table public.engbot_imports enable row level security;
alter table public.engbot_pending_actions enable row level security;
alter table public.engbot_word_messages enable row level security;
alter table public.engbot_reminder_log enable row level security;

-- В новых проектах Supabase права на таблицы не выдаются автоматически:
-- сервисная роль Edge Functions должна явно их получить (RLS она обходит).
grant all on public.engbot_users to service_role;
grant all on public.engbot_packs to service_role;
grant all on public.engbot_words to service_role;
grant all on public.engbot_imports to service_role;
grant all on public.engbot_pending_actions to service_role;
grant all on public.engbot_word_messages to service_role;
grant all on public.engbot_reminder_log to service_role;
grant usage, select on sequence public.engbot_packs_id_seq to service_role;
grant usage, select on sequence public.engbot_words_id_seq to service_role;
grant usage, select on sequence public.engbot_reminder_log_id_seq to service_role;
