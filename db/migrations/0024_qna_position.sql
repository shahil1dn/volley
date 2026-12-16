-- The projector shows which Q&A question is up and how many there are: "Question 2
-- of 5" and a row of dots (Shahil, 7 Dec 2026), so the room can follow the host from
-- the first question to the last.
--
-- get_state (public, cached) adds `shownTurn`, the place of the question on screen
-- among those put up so far, and `asked`, every question asked and still visible.
-- Both read questions through the (run_id, item_id) index. Hidden questions count in
-- neither, as on the host's phone.
--
-- 0023's get_state otherwise as it was.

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
		'asked', case when i.type = 'qna' then (
			select count(*)::int from public.questions q
			where q.run_id = r.id and q.item_id = i.id and not q.hidden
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

revoke execute on function public.get_state(text) from public, anon, authenticated;
grant execute on function public.get_state(text) to service_role;
