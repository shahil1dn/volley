-- Answers and slide moves say what they were meant for (ADR-024).
--
-- * submit_answer takes the position of the item the phone was showing and refuses a
--   mismatch with 'moved': an answer was filed under whatever was open when it arrived,
--   so a phone a few seconds behind could vote in a poll it had never shown.
-- * submit_answer recognises a saved answer before the room's limit, so a resend after a
--   lost reply is no longer refused in a rush. Its address's limit still comes first.
-- * host_action's next and back take, as p_key, the step the host was looking at, and move
--   nothing if the session is elsewhere, as question_next has done since 0015.
--
-- Both new values may be left out, so the app from before this migration keeps working on
-- it. submit_answer is dropped first: a new parameter makes a second function, and calls
-- with five values would then match both.
--
-- Otherwise submit_answer and host_action as in 0025. Deletes and rewrites no data.

-- Gives up rather than holding up every answer behind it.
set local lock_timeout = '5s';

drop function public.submit_answer(text, uuid, uuid, text, text);

create function public.submit_answer(
	p_code text,
	p_participant_id uuid,
	p_submit_id uuid,
	p_value text,
	p_ip_hash text,
	p_position int default null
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

	-- Counted before anything else, so retries and refusals cost this address's budget too.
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

	-- A repeat of an accepted submit gets the answer it got the first time, even if
	-- the item has closed since (SPEC 12) or the room is at its limit: it stores
	-- nothing, so it costs the room nothing. It has already cost its address, and
	-- only the person who sent the answer can match it, so made-up ids go on to the
	-- room's limit below.
	select * into v_prior from public.responses
	where participant_id = p_participant_id and submit_id = p_submit_id;
	if found then
		return jsonb_build_object('status', 'ok',
			'left', public.answers_left(v_prior.run_id, v_prior.item_id, p_participant_id));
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

	if v_run.status not in ('live', 'frozen') then
		return jsonb_build_object('status', 'closed');
	end if;
	-- The phone was showing another item, so this answer is for a question that has
	-- gone (ADR-024). Null is a phone page from before this rule, which can't say.
	if p_position <> v_run.current_position then
		return jsonb_build_object('status', 'moved');
	end if;
	if v_run.status = 'frozen' then
		return jsonb_build_object('status', 'frozen');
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
			-- The key is the step the host believes is showing, as for question_next
			-- below: if it isn't, nothing moves, so a retry or a second device can't skip
			-- one. Null is a control page from before this rule, which doesn't say.
			if v_status <> 'live' or p_key !~ '^[0-9]{1,18}$' then
				return illegal;
			end if;
			if p_key::bigint <> v_position then
				return jsonb_build_object('status', 'ok', 'version', v_run.version, 'moved', false, 'reason', 'stale');
			end if;
			v_position := v_position + case p_action when 'next' then 1 else -1 end;
			if v_position < 0 or v_position >= v_item_count then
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

	if p_action in ('question_next', 'question_back', 'next', 'back') then
		return jsonb_build_object('status', 'ok', 'version', v_version, 'moved', true);
	end if;
	return jsonb_build_object('status', 'ok', 'version', v_version);
end;
$$;

revoke execute on function public.submit_answer(text, uuid, uuid, text, text, int) from public, anon, authenticated;
grant execute on function public.submit_answer(text, uuid, uuid, text, text, int) to service_role;
revoke execute on function public.host_action(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.host_action(uuid, text, text, text) to service_role;
