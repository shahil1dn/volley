<script lang="ts">
	import { onMount } from 'svelte';
	import { cloudPng } from '$lib/cloud-png';
	import { connectionLost } from '$lib/room-client';
	import { feedbackResults, formatAverage, formQuestions, pointLabel, ratingLabel } from '$lib/feedback';
	import Brand from '$lib/Brand.svelte';
	import { brand } from '$lib/brand';
	import QRCode from 'qrcode';
	import { ACTIVITY_TYPES } from '$lib/session-limits';

	let { data } = $props();

	type HostView = {
		status: 'lobby' | 'live' | 'frozen' | 'ended';
		version: number;
		currentPosition: number;
		itemCount: number;
		itemState: string;
		item: { type: string; settings: Record<string, unknown> } | null;
		tallies: [string, number, boolean][];
		// Q&A: [id, text, votes, hidden, answered, turn], the main list first. The
		// turn is when it was first put on the projector (null: not yet).
		questions: [number, string, number, boolean, boolean, number | null][];
		// Q&A: the id of the question on the projector now.
		shown: number | null;
		// A feedback form: how many forms have been sent. Its ratings are in `tallies`.
		responses: number;
		// A feedback form shown once in this run: it can't take answers again (ADR-018).
		formShown: boolean;
		// The item after this one, so the host sees it coming (0021); null on the last.
		next: { type: string; prompt: string | null } | null;
	};

	const POLL_MS = 2000;
	// Why a Next or Previous question moved nothing (the database says which).
	const UNMOVED: Record<string, string> = {
		none_left: 'No more questions are waiting.',
		first: 'That is the first question shown.',
		stale: 'The projector had already moved.',
	};
	const REFUSED: Record<number, string> = {
		409: "That can't be done right now.",
		404: "This session isn't yours, or it no longer exists.",
		401: "You've been signed out, so that wasn't done.",
		403: "You're no longer a host on this Volley, so that wasn't done.",
	};

	let view = $state<HostView | null>(null);
	let missing = $state(false);
	let busy = $state(false);
	let notice = $state('');
	// Where the notice is said: beside the Next or Previous that was pressed (in the pinned bar, or the
	// Step group further down), or in the one place every other button shares.
	let noticeBy = $state<'bar' | 'step' | 'page'>('page');
	// Refreshes that failed in a row, and whether the server said the host is signed out.
	let failedPolls = $state(0);
	let signedOut = $state(false);
	// The phone remote: a QR code of a pairing link, shown here on the host's own screen
	// only when asked for, never on the projector. The link works for 10 minutes.
	let pairSvg = $state<string | null>(null);
	let pairError = $state('');
	let pairTimer: ReturnType<typeof setTimeout> | undefined;
	function hidePair() {
		clearTimeout(pairTimer);
		pairSvg = null;
	}
	async function showPair() {
		hidePair();
		pairError = '';
		try {
			const response = await fetch('/api/host/pair', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ code: data.code }),
			});
			const result = (await response.json()) as { status: string; link?: string };
			if (!response.ok || !result.link) throw new Error(result.status);
			pairSvg = await QRCode.toString(result.link, { type: 'svg', margin: 1 });
			pairTimer = setTimeout(hidePair, 10 * 60 * 1000);
		} catch {
			pairError = "Couldn't make a phone link. Try again.";
		}
	}
	// The account is signed in but is no longer a host (removed while the page was open).
	let notHost = $state(false);

	const live = $derived(view?.status === 'live');
	const ended = $derived(view?.status === 'ended');
	// Ending leaves the item's own state as it was, but nothing is accepted after
	// the end (submit_answer checks the status), so say so.
	const answers = $derived(ended ? 'closed' : view?.itemState);
	const SESSION_LABELS: Record<string, string> = { lobby: 'Not started', live: 'Live', frozen: 'Frozen', ended: 'Ended' };
	const ANSWER_LABELS: Record<string, string> = { open: 'Open', closed: 'Closed', revealed: 'Shown' };
	const isPoll = $derived(view?.item?.type === 'poll');
	const isQna = $derived(view?.item?.type === 'qna');
	const isThanks = $derived(view?.item?.type === 'thanks');
	const isSlide = $derived(view?.item?.type === 'slide');
	// The host's speaker notes: only ever in the host view, never the public state (0021).
	const notes = $derived(typeof view?.item?.settings.notes === 'string' ? view.item.settings.notes : '');
	const TYPE_NAMES: Record<string, string> = { ...Object.fromEntries(ACTIVITY_TYPES), slide: 'Slide' };
	const isFeedback = $derived(view?.item?.type === 'feedback');
	// The host sees a form's results live, before the projector does.
	const results = $derived(isFeedback ? feedbackResults(formQuestions(view?.item?.settings), view?.tallies ?? []) : []);
	// "3 of 12": this question's turn among the visible questions that have been or can still
	// be on screen (one marked answered before it was shown never will), as the projector
	// counts them (0025), and how many others are waiting (unanswered, not on screen).
	const asked = $derived((view?.questions ?? []).filter(([, , , hidden, answered, turn]) => !hidden && (turn !== null || !answered)));
	const turn = $derived(asked.find(([id]) => id === view?.shown)?.[5] ?? null);
	const position = $derived(turn === null ? 0 : asked.filter((q) => q[5] !== null && q[5] <= turn).length);
	const waitingCount = $derived(asked.filter(([id, , , , answered]) => !answered && id !== view?.shown).length);
	const screenLine = $derived(
		view?.shown == null ? `Nothing on screen · ${waitingCount} waiting` : `On screen: ${position} of ${asked.length} · ${waitingCount} waiting`,
	);
	const prompt = $derived(typeof view?.item?.settings.prompt === 'string' ? view.item.settings.prompt : '');
	// What the projector shows: hidden words stay out of the image too.
	const visible = $derived((view?.tallies ?? []).filter(([, , hidden]) => !hidden).map(([word, count]): [string, number] => [word, count]));

	// `fromTimer`: the steady poll, not the refresh an action asks for. Only the poll may clear a
	// notice, or an action's own message would vanish the moment its refresh returned.
	async function refresh(fromTimer = false) {
		try {
			const response = await fetch(`/api/r/${data.code}/host`, { cache: 'no-store' });
			signedOut = response.status === 401;
			notHost = response.status === 403;
			if (response.status === 404) missing = true;
			if (response.ok) {
				view = await response.json();
				// A notice about a failed action is stale once the connection is back.
				if (fromTimer && failedPolls > 0) notice = '';
				failedPolls = 0;
			} else if (response.status !== 404 && !signedOut && !notHost) failedPolls++;
		} catch {
			// Offline for a moment: keep the last view, say so once it lasts, and try again next tick.
			failedPolls++;
		}
	}

	const stepKey = () => String(view?.currentPosition ?? '');

	// The key is what the host is looking at, so the database can refuse a press meant for
	// something else: a question or word, or for Next and Previous the step.
	async function act(action: string, key?: string) {
		if (action === 'end' && !confirm('End this session? Answers close for good.')) return;
		busy = true;
		notice = '';
		if (action.startsWith('question_')) noticeBy = 'bar';
		else if (action === 'next' || action === 'back') noticeBy = isSlide ? 'bar' : 'step';
		else noticeBy = 'page';
		let unconfirmed = false;
		try {
			const response = await fetch(`/api/r/${data.code}/host`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action, key }),
			});
			if (response.status === 401) signedOut = true;
			if (response.status === 403) notHost = true;
			unconfirmed = response.status >= 500;
			if (!response.ok) notice = REFUSED[response.status] ?? 'That didn’t work. Try again.';
			else if (action.startsWith('question_') || action === 'next' || action === 'back') {
				const reply = await response.json().catch(() => ({}));
				if (reply.moved === false) notice = UNMOVED[reply.reason] ?? '';
			}
		} catch {
			notice = 'No connection. Try again.';
			unconfirmed = true;
		}
		await refresh();
		// The session has left the step this was pressed on, so only the reply was lost: trying again would skip one.
		if (unconfirmed && (action === 'next' || action === 'back') && view && stepKey() !== key) notice = '';
		busy = false;
	}

	async function downloadPng() {
		notice = '';
		noticeBy = 'page';
		try {
			const url = URL.createObjectURL(await cloudPng(prompt, visible));
			const link = document.createElement('a');
			link.href = url;
			link.download = `volley-${data.code}-word-cloud.png`;
			link.click();
			// Freed later, not at once: some browsers start the download after click() returns.
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		} catch {
			notice = 'Could not make the image in this browser.';
		}
	}

	onMount(() => {
		refresh();
		const timer = setInterval(() => refresh(true), POLL_MS);
		return () => clearInterval(timer);
	});
