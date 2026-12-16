-- Word-cloud answers that differ only in how they were typed count as one word
-- (approved by Shahil, 7 Dec 2026): capitals, marks ("A.I." is "AI"), spaces ("chat
-- gpt" is "chatgpt"), accents ("café" is "cafe") and a letter held down ("cooool" is
-- "cool"). Never typo matching: it would join real words like "rain" and "train" in
-- front of the room (deferred). ADR-021.
--
-- * normalise_word, the key a word is counted under, folds the above. src/lib/words.ts
--   mirrors it for the phone, and tests/db-submit-answer.test.ts checks they agree.
-- * A word's tally is found by its folded key (`word_key`, new) and keeps how people
--   spelled it (`spellings`: spelling to count, new). Its `key` is now the spelling the
--   room is shown, the one most people typed (shown_word), kept up to date as answers
--   arrive. So get_state, host_view, host_action and host_export are unchanged: they read
--   and hide by `key` as before. The 25-character limit is on that spelling, as before.
-- * A poll's or a feedback form's tally is untouched: `word_key` null, `spellings` empty.
-- * Word-cloud tallies already stored are merged under the new key (end of file).
--
-- Only answer_key and submit_answer change (0019's otherwise), so this composes with 0023
-- and 0024 in either order: neither touches them, or the columns added here.

-- Fail fast rather than queue: the merge at the end locks every word-cloud tally, and a
-- migration waiting behind a busy room's lock would hold every room's answers up behind it.
-- `local`: for this migration's own transaction only (scripts/lib/migrations.ts).
set local lock_timeout = '5s';

alter table public.tallies
	add column word_key text,
	add column spellings jsonb not null default '{}';

-- What the room sees: ends trimmed, runs of space made one, case kept.
create or replace function public.word_spelling(raw text) returns text
language sql immutable strict parallel safe
set search_path = ''
return regexp_replace(regexp_replace(raw, '^\s+|\s+$', '', 'g'), '\s+', ' ', 'g');

-- Replaces 0002's, which only folded capitals and runs of space.
create or replace function public.normalise_word(raw text) returns text
language plpgsql immutable strict parallel safe
set search_path = ''
as $$
declare
	v_key text;
begin
	-- Decomposed, é is e followed by an accent mark, and the mark goes.
	v_key := regexp_replace(lower(normalize(raw, NFD)), '[\u0300-\u036f]', '', 'g');
	-- Marks that never change which word was meant. Symbols that can (C, C++ and C#;
	-- R&D) are left out on purpose. Same list as src/lib/words.ts.
	v_key := regexp_replace(v_key, '[][(){}.,_''"!?:;/\\*`~^|\u00a1\u00ab\u00b7\u00bb\u00bf\u2010-\u2015\u2018-\u201f\u2022\u2026\u2039\u203a-]', '', 'g');
	v_key := regexp_replace(v_key, '\s', '', 'g');
	-- Two of a letter is a real spelling ("cool"), so three or more become two. The
	-- last step puts back together what decomposing split (Hangul, for one).
	v_key := normalize(regexp_replace(v_key, '([a-z])\1\1+', '\1\1', 'g'), NFC);
	-- A word made only of marks ("?") still counts, as itself.
	return coalesce(nullif(v_key, ''), public.word_spelling(raw));
end;
$$;

-- One more of a spelling.
create or replace function public.add_spelling(p_spellings jsonb, p_spelling text) returns jsonb
language sql immutable strict parallel safe
set search_path = ''
return p_spellings || jsonb_build_object(p_spelling, coalesce((p_spellings ->> p_spelling)::int, 0) + 1);

-- The spelling a word is shown in: the one most people typed. On a tie the shortest
-- wins ("cool" over "cooool", "AI" over "A.I."), then capitals first ("AI" over "ai"),
-- in byte order so the server's language setting can never change it.
create or replace function public.shown_word(p_spellings jsonb) returns text
language sql immutable strict parallel safe
set search_path = ''
return (
	select s.spelling from jsonb_each_text(p_spellings) as s(spelling, typed)
	order by s.typed::int desc, char_length(s.spelling), s.spelling collate "C"
	limit 1
);

-- 0019's, except a word is checked as the room sees it and counted under its folded key.
create or replace function public.answer_key(p_type text, p_settings jsonb, p_value text) returns text
language plpgsql immutable
set search_path = ''
as $$
declare
	v_text text;
begin
	case p_type
		when 'word_cloud' then
			-- 1 to 25 characters as the room sees it, counted under its folded key.
			v_text := public.word_spelling(p_value);
			return case when char_length(v_text) between 1 and 25 then public.normalise_word(v_text) end;
		when 'poll' then
			-- The phone sends the option's position; the tally counts its text, so
			-- the CSV and the host's hide buttons show what people chose.
			if p_value !~ '^[0-5]$' then
				return null;
			end if;
			return p_settings -> 'options' ->> p_value::int;
		when 'qna' then
			v_text := regexp_replace(regexp_replace(p_value, '^\s+|\s+$', '', 'g'), '\s+', ' ', 'g');
			return case when char_length(v_text) between 1 and 280 then v_text end;
		when 'feedback' then
			return public.feedback_ratings(p_settings, p_value)::text;
		else
			return null;
	end case;
end;
$$;

-- 0019's, except a word's tally is found by its folded key and keeps its spellings.
create or replace function public.submit_answer(
	p_code text,
	p_participant_id uuid,
	p_submit_id uuid,
	p_value text,
	p_ip_hash text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	-- Rate limits per 10-second window. The per-run cap is the real guard: it
	-- bounds what any one room can cost, at ~30x the ~2 writes/s expected at peak
	-- (ADR-002). The per-IP cap only has to stop one address spreading a flood
	-- across many rooms. A whole campus can share one public IP (eduroam), so it
	-- sits well above any real crowd: 2,000 is 3 full rooms at their own cap,
	-- while still holding one script to ~200 writes/s in total.
	ip_limit constant int := 2000;
	run_limit constant int := 600;
	v_window timestamptz := date_bin('10 seconds', now(), timestamptz '2000-01-01 00:00:00+00');
	v_hits int;
	v_run public.runs;
	v_item public.deck_items;
	v_prior public.responses;
	v_limit int;
	v_key text;
	v_used int;
	v_rating int;
	v_question int;
	v_spelling text;
begin
	if p_code is null or p_participant_id is null or p_submit_id is null or coalesce(p_ip_hash, '') = '' then
		return jsonb_build_object('status', 'invalid');
	end if;

	-- Counted before anything else, so retries and refusals cost budget too.
	insert into public.rate_limits as r (key, window_start, count)
	values ('ip:' || p_ip_hash, v_window, 1)
	on conflict (key, window_start) do update set count = r.count + 1
	returning r.count into v_hits;
	if v_hits > ip_limit then
		return jsonb_build_object('status', 'rate_limited');
	end if;

	select * into v_run from public.runs where code = p_code;
	if not found then
		return jsonb_build_object('status', 'closed');
	end if;

	-- Keyed by the run found above rather than the code sent, so made-up codes
	-- can't fill this table.
	insert into public.rate_limits as r (key, window_start, count)
	values ('run:' || v_run.id, v_window, 1)
	on conflict (key, window_start) do update set count = r.count + 1
	returning r.count into v_hits;
	if v_hits > run_limit then
		return jsonb_build_object('status', 'rate_limited');
	end if;

	-- A repeat of an accepted submit gets the answer it got the first time, even
	-- if the item has closed since (SPEC 12). Checked before the open/closed
	-- rules for exactly that reason.
	select * into v_prior from public.responses
	where participant_id = p_participant_id and submit_id = p_submit_id;
	if found then
		return jsonb_build_object('status', 'ok',
			'left', public.answers_left(v_prior.run_id, v_prior.item_id, p_participant_id));
	end if;

	if v_run.status = 'frozen' then
		return jsonb_build_object('status', 'frozen');
	end if;
	if v_run.status <> 'live' then
		return jsonb_build_object('status', 'closed');
	end if;

	select * into v_item from public.deck_items
	where deck_id = v_run.deck_id and position = v_run.current_position;
	if not found
		or v_run.item_state <> 'open'
		or (v_run.opens_at is not null and now() < v_run.opens_at)
		or (v_run.closes_at is not null and now() > v_run.closes_at) then
		return jsonb_build_object('status', 'closed');
	end if;

	v_key := public.answer_key(v_item.type, v_item.settings, p_value);
	if v_key is null then
		return jsonb_build_object('status', 'invalid');
	end if;
	v_limit := public.answer_limit(v_item.type, v_item.settings);

	-- Show results makes a form's results public in one step, so no form may be counted
	-- after it. The run above was read without a lock, so take it now and check again:
	-- a press already made refuses this form, and a press made now waits for it.
	if v_item.type = 'feedback' then
		perform 1 from public.runs
		where id = v_run.id and status = 'live' and item_state = 'open' and current_position = v_run.current_position
		for update;
		if not found then
			return jsonb_build_object('status', 'closed');
		end if;
	end if;

	-- The response and the quota succeed or fail together. A full quota rolls
	-- back only this block, so the rate-limit counts above still stand: a
	-- script can't retry past its quota for free.
	begin
		insert into public.responses (run_id, item_id, participant_id, submit_id, value)
		values (v_run.id, v_item.id, p_participant_id, p_submit_id, v_key)
		on conflict (participant_id, submit_id) do nothing;
		if not found then
			-- The same submit arrived twice at once, and the other copy won.
			return jsonb_build_object('status', 'ok',
				'left', public.answers_left(v_run.id, v_item.id, p_participant_id));
		end if;

		-- Conditional upsert: under concurrent submits, the row lock makes each
		-- one re-check `used` against the latest committed count.
		insert into public.quotas as q (run_id, item_id, participant_id, used)
		values (v_run.id, v_item.id, p_participant_id, 1)
		on conflict (run_id, item_id, participant_id) do update set used = q.used + 1
		where q.used < v_limit
		returning q.used into v_used;
		if not found or v_used > v_limit then
			raise exception 'answer limit reached' using errcode = 'VQ001';
		end if;
	exception when sqlstate 'VQ001' then
		return jsonb_build_object('status', 'limit', 'left', 0);
	end;

	if v_item.type = 'qna' then
		insert into public.questions (run_id, item_id, text) values (v_run.id, v_item.id, v_key);
	elsif v_item.type = 'feedback' then
		-- In question order, then the count of forms, so every form takes its row
		-- locks in the same order.
		for v_rating, v_question in
			select r.value::int, r.n - 1 from jsonb_array_elements_text(v_key::jsonb) with ordinality as r(value, n) order by r.n
		loop
			insert into public.tallies as t (run_id, item_id, key, count)
			values (v_run.id, v_item.id, v_question || ':' || v_rating, 1)
			on conflict (run_id, item_id, key) do update set count = t.count + 1;
		end loop;
		insert into public.tallies as t (run_id, item_id, key, count)
		values (v_run.id, v_item.id, 'n', 1)
		on conflict (run_id, item_id, key) do update set count = t.count + 1;
	elsif v_item.type = 'word_cloud' then
		-- Counted under its folded key, so "AI" and "A.I." grow one word, and shown in
		-- the spelling most people typed. `hidden` is left untouched: a word the host hid
		-- stays hidden when someone sends it again, in any spelling, but it still counts,
		-- so un-hiding it later is accurate.
		v_spelling := public.word_spelling(p_value);
		insert into public.tallies as t (run_id, item_id, key, word_key, count, spellings)
		values (v_run.id, v_item.id, v_spelling, v_key, 1, jsonb_build_object(v_spelling, 1))
		on conflict (run_id, item_id, word_key) do update set
			count = t.count + 1,
			spellings = public.add_spelling(t.spellings, v_spelling),
			key = public.shown_word(public.add_spelling(t.spellings, v_spelling));
	else
		-- A poll's option. `hidden` is left untouched, as for a word.
		insert into public.tallies as t (run_id, item_id, key, count)
		values (v_run.id, v_item.id, v_key, 1)
		on conflict (run_id, item_id, key) do update set count = t.count + 1;
	end if;

	update public.runs set version = version + 1, last_activity_at = now() where id = v_run.id;

	return jsonb_build_object('status', 'ok', 'left', v_limit - v_used);
end;
$$;

-- Word-cloud tallies stored before this were counted under 0002's key (capitals and
-- runs of space folded, nothing else). Each is merged under the new key, its old key
-- kept as a spelling with its count. A merged word stays hidden if any part of it was.
create temporary table refolded_words on commit drop as
select t.run_id, t.item_id, public.normalise_word(t.key) as word_key, sum(t.count)::int as count,
	bool_or(t.hidden) as hidden, jsonb_object_agg(t.key, t.count) as spellings
from public.tallies t
join public.deck_items i on i.id = t.item_id and i.type = 'word_cloud'
group by t.run_id, t.item_id, public.normalise_word(t.key);

-- What the merge must keep, so it can check itself once done.
create temporary table words_before on commit drop as
select coalesce(sum(t.count), 0)::bigint as total, count(*)::bigint as row_count
from public.tallies t
join public.deck_items i on i.id = t.item_id and i.type = 'word_cloud';

delete from public.tallies t using public.deck_items i
where i.id = t.item_id and i.type = 'word_cloud';

insert into public.tallies (run_id, item_id, key, word_key, count, hidden, spellings)
select run_id, item_id, public.shown_word(spellings), word_key, count, hidden, spellings
from refolded_words;

-- A merge that lost a count, made tallies out of nothing, or left a word without its key
-- stops the migration, which then changes nothing (tests/db-word-fold-merge.test.ts).
do $$
declare
	v_before record;
	v_total bigint;
	v_rows bigint;
	v_keyless bigint;
begin
	select total, row_count into v_before from words_before;
	select coalesce(sum(t.count), 0), count(*), count(*) filter (where t.word_key is null)
	into v_total, v_rows, v_keyless
	from public.tallies t
	join public.deck_items i on i.id = t.item_id and i.type = 'word_cloud';
	if v_total <> v_before.total then
		raise exception 'word merge changed the total count: % before, % after', v_before.total, v_total;
	end if;
	if v_rows > v_before.row_count then
		raise exception 'word merge made more tallies than it started with: % before, % after', v_before.row_count, v_rows;
	end if;
	if v_keyless > 0 then
		raise exception 'word merge left % word-cloud tallies without a word key', v_keyless;
	end if;
end;
$$;

-- How submit_answer finds a word's tally. A poll's and a form's are null, which never clash.
create unique index tallies_word_key_idx on public.tallies (run_id, item_id, word_key);

-- Helpers run only inside the functions above; the server calls submit_answer with the
-- secret key (service_role), as before.
revoke execute on function public.word_spelling(text) from public, anon, authenticated;
revoke execute on function public.normalise_word(text) from public, anon, authenticated;
revoke execute on function public.add_spelling(jsonb, text) from public, anon, authenticated;
revoke execute on function public.shown_word(jsonb) from public, anon, authenticated;
revoke execute on function public.answer_key(text, jsonb, text) from public, anon, authenticated;
revoke execute on function public.submit_answer(text, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.submit_answer(text, uuid, uuid, text, text) to service_role;
