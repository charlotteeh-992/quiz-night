create table if not exists public.quiz_rooms (
  room_code text primary key,
  rounds jsonb not null default '[]'::jsonb,
  current_round int not null default 1,
  current_question int not null default 1,
  status text not null default 'lobby',
  grid_size int not null default 4,
  reveal_speed_ms int not null default 2000,
  buzzed_player_id text,
  question_buzzer_id text,
  question_started_at bigint not null default 0,
  reset_count int not null default 0,
  round_exhausted boolean not null default false,
  quiz_finished boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.quiz_players (
  id text primary key,
  room_code text not null references public.quiz_rooms(room_code) on delete cascade,
  team_name text not null,
  buzz_sound text not null default 'horn',
  score int not null default 0,
  current_answer text not null default '',
  answer_question_key text,
  answer_time_ms bigint,
  graded boolean not null default false,
  last_correct boolean not null default false,
  locked_out boolean not null default false,
  joined_at timestamptz not null default now()
);

alter table public.quiz_rooms enable row level security;
alter table public.quiz_players enable row level security;

create policy "Public rooms access" on public.quiz_rooms
  for all to anon using (true) with check (true);

create policy "Public players access" on public.quiz_players
  for all to anon using (true) with check (true);

alter publication supabase_realtime add table public.quiz_rooms;
alter publication supabase_realtime add table public.quiz_players;