</script>

<svelte:head>
	<title>Control · {data.code} · {brand.name}</title>
</svelte:head>

<main class="control">
	<header class="masthead"><Brand /><p class="label">Room {data.code} · control</p></header>
	{#if missing}
		<!-- No banners here: the session isn't there to be out of date. -->
	{:else if signedOut}
		<p class="notice" role="alert">You've been signed out, so this page can't update or send anything. <a href="/">Sign in again</a> to carry on; the session keeps running.</p>
	{:else if notHost}
		<p class="notice" role="alert">You're no longer a host on this Volley, so this page can't update or send anything.</p>
	{:else if connectionLost(failedPolls)}
		<p class="notice" role="status">Connection lost. {view ? "What's below may be out of date. " : ''}Trying again…</p>
	{/if}
	{#if missing}
		<h1>We can't find that session</h1>
	{:else if !view}
		{#if !signedOut && !notHost}<p class="hint" aria-live="polite">Loading…</p>{/if}
	{:else}
		<h1>{prompt}</h1>
		<!-- Pinned to the top while the page scrolls: where the session is, and the one thing the host does next. -->
		<div class="control__top" role="group" aria-label="Status and main action">
			<dl class="status" aria-live="polite">
				<div class="status__item"><dt>Session</dt><dd>{SESSION_LABELS[view.status] ?? view.status}</dd></div>
				<div class="status__item"><dt>Answers</dt><dd>{isThanks || isSlide ? 'None' : (ANSWER_LABELS[answers ?? ''] ?? answers)}</dd></div>
				<div class="status__item"><dt>Step</dt><dd>{view.currentPosition + 1} of {view.itemCount}</dd></div>
			</dl>
			<!-- A slide has no Step group, so what is said there comes here once a slide is showing. -->
			{#if notice && (noticeBy === 'bar' || (noticeBy === 'step' && isSlide))}<p class="error control__said" role="alert">{notice}</p>{/if}
			<div class="control__main">
				{#if (isSlide || isThanks) && view.status === 'lobby'}
					<!-- Nothing to open on a slide, so Start is what puts the session live (0021). -->
					<button class="btn" disabled={busy} onclick={() => act('start')}>Start session</button>
				{:else if isSlide}
					<!-- On a slide the one thing to do is move: Next is the big button, Previous beside it. -->
					<button class="btn btn--quiet" disabled={busy || !live || view.currentPosition === 0} onclick={() => act('back', stepKey())}>Previous</button>
					<button class="btn" disabled={busy || !live || view.currentPosition >= view.itemCount - 1} onclick={() => act('next', stepKey())}>Next</button>
				{:else if isThanks}
					<!-- Nothing is answered on a thank-you slide: it is on screen as soon as it is reached. -->
					<p class="hint">On screen now. Nothing to answer.</p>
				{:else if isQna && view.status === 'lobby'}
					<!-- Nothing can move until the session is live, so the first step is opening answers. -->
					<button class="btn" disabled={busy} onclick={() => act('open')}>Open answers</button>
				{:else if isFeedback && answers === 'revealed'}
					<p class="hint">Results are on the projector. This form is closed for good.</p>
				{:else if isFeedback && view.formShown}
					<!-- Shown before, then Next and Back: no answers can arrive, but the same results can go back up. -->
					<p class="hint control__note">Results were shown, so this form is closed for good.</p>
					<button class="btn" disabled={busy || !live} onclick={() => act('reveal')}>Show results</button>
				{:else if isFeedback && view.status !== 'lobby'}
					<!-- Show results also closes answers, in the same step, and for good. -->
					{#if answers === 'open'}
						<button class="btn btn--quiet" disabled={busy || ended} onclick={() => act('close')}>Close answers</button>
					{:else}
						<button class="btn btn--quiet" disabled={busy || ended || view.status === 'frozen'} onclick={() => act('open')}>Open answers</button>
					{/if}
					<button class="btn" disabled={busy || !live} onclick={() => act('reveal')}>Show results</button>
					<p class="hint control__note">Closes this form for good.</p>
				{:else if isPoll && answers === 'revealed'}
					<p class="hint">Results are on the projector.</p>
				{:else if isPoll && view.status !== 'lobby'}
					<!-- The projector holds the counts back until this (0023); Show results also closes answers. -->
					{#if answers === 'open'}
						<button class="btn btn--quiet" disabled={busy || ended} onclick={() => act('close')}>Close answers</button>
					{:else}
						<button class="btn btn--quiet" disabled={busy || ended || view.status === 'frozen'} onclick={() => act('open')}>Open answers</button>
					{/if}
					<button class="btn" disabled={busy || !live} onclick={() => act('reveal')}>Show results</button>
				{:else if isQna}
					<button class="btn btn--quiet" disabled={busy || !live} onclick={() => act('question_back', String(view?.shown ?? ''))}>Previous question</button>
					<button class="btn" disabled={busy || !live} onclick={() => act('question_next', String(view?.shown ?? ''))}>Next question</button>
				{:else if answers === 'open'}
					<button class="btn" disabled={busy || ended} onclick={() => act('close')}>Close answers</button>
				{:else}
					<button class="btn" disabled={busy || ended || view.status === 'frozen'} onclick={() => act('open')}>Open answers</button>
				{/if}
			</div>
		</div>
		{#if notes}
			<section class="control__notes" aria-label="Speaker notes">
				<h2>Notes</h2>
				<p>{notes}</p>
			</section>
		{/if}
		<p class="hint">{view.next ? `Up next: ${TYPE_NAMES[view.next.type] ?? view.next.type} · ${view.next.prompt ?? ''}` : 'This is the last item.'}</p>
		{#if data.canPair && !ended}
			<section class="control__pair" aria-label="Phone remote">
				{#if pairSvg}
					<div class="host__qr control__pairQr" role="img" aria-label="QR code to control this session from your phone">{@html pairSvg}</div>
					<p class="hint">Scan with your phone to control this session. No password needed. Works for 10 minutes. <strong>Keep it off the projector.</strong></p>
					<button class="btn btn--quiet" onclick={hidePair}>Hide</button>
				{:else}
					<button class="btn btn--quiet" onclick={showPair}>Use my phone as the remote</button>
					{#if pairError}<p class="error" role="alert">{pairError}</p>{/if}
				{/if}
			</section>
		{/if}
		<p class="hint">
			Projector: <a href="/run/{data.code}" target="_blank" rel="noopener">open the projector view</a>. Phones join at
			{data.joinUrl}
		</p>

		<div class="control__bar">
			<!-- Q&A only, and once it is live: before that the bar's Open answers is the one button. -->
			{#if isQna && view.status !== 'lobby'}
				<div class="control__group" role="group" aria-labelledby="group-answers">
					<span class="label" id="group-answers">Answers</span>
					<div class="control__row">
						{#if answers === 'open'}
							<button class="btn btn--quiet" disabled={busy || ended} onclick={() => act('close')}>Close answers</button>
						{:else}
							<button class="btn btn--quiet" disabled={busy || ended || view.status === 'frozen'} onclick={() => act('open')}>Open answers</button>
						{/if}
					</div>
				</div>
			{/if}
			<!-- A slide's Previous and Next are already the pinned main action: a second pair here would be two Nexts. -->
			{#if !isSlide}
				<div class="control__group" role="group" aria-labelledby="group-activity">
					<span class="label" id="group-activity">Step</span>
					<div class="control__row">
						<button class="btn btn--quiet" disabled={busy || !live || view.currentPosition === 0} onclick={() => act('back', stepKey())}>Previous</button>
						<button class="btn btn--quiet" disabled={busy || !live || view.currentPosition >= view.itemCount - 1} onclick={() => act('next', stepKey())}>Next</button>
					</div>
					{#if notice && noticeBy === 'step'}<p class="error control__said" role="alert">{notice}</p>{/if}
				</div>
			{/if}
			<div class="control__group" role="group" aria-labelledby="group-input">
				<span class="label" id="group-input">Input</span>
				<div class="control__row">
					{#if view.status === 'frozen'}
						<button class="btn btn--quiet" disabled={busy} onclick={() => act('unfreeze')}>Unfreeze input</button>
					{:else}
						<button class="btn btn--quiet" disabled={busy || !live} onclick={() => act('freeze')}>Freeze input</button>
					{/if}
				</div>
			</div>
		</div>
		<!-- Apart from the rest, and the only red button: it can't be undone. -->
		<div class="control__end">
			<button class="btn btn--danger" disabled={busy || ended} onclick={() => act('end')}>End session</button>
			<p class="hint">Ends it for everyone. Answers close for good.</p>
		</div>
		{#if notice && noticeBy === 'page'}<p class="error" role="alert">{notice}</p>{/if}

		{#if isQna}
			<h2>Questions</h2>
			<p class="hint" aria-live="polite">{screenLine}</p>
			{#if view.questions.length === 0}
				<p class="hint">No questions yet.</p>
			{:else}
				<ul class="control__words">
					{#each view.questions as [id, text, votes, hidden, answered] (id)}
						<li class:control__word--hidden={hidden} class:control__word--shown={id === view.shown} aria-current={id === view.shown ? 'true' : undefined}>
							<span>{#if id === view.shown}<strong class="control__badge">On screen</strong> {/if}{text} <span class="hint">× {votes}{hidden ? ', hidden' : ''}{answered ? ', answered' : ''}</span></span>
							<div class="control__buttons">
								<button class="btn btn--quiet" disabled={busy || ended} onclick={() => act(answered ? 'unanswer' : 'answer', String(id))} aria-label="{answered ? 'Back to list:' : 'Mark answered:'} “{text}”">
									{answered ? 'Back to list' : 'Mark answered'}
								</button>
								<button class="btn btn--quiet" disabled={busy || ended} onclick={() => act(hidden ? 'unhide' : 'hide', String(id))} aria-label="{hidden ? 'Unhide' : 'Hide'} “{text}”">
									{hidden ? 'Unhide' : 'Hide'}
								</button>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		{:else if isFeedback}
			<h2>Results</h2>
			<p class="hint" aria-live="polite">
				{view.responses} {view.responses === 1 ? 'person has' : 'people have'} answered.
				{answers === 'revealed'
					? 'These are on the projector now.'
					: view.formShown
						? 'These were on the projector. Show results puts them back.'
						: 'Only you can see these until you press Show results, which closes this form for good.'}
			</p>
			{#each results as result, q (q)}
				<table class="ratings">
					<caption>
						{result.text}
						<span class="ratings__average">{result.averageTenths === null ? 'No ratings yet' : `Average ${formatAverage(result.averageTenths)} from ${result.total}`}</span>
					</caption>
					<thead>
						<tr>{#each result.counts as _, i (i)}<th scope="col"><span aria-hidden="true">{pointLabel(result.scale, i + 1)}</span><span class="visually-hidden">{ratingLabel(result.scale, i + 1)}</span></th>{/each}</tr>
					</thead>
					<tbody>
						<tr>{#each result.counts as n, i (i)}<td>{n}</td>{/each}</tr>
					</tbody>
				</table>
			{/each}
		{:else if !isThanks && !isSlide}
			<h2>{isPoll ? 'Votes' : 'Words'}</h2>
			{#if view.tallies.length === 0}
				<p class="hint">No answers yet.</p>
			{:else}
				<ul class="control__words">
					{#each view.tallies as [word, count, hidden] (word)}
						<li class:control__word--hidden={hidden}>
							<span>{word} <span class="hint">× {count}{hidden ? ', hidden' : ''}</span></span>
							<button class="btn btn--quiet" disabled={busy || ended} onclick={() => act(hidden ? 'unhide' : 'hide', word)} aria-label="{hidden ? 'Unhide' : 'Hide'} “{word}”">
								{hidden ? 'Unhide' : 'Hide'}
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		{/if}

		<h2>Export</h2>
		<p class="hint">Everyone's answers are deleted 24 hours after the session ends. Download what you need before then.</p>
		<div class="control__actions">
			<a class="btn btn--quiet" href="/api/r/{data.code}/host/export" download>Download results (CSV)</a>
			{#if view.item?.type === 'word_cloud'}
				<button class="btn btn--quiet" disabled={visible.length === 0} onclick={downloadPng}>Download word cloud (PNG)</button>
			{/if}
		</div>
	{/if}
</main>
