-- Slides (ADR-019): one session holds a whole talk, its slides
-- between its activities.
--
-- A slide ('slide') is a page of HTML, shown on the projector inside a sandboxed frame
-- with no scripts, plus the host's speaker notes. Its `prompt` is its title, 1 to 140
-- characters as for every item. Nothing is answered on it: host_action's 'open'
-- already refuses any type but word_cloud, poll, qna and feedback.
--
-- What changes from 0019/0020:
-- * get_state (public, cached) never carries a slide's page or notes. The projector
--   fetches the page once through get_slide, which serves only a slide the room has
--   already reached, so nobody can read ahead to a quiz's answer.
-- * host_view carries the notes (not the page, which it would send every poll) and
--   `next`, the type and title of the item after this one.
-- * host_action has 'start': a lobby session goes live without opening answers, so a
--   session may now start on a slide or a thank-you slide.
-- * start_session takes slides, up to 150 items (a 46-slide talk, its activities and
--   a demo), and any type may come first.
-- * host_export leaves slides out: they hold no answers.

alter table public.deck_items drop constraint deck_items_type_check;
alter table public.deck_items add constraint deck_items_type_check check (type in ('word_cloud', 'poll', 'quiz', 'qna', 'thanks', 'feedback', 'slide'));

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
		-- form's ratings must not be in it before the host shows them (ADR-018).
		'tallies', case when i.type = 'feedback' and r.item_state <> 'revealed' then '[]'::jsonb else coalesce((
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
		'responses', case when i.type = 'feedback' then coalesce((
			select t.count from public.tallies t where t.run_id = r.id and t.item_id = i.id and t.key = 'n'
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

create or replace function public.host_view(p_host_id uuid, p_code text) returns jsonb
language sql stable
security definer
set search_path = ''
return (
	select jsonb_build_object(
		'code', r.code,
		'status', r.status,
		'version', r.version,
		'currentPosition', r.current_position,
		'itemCount', (select count(*) from public.deck_items where deck_id = r.deck_id),
		'itemState', r.item_state,
		'item', case when i.id is null then null else jsonb_build_object('type', i.type, 'settings', public.without_keys(i.settings, array['html'])) end,
		-- What comes after this, so the host can see it coming.
		'next', (select jsonb_build_object('type', n.type, 'prompt', n.settings ->> 'prompt') from public.deck_items n
			where n.deck_id = r.deck_id and n.position = r.current_position + 1),
		'tallies', coalesce((
			select jsonb_agg(jsonb_build_array(t.key, t.count, t.hidden) order by t.count desc, t.key)
			from (
				select key, count, hidden from public.tallies
				where run_id = r.id and item_id = i.id
				order by count desc, key
				limit 300
			) t
		), '[]'::jsonb),
		'responses', case when i.type = 'feedback' then coalesce((
			select t.count from public.tallies t where t.run_id = r.id and t.item_id = i.id and t.key = 'n'
		), 0) else 0 end,
		'formShown', coalesce(i.type = 'feedback' and i.id = any(r.shown_forms), false),
		'shown', case when i.type = 'qna' then (
			select q.id from public.questions q where q.run_id = r.id and q.item_id = i.id and q.on_screen
		) end,
		'questions', case when i.type = 'qna' then coalesce((
			select jsonb_agg(jsonb_build_array(q.id, q.text, q.votes, q.hidden, q.answered, q.shown_seq)
				order by q.answered, q.votes desc, q.created_at, q.id)
			from (
				select id, text, votes, hidden, answered, shown_seq, created_at from public.questions
				where run_id = r.id and item_id = i.id
				order by answered, votes desc, created_at, id
				limit 300
			) q
		), '[]'::jsonb) else '[]'::jsonb end
	)
	from public.runs r
	join public.decks d on d.id = r.deck_id and d.host_id = p_host_id
	left join public.deck_items i on i.deck_id = r.deck_id and i.position = r.current_position
	where r.code = p_code
);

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
			-- One press on a feedback form closes its answers and shows the results.
			if v_status <> 'live'
				or not (v_item_state = 'closed' or (v_item_state = 'open' and v_item.type = 'feedback')) then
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
				update public.tallies set hidden = (p_action = 'hide')
				where run_id = v_run.id and item_id = v_item.id and key = p_key;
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

-- 0019's export, leaving out slides: nobody answers them, so they have no rows to export.

create or replace function public.host_export(p_host_id uuid, p_code text) returns jsonb
language sql stable
security definer
set search_path = ''
return (
	select jsonb_build_object(
		'code', r.code,
		'items', coalesce((
			select jsonb_agg(jsonb_build_object(
				'position', i.position,
				'type', i.type,
				'prompt', i.settings ->> 'prompt',
				'form', case when i.type = 'feedback' then i.settings -> 'questions' end,
				'tallies', coalesce((
					select jsonb_agg(jsonb_build_array(t.key, t.count, t.hidden) order by t.count desc, t.key)
					from public.tallies t
					where t.run_id = r.id and t.item_id = i.id
				), '[]'::jsonb),
				'questions', coalesce((
					select jsonb_agg(jsonb_build_array(q.text, q.votes, q.hidden, q.answered) order by q.votes desc, q.created_at, q.id)
					from public.questions q
					where q.run_id = r.id and q.item_id = i.id
				), '[]'::jsonb)
			) order by i.position)
			from public.deck_items i
			where i.deck_id = r.deck_id and i.type <> 'slide'
		), '[]'::jsonb)
	)
	from public.runs r
	join public.decks d on d.id = r.deck_id and d.host_id = p_host_id
	where r.code = p_code
);

create or replace function public.start_session(p_host_id uuid, p_items jsonb) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_deck uuid;
	v_item jsonb;
	v_position int;
	v_type text;
	v_prompt text;
	v_options text[];
	v_settings jsonb;
begin
	if not exists (select 1 from public.hosts where user_id = p_host_id) then
		return jsonb_build_object('status', 'not_host');
	end if;
	if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 150 then
		return jsonb_build_object('status', 'invalid');
	end if;

	insert into public.decks (host_id, title) values (p_host_id, 'Session') returning id into v_deck;
	for v_item, v_position in select value, ordinality - 1 from jsonb_array_elements(p_items) with ordinality loop
		v_type := v_item ->> 'type';
		v_prompt := btrim(coalesce(v_item ->> 'prompt', ''));
		if char_length(v_prompt) not between 1 and 140 then
			raise exception 'invalid item' using errcode = 'VQ002';
		end if;
		case v_type
			when 'word_cloud', 'qna', 'thanks' then
				v_settings := jsonb_build_object('prompt', v_prompt);
			when 'slide' then
				-- The prompt is the slide's title, for the host's list. The page is
				-- HTML shown only inside a sandboxed frame with no scripts; notes are
				-- the host's own and never leave host_view.
				if jsonb_typeof(v_item -> 'html') is distinct from 'string'
					or char_length(v_item ->> 'html') not between 1 and 65536
					or (v_item ? 'notes' and jsonb_typeof(v_item -> 'notes') is distinct from 'string')
					or char_length(coalesce(v_item ->> 'notes', '')) > 8000 then
					raise exception 'invalid item' using errcode = 'VQ002';
				end if;
				v_settings := jsonb_build_object('prompt', v_prompt, 'html', v_item ->> 'html', 'notes', coalesce(v_item ->> 'notes', ''));
			when 'poll' then
				if jsonb_typeof(v_item -> 'options') is distinct from 'array' then
					raise exception 'invalid item' using errcode = 'VQ002';
				end if;
				v_options := (
					select array_agg(btrim(o) order by n)
					from jsonb_array_elements_text(v_item -> 'options') with ordinality as u(o, n)
				);
				-- Options are told apart by their text, so two that differ only in
				-- case would be confusing on a phone and are refused.
				if coalesce(cardinality(v_options), 0) not between 2 and 6
					or exists (select 1 from unnest(v_options) o where char_length(o) not between 1 and 80)
					or (select count(distinct lower(o)) from unnest(v_options) o) <> cardinality(v_options) then
					raise exception 'invalid item' using errcode = 'VQ002';
				end if;
				v_settings := jsonb_build_object('prompt', v_prompt, 'options', to_jsonb(v_options));
			when 'feedback' then
				-- Questions are told apart by their place, not their text, so two
				-- alike are allowed.
				-- A list first, on its own: SQL does not promise to test an OR left to right.
				if jsonb_typeof(v_item -> 'questions') is distinct from 'array' then
					raise exception 'invalid item' using errcode = 'VQ002';
				end if;
				if jsonb_array_length(v_item -> 'questions') not between 1 and 6
					or exists (
						select 1 from jsonb_array_elements(v_item -> 'questions') q
						where jsonb_typeof(q -> 'text') is distinct from 'string'
							or char_length(btrim(q ->> 'text')) not between 1 and 80
							or jsonb_typeof(q -> 'scale') is distinct from 'string'
							or public.feedback_scale_max(q ->> 'scale') is null
					) then
					raise exception 'invalid item' using errcode = 'VQ002';
				end if;
				v_settings := jsonb_build_object('prompt', v_prompt, 'questions', (
					select jsonb_agg(jsonb_build_object('text', btrim(q ->> 'text'), 'scale', q ->> 'scale') order by n)
					from jsonb_array_elements(v_item -> 'questions') with ordinality as u(q, n)
				));
			else
				raise exception 'invalid item' using errcode = 'VQ002';
		end case;
		insert into public.deck_items (deck_id, position, type, settings) values (v_deck, v_position, v_type, v_settings);
	end loop;

	return jsonb_build_object('status', 'ok', 'code', public.create_run(v_deck));
exception when sqlstate 'VQ002' then
	-- Leaving this block undoes the deck and any items already added.
	return jsonb_build_object('status', 'invalid');
end;
$$;

-- A slide's page, for the projector: only a slide at or before where the room is now.
create or replace function public.get_slide(p_code text, p_position int) returns text
language sql stable
security definer
set search_path = ''
return (
	select i.settings ->> 'html'
	from public.runs r
	join public.deck_items i on i.deck_id = r.deck_id and i.position = p_position and i.type = 'slide'
	where r.code = p_code and p_position <= r.current_position
);

revoke execute on function public.get_state(text) from public, anon, authenticated;
revoke execute on function public.host_view(uuid, text) from public, anon, authenticated;
revoke execute on function public.host_action(uuid, text, text, text) from public, anon, authenticated;
revoke execute on function public.host_export(uuid, text) from public, anon, authenticated;
revoke execute on function public.start_session(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.get_slide(text, int) from public, anon, authenticated;
grant execute on function public.get_state(text) to service_role;
grant execute on function public.host_view(uuid, text) to service_role;
grant execute on function public.host_action(uuid, text, text, text) to service_role;
grant execute on function public.host_export(uuid, text) to service_role;
grant execute on function public.start_session(uuid, jsonb) to service_role;
grant execute on function public.get_slide(text, int) to service_role;
