-- Fixes from the pre-merge review of 0022 to 0024 (7 Dec 2026).
--
-- * A word keeps at most 16 spellings. 0022 kept every spelling anyone typed, and each
--   answer rebuilt and sorted the whole list, twice, while holding the word's row: one
--   phone sending thousands of variants of a word made every answer slower, in every
--   room on the database. A new spelling past 16 still adds to the word's count but
--   isn't kept. submit_answer now works out the new list once.
-- * Hide and Unhide find a word by any spelling it keeps, not only the one shown: the
--   shown spelling changes as answers arrive, so someone switching between two spellings
--   of a rude word made the host's Hide miss it.
-- * A Q&A's total ("Question 2 of 5", `asked`) leaves out a question marked answered
--   before it was ever on screen: Next skips it, so the screen ended on "4 of 5" with a
--   dot that never filled. The host's phone counts the same way.
--
-- add_spelling and submit_answer otherwise as in 0022, host_action as in 0023,
-- get_state as in 0024.

-- One more of a spelling, keeping at most 16.
create or replace function public.add_spelling(p_spellings jsonb, p_spelling text) returns jsonb
language sql immutable strict parallel safe
set search_path = ''
return case
	when p_spellings ? p_spelling or (select count(*) from jsonb_object_keys(p_spellings)) < 16
		then p_spellings || jsonb_build_object(p_spelling, coalesce((p_spellings ->> p_spelling)::int, 0) + 1)
	else p_spellings
end;

-- 0022's, except a word's new spelling list is worked out once.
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
			(spellings, key) = (
				select s.spellings, public.shown_word(s.spellings)
				from (select public.add_spelling(t.spellings, v_spelling) as spellings) s
			);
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

