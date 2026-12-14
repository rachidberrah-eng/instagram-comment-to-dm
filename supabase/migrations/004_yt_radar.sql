-- Berrah Tube phase 1: competitor radar.
create table if not exists public.yt_competitors (
  channel_id text primary key,
  title text,
  handle text,
  thumb text,
  subs bigint default 0,
  median_views bigint default 0,
  added_at timestamptz not null default now(),
  checked_at timestamptz
);

create table if not exists public.yt_videos (
  video_id text primary key,
  channel_id text not null references public.yt_competitors(channel_id) on delete cascade,
  title text,
  thumb text,
  published_at timestamptz,
  seconds int default 0,
  views bigint default 0,
  likes bigint default 0,
  comments bigint default 0,
  outlier numeric default 0,
  first_seen timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists yt_videos_channel on public.yt_videos(channel_id);
create index if not exists yt_videos_outlier on public.yt_videos(outlier desc);

alter table public.yt_competitors enable row level security; -- service role only (edge function)
alter table public.yt_videos enable row level security;
