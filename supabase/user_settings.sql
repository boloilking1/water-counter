create table if not exists public.user_settings (
  user_id text primary key,
  daily_goal_liters numeric not null default 2.0,
  discarded_bottle_ids text[] not null default '{}',
  updated_at timestamptz not null default now()
);

alter table public.user_settings enable row level security;

create policy "Allow all access to user_settings"
  on public.user_settings
  for all
  using (true)
  with check (true);
