-- A saved upvote is recognised before the room's limit (ADR-024), as submit_answer has
-- done for answers since 0026: in a rush, a phone resending an upvote after a lost reply
-- was told no although the vote was stored. Taking one back is the same.
--
-- Otherwise vote_question as in 0010, with the same parameters, so the app works with or
-- without this and its grants stand. Deletes and rewrites no data.

create or replace function public.vote_question(
	p_code text,
	p_participant_id uuid,
	p_question_id bigint,
	p_up boolean,
	p_ip_hash text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	ip_limit constant int := 2000;
	run_limit constant int := 600;
	v_window timestamptz := date_bin('10 seconds', now(), timestamptz '2000-01-01 00:00:00+00');
	v_hits int;
	v_run public.runs;
	v_question public.questions;
	v_changed int;
	v_votes int;
begin
	if p_code is null or p_participant_id is null or p_question_id is null or p_up is null or coalesce(p_ip_hash, '') = '' then
		return jsonb_build_object('status', 'invalid');
	end if;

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

	-- Already as asked: a resend after a lost reply. It gets the answer it got the first
	-- time, even if the Q&A has closed since or the room is at its limit, because it
	-- stores nothing. It has already cost its address.
	select q.votes into v_votes
	from public.questions q
	where q.id = p_question_id and q.run_id = v_run.id
		and p_up = exists (
			select 1 from public.question_votes v
			where v.question_id = q.id and v.participant_id = p_participant_id
		);
	if found then
		return jsonb_build_object('status', 'ok', 'voted', p_up, 'votes', v_votes);
	end if;

	insert into public.rate_limits as r (key, window_start, count)
	values ('run:' || v_run.id, v_window, 1)
	on conflict (key, window_start) do update set count = r.count + 1
	returning r.count into v_hits;
	if v_hits > run_limit then
		return jsonb_build_object('status', 'rate_limited');
	end if;

	if v_run.status = 'frozen' then
		return jsonb_build_object('status', 'frozen');
	end if;
	if v_run.status <> 'live' or v_run.item_state <> 'open' then
		return jsonb_build_object('status', 'closed');
	end if;

	-- Only a question on the item being shown now, and still in the main list.
	select q.* into v_question
	from public.questions q
	join public.deck_items i on i.id = q.item_id
	where q.id = p_question_id and q.run_id = v_run.id and i.position = v_run.current_position;
	if not found or v_question.hidden or v_question.answered then
		return jsonb_build_object('status', 'closed');
	end if;

	if p_up then
		insert into public.question_votes (question_id, participant_id) values (p_question_id, p_participant_id)
		on conflict do nothing;
	else
		delete from public.question_votes where question_id = p_question_id and participant_id = p_participant_id;
	end if;
	get diagnostics v_changed = row_count;

	-- The count moves only when the vote itself changed.
	if v_changed > 0 then
		update public.questions set votes = votes + case when p_up then 1 else -1 end
		where id = p_question_id
		returning votes into v_votes;
		update public.runs set version = version + 1, last_activity_at = now() where id = v_run.id;
	else
		v_votes := v_question.votes;
	end if;

	return jsonb_build_object('status', 'ok', 'voted', p_up, 'votes', v_votes);
end;
$$;