-- 0023's, except Hide and Unhide on a word cloud match any spelling the word keeps.
create or replace function public.host_action(p_host_id uuid, p_code text, p_action text, p_key text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_run public.runs;
	v_item public.deck_items;
	v_item_count int;
	v_status text;
	v_item_state text;
	v_position int;
	v_ended_at timestamptz;
	v_version bigint;
	v_expected bigint;
	v_cur public.questions;
	v_target bigint;
	v_renew boolean := false;
	v_shown_forms uuid[];
	illegal constant jsonb := jsonb_build_object('status', 'illegal');
begin
	-- Locked, so two control tabs pressing buttons at once apply in turn.
	select r.* into v_run
	from public.runs r join public.decks d on d.id = r.deck_id
	where r.code = p_code and d.host_id = p_host_id
	for update of r;
	if not found then
		return jsonb_build_object('status', 'not_found');
	end if;
	if v_run.status = 'ended' then
		return illegal;
	end if;

	select * into v_item from public.deck_items where deck_id = v_run.deck_id and position = v_run.current_position;
	select count(*) into v_item_count from public.deck_items where deck_id = v_run.deck_id;
	v_status := v_run.status;
	v_item_state := v_run.item_state;
	v_position := v_run.current_position;
	v_ended_at := v_run.ended_at;
	v_shown_forms := v_run.shown_forms;

	case p_action
		when 'open' then
			-- Opening the first activity is also what starts the run.
			-- A quiz opens through a scheduled start, which is out of scope (ADR-007).
			if v_status not in ('lobby', 'live')
				or v_item_state <> 'closed'
				or v_item.type is null
				or v_item.type not in ('word_cloud', 'poll', 'qna', 'feedback') then
				return illegal;
			end if;
			-- Once shown, a feedback form is closed for good in this run.
			if v_item.type = 'feedback' and v_item.id = any(v_shown_forms) then
				return illegal;
			end if;
			v_status := 'live';
			v_item_state := 'open';
		when 'start' then
			-- A session whose first item has nothing to answer (a slide, a thank-you)
			-- goes live without opening answers.
			if v_status <> 'lobby' then
				return illegal;
			end if;
			v_status := 'live';
		when 'close' then
			if v_status not in ('live', 'frozen') or v_item_state <> 'open' then
				return illegal;
			end if;
			v_item_state := 'closed';
		when 'reveal' then
			-- One press on a feedback form or a poll closes its answers and shows the results.
			if v_status <> 'live'
				or not (v_item_state = 'closed' or (v_item_state = 'open' and v_item.type in ('feedback', 'poll'))) then
				return illegal;
			end if;
			v_item_state := 'revealed';
			if v_item.type = 'feedback' and not v_item.id = any(v_shown_forms) then
				v_shown_forms := v_shown_forms || v_item.id;
			end if;
		when 'next', 'back' then
			v_position := v_position + case p_action when 'next' then 1 else -1 end;
			if v_status <> 'live' or v_position < 0 or v_position >= v_item_count then
				return illegal;
			end if;
			v_item_state := 'closed';
		when 'freeze' then
			if v_status <> 'live' then
				return illegal;
			end if;
			v_status := 'frozen';
		when 'unfreeze' then
			if v_status <> 'frozen' then
				return illegal;
			end if;
			v_status := 'live';
		when 'end' then
			v_status := 'ended';
			v_ended_at := now();
		when 'hide', 'unhide' then
			if v_item.type = 'feedback' then
				return jsonb_build_object('status', 'invalid');
			end if;
			-- The log row and the flag change together (SPEC 20).
			if v_item.type = 'qna' then
				if coalesce(p_key, '') !~ '^[0-9]{1,18}$' then
					return jsonb_build_object('status', 'invalid');
				end if;
				-- Hiding the question on the projector takes it off at once, and
				-- unhiding it later does not put it back.
				update public.questions set hidden = (p_action = 'hide'), on_screen = on_screen and p_action <> 'hide'
				where id = p_key::bigint and run_id = v_run.id and item_id = v_item.id;
			else
				-- A word is named by the spelling it is shown in, which changes as answers
				-- arrive, so the host may name one no longer shown: any spelling it keeps
				-- names it too. A spelling folds to one word, so this is one row at most.
				update public.tallies set hidden = (p_action = 'hide')
				where run_id = v_run.id and item_id = v_item.id and (key = p_key or spellings ? p_key);
			end if;
			if not found then
				return jsonb_build_object('status', 'invalid');
			end if;
			insert into public.moderation (run_id, item_id, key, action) values (v_run.id, v_item.id, p_key, p_action);
		when 'question_next', 'question_back' then
			-- The key is the question the host believes is on the projector ('' for
			-- none). If that is no longer so (a retried request, a double click, a
			-- second control tab), nothing moves, so a repeat can never skip one.
			if v_item.type is distinct from 'qna' or v_status not in ('live', 'frozen')
				or p_key is null or (p_key <> '' and p_key !~ '^[0-9]{1,18}$') then
				return illegal;
			end if;
			v_expected := nullif(p_key, '')::bigint;
			select * into v_cur from public.questions q where q.run_id = v_run.id and q.item_id = v_item.id and q.on_screen;
			if v_cur.id is distinct from v_expected then
				return jsonb_build_object('status', 'ok', 'version', v_run.version, 'moved', false, 'reason', 'stale');
			end if;

			if p_action = 'question_next' then
				-- After a Previous, forward through what was shown before.
				if v_cur.id is not null then
					select q.id into v_target from public.questions q
					where q.run_id = v_run.id and q.item_id = v_item.id and not q.hidden and q.shown_seq > v_cur.shown_seq
					order by q.shown_seq
					limit 1;
				end if;
				-- Otherwise whatever was shown and left unanswered (a question hidden
				-- and unhidden, say), then the top-voted one never shown. One shown
				-- before takes a fresh turn at the end of the history, so walking
				-- forward later cannot land on something already answered.
				if v_target is null then
					select q.id into v_target from public.questions q
					where q.run_id = v_run.id and q.item_id = v_item.id and not q.hidden and not q.answered and q.id is distinct from v_cur.id
					order by q.shown_seq nulls last, q.votes desc, q.created_at, q.id
					limit 1;
					v_renew := true;
				end if;
			else
				select q.id into v_target from public.questions q
				where q.run_id = v_run.id and q.item_id = v_item.id and not q.hidden and q.shown_seq is not null
					and (v_cur.id is null or q.shown_seq < v_cur.shown_seq)
				order by q.shown_seq desc
				limit 1;
			end if;
			if v_target is null then
				return jsonb_build_object('status', 'ok', 'version', v_run.version, 'moved', false,
					'reason', case when p_action = 'question_next' then 'none_left' else 'first' end);
			end if;

			-- Moving on is done with it. Going back leaves the one we left as it was.
			if p_action = 'question_next' and v_cur.id is not null then
				update public.questions set answered = true where id = v_cur.id and not hidden;
			end if;
			update public.questions set on_screen = false where run_id = v_run.id and item_id = v_item.id and on_screen;
			update public.questions set on_screen = true,
				shown_seq = case when shown_seq is null or v_renew
					then (select coalesce(max(s.shown_seq), 0) + 1 from public.questions s where s.run_id = v_run.id and s.item_id = v_item.id)
					else shown_seq end
			where id = v_target;
		when 'answer', 'unanswer' then
			if v_item.type is distinct from 'qna' or coalesce(p_key, '') !~ '^[0-9]{1,18}$' then
				return jsonb_build_object('status', 'invalid');
			end if;
			update public.questions set answered = (p_action = 'answer')
			where id = p_key::bigint and run_id = v_run.id and item_id = v_item.id;
			if not found then
				return jsonb_build_object('status', 'invalid');
			end if;
		else
			return jsonb_build_object('status', 'invalid');
	end case;

	update public.runs
	set status = v_status,
		item_state = v_item_state,
		current_position = v_position,
		opens_at = case when v_position <> v_run.current_position then null else opens_at end,
		closes_at = case when v_position <> v_run.current_position then null else closes_at end,
		ended_at = v_ended_at,
		shown_forms = v_shown_forms,
		version = version + 1,
		last_activity_at = now()
	where id = v_run.id
	returning version into v_version;

	if p_action in ('question_next', 'question_back') then
		return jsonb_build_object('status', 'ok', 'version', v_version, 'moved', true);
	end if;
	return jsonb_build_object('status', 'ok', 'version', v_version);
end;
$$;

-- 0024's, except `asked` counts only questions that have been or can still be on screen.
create or replace function public.get_state(p_code text) returns jsonb
language sql stable
security definer
set search_path = ''
return (
	select jsonb_build_object(
		'code', r.code,
		'status', r.status,
		'version', r.version,
		'currentPosition', r.current_position,
		'itemState', r.item_state,
		'opensAt', r.opens_at,
		'closesAt', r.closes_at,
		'serverNow', (extract(epoch from now()) * 1000)::bigint,
		'hostName', (select h.name from public.decks d join public.hosts h on h.user_id = d.host_id where d.id = r.deck_id),
		'item', case when i.id is null then null else jsonb_build_object(
			'type', i.type,
			-- Keys that are secret until the host reveals the item. The quiz adds
			-- to this list in Milestone 2 if it needs more than `correct`.
			-- A slide's page and the host's notes never go in this state: the
			-- page is fetched once through get_slide, and notes are for host_view.
			'settings', case when r.item_state = 'revealed' then public.without_keys(i.settings, array['html', 'notes'])
				else public.without_keys(i.settings, array['correct', 'html', 'notes']) end
		) end,
		-- Absent, not just undrawn: this state is public and cached, so a feedback
		-- form's ratings (ADR-018) and a poll's counts must not be in it before the
		-- host shows them.
		'tallies', case when i.type in ('feedback', 'poll') and r.item_state <> 'revealed' then '[]'::jsonb else coalesce((
			select jsonb_agg(jsonb_build_array(t.key, t.count) order by t.count desc, t.key)
			from (
				select key, count from public.tallies
				where run_id = r.id and item_id = i.id and not hidden
					-- The count of forms is sent as `responses`, not as a rating.
					and not (i.type = 'feedback' and key = 'n')
				order by count desc, key
				limit 100
			) t
		), '[]'::jsonb) end,
		-- How many have answered: a feedback form's count of forms sent, a poll's votes.
		'responses', case when i.type = 'feedback' then coalesce((
			select t.count from public.tallies t where t.run_id = r.id and t.item_id = i.id and t.key = 'n'
		), 0) when i.type = 'poll' then coalesce((
			select sum(t.count)::int from public.tallies t where t.run_id = r.id and t.item_id = i.id
		), 0) else 0 end,
		'questions', case when i.type = 'qna' then coalesce((
			select jsonb_agg(jsonb_build_array(q.id, q.text, q.votes) order by q.votes desc, q.created_at, q.id)
			from (
				select id, text, votes, created_at from public.questions
				where run_id = r.id and item_id = i.id and not hidden and not answered
				order by votes desc, created_at, id
				limit 40
			) q
		), '[]'::jsonb) else '[]'::jsonb end,
		-- The question the host has put on the projector (null if none, or if it was
		-- hidden since), and how many others are still waiting their turn.
		'shown', case when i.type = 'qna' then (
			select jsonb_build_array(q.id, q.text, q.votes) from public.questions q
			where q.run_id = r.id and q.item_id = i.id and q.on_screen and not q.hidden
		) end,
		-- Counted up to 101 (the page shows 100+ above 100) and read through the
		-- main-list index, so a room with thousands of questions costs no more than
		-- one with a hundred.
		'waiting', case when i.type = 'qna' then (
			select count(*) from (
				select 1 from public.questions q
				where q.run_id = r.id and q.item_id = i.id and not q.hidden and not q.answered and not q.on_screen
				order by q.votes desc, q.created_at, q.id
				limit 101
			) w
		) else 0 end,
		-- "Question 2 of 5" on the projector: the place of the question on screen among
		-- those put up so far, out of every question asked and still visible, counted as
		-- the host's phone counts them from host_view's turns. Null with nothing on screen.
		'shownTurn', case when i.type = 'qna' then (
			select (
				select count(*)::int from public.questions q
				where q.run_id = r.id and q.item_id = i.id and not q.hidden
					and q.shown_seq is not null and q.shown_seq <= cur.shown_seq
			)
			from public.questions cur
			where cur.run_id = r.id and cur.item_id = i.id and cur.on_screen and not cur.hidden
		) end,
		-- Questions that have been up or can still come up: one marked answered before it
		-- was ever shown never will, so it isn't counted.
		'asked', case when i.type = 'qna' then (
			select count(*)::int from public.questions q
			where q.run_id = r.id and q.item_id = i.id and not q.hidden
				and (q.shown_seq is not null or not q.answered)
		) else 0 end,
		'players', coalesce((
			select jsonb_agg(jsonb_build_array(p.nickname, p.score) order by p.score desc, p.nickname)
			from (
				select nickname, score from public.players
				where run_id = r.id
				order by score desc, nickname
				limit 10
			) p
		), '[]'::jsonb)
	)
	from public.runs r
	left join public.deck_items i on i.deck_id = r.deck_id and i.position = r.current_position
	where r.code = p_code
);

revoke execute on function public.add_spelling(jsonb, text) from public, anon, authenticated;
revoke execute on function public.submit_answer(text, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.submit_answer(text, uuid, uuid, text, text) to service_role;
revoke execute on function public.host_action(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.host_action(uuid, text, text, text) to service_role;
revoke execute on function public.get_state(text) from public, anon, authenticated;
grant execute on function public.get_state(text) to service_role;
